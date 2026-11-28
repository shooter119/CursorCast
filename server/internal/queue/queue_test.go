package queue

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"
)

func TestQueueTTLExpirationAndCapacity(t *testing.T) {
	var mu sync.Mutex
	now := time.Unix(1735689600, 0)
	nowFn := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}
	advance := func(d time.Duration) {
		mu.Lock()
		now = now.Add(d)
		mu.Unlock()
	}

	q := New(DefaultMaxSize, DefaultTTL, nowFn)

	for i := 0; i < DefaultMaxSize; i++ {
		if _, err := q.Enqueue(Message{MsgID: fmt.Sprintf("m-%d", i), Seq: int64(i), IV: "iv", Ciphertext: "ct"}); err != nil {
			t.Fatalf("enqueue %d failed: %v", i, err)
		}
	}
	if _, err := q.Enqueue(Message{MsgID: "overflow", Seq: 99, IV: "iv", Ciphertext: "ct"}); err != ErrQueueFull {
		t.Fatalf("expected ErrQueueFull, got %v", err)
	}

	// Advance past 8s TTL -> all messages lazily destroyed
	advance(9 * time.Second)
	if got := q.Len(); got != 0 {
		t.Fatalf("expected 0 messages after TTL, got %d", got)
	}
	if msgs := q.DequeueAll(); len(msgs) != 0 {
		t.Fatalf("expected empty dequeue after TTL, got %d", len(msgs))
	}
}

func TestQueueInstantWakeupAndAck(t *testing.T) {
	q := New(DefaultMaxSize, DefaultTTL, nil)

	resultCh := make(chan []Message, 1)
	go func() {
		resultCh <- q.WaitAndDequeue(context.Background(), 5*time.Second)
	}()

	time.Sleep(15 * time.Millisecond)
	start := time.Now()
	ackCh, err := q.Enqueue(Message{MsgID: "wake-1", Seq: 1, IV: "iv", Ciphertext: "ct"})
	if err != nil {
		t.Fatalf("enqueue: %v", err)
	}

	msgs := <-resultCh
	elapsed := time.Since(start)
	if len(msgs) != 1 || msgs[0].MsgID != "wake-1" {
		t.Fatalf("unexpected dequeued messages: %+v", msgs)
	}
	if elapsed > 50*time.Millisecond {
		t.Fatalf("wakeup too slow: %v", elapsed)
	}

	if ok := q.DeliverAck(Ack{MsgID: "wake-1", Status: "injected"}); !ok {
		t.Fatal("expected DeliverAck to succeed")
	}
	ack := <-ackCh
	if ack.Status != "injected" {
		t.Fatalf("unexpected ack status: %s", ack.Status)
	}
}
