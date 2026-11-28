package queue

import (
	"context"
	"errors"
	"sync"
	"time"
)

const (
	DefaultMaxSize = 16
	DefaultTTL     = 8 * time.Second
)

var ErrQueueFull = errors.New("queue is full")

// Message holds opaque end-to-end encrypted ciphertext. The server never inspects plaintext.
type Message struct {
	MsgID      string `json:"msg_id"`
	Seq        int64  `json:"seq"`
	IV         string `json:"iv"`
	Ciphertext string `json:"ciphertext"`
	EnqueuedAt int64  `json:"enqueued_at"`

	expiresAt time.Time
}

// Ack carries the desensitized injection result from desktop back to mobile.
type Ack struct {
	MsgID  string `json:"msg_id"`
	Status string `json:"status"`
	Detail string `json:"detail,omitempty"`
}

type Queue struct {
	mu      sync.Mutex
	items   []Message
	maxSize int
	ttl     time.Duration
	now     func() time.Time
	notify  chan struct{}
	waiters map[string]chan Ack
}

func New(maxSize int, ttl time.Duration, now func() time.Time) *Queue {
	if maxSize <= 0 {
		maxSize = DefaultMaxSize
	}
	if ttl <= 0 {
		ttl = DefaultTTL
	}
	if now == nil {
		now = time.Now
	}
	return &Queue{
		items:   make([]Message, 0, maxSize),
		maxSize: maxSize,
		ttl:     ttl,
		now:     now,
		notify:  make(chan struct{}, 1),
		waiters: make(map[string]chan Ack),
	}
}

func (q *Queue) pruneExpiredLocked(now time.Time) {
	if len(q.items) == 0 {
		return
	}
	kept := q.items[:0]
	for _, m := range q.items {
		if now.Before(m.expiresAt) {
			kept = append(kept, m)
		}
	}
	for i := len(kept); i < len(q.items); i++ {
		q.items[i] = Message{}
	}
	q.items = kept
}

func (q *Queue) Enqueue(msg Message) (<-chan Ack, error) {
	q.mu.Lock()
	now := q.now()
	q.pruneExpiredLocked(now)
	if len(q.items) >= q.maxSize {
		q.mu.Unlock()
		return nil, ErrQueueFull
	}
	msg.EnqueuedAt = now.UnixMilli()
	msg.expiresAt = now.Add(q.ttl)
	q.items = append(q.items, msg)

	ch := make(chan Ack, 1)
	q.waiters[msg.MsgID] = ch
	q.mu.Unlock()

	select {
	case q.notify <- struct{}{}:
	default:
	}
	return ch, nil
}

func (q *Queue) CancelWaiter(msgID string) {
	q.mu.Lock()
	delete(q.waiters, msgID)
	q.mu.Unlock()
}

func (q *Queue) DeliverAck(ack Ack) bool {
	q.mu.Lock()
	ch, ok := q.waiters[ack.MsgID]
	if ok {
		delete(q.waiters, ack.MsgID)
	}
	q.mu.Unlock()

	if !ok {
		return false
	}
	select {
	case ch <- ack:
	default:
	}
	return true
}

func (q *Queue) DequeueAll() []Message {
	q.mu.Lock()
	defer q.mu.Unlock()
	now := q.now()
	q.pruneExpiredLocked(now)
	if len(q.items) == 0 {
		return nil
	}
	out := make([]Message, len(q.items))
	copy(out, q.items)
	for i := range q.items {
		q.items[i] = Message{}
	}
	q.items = q.items[:0]
	return out
}

func (q *Queue) WaitAndDequeue(ctx context.Context, timeout time.Duration) []Message {
	if msgs := q.DequeueAll(); len(msgs) > 0 {
		return msgs
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()

	for {
		select {
		case <-ctx.Done():
			return nil
		case <-timer.C:
			return q.DequeueAll()
		case <-q.notify:
			if msgs := q.DequeueAll(); len(msgs) > 0 {
				return msgs
			}
		}
	}
}

func (q *Queue) Len() int {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.pruneExpiredLocked(q.now())
	return len(q.items)
}

func (q *Queue) StartSweeper(ctx context.Context, interval time.Duration) {
	if interval <= 0 {
		interval = time.Second
	}
	go func() {
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				q.mu.Lock()
				q.pruneExpiredLocked(q.now())
				q.mu.Unlock()
			}
		}
	}()
}
