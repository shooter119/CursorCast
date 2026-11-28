package presence

import (
	"sync"
	"time"
)

const (
	StateOnline  = "online"
	StateLocked  = "locked"
	StateOffline = "offline"
)

// Tracker maintains desensitized PC presence state (online / locked / offline).
type Tracker struct {
	mu          sync.RWMutex
	state       string
	lastSeen    time.Time
	activePolls int
	timeout     time.Duration
	now         func() time.Time
}

func NewTracker(timeout time.Duration, now func() time.Time) *Tracker {
	if timeout <= 0 {
		timeout = 28 * time.Second
	}
	if now == nil {
		now = time.Now
	}
	return &Tracker{
		state:   StateOffline,
		timeout: timeout,
		now:     now,
	}
}

func normalizeState(s string) string {
	if s == StateLocked {
		return StateLocked
	}
	return StateOnline
}

func (t *Tracker) BeginPoll(state string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.activePolls++
	t.state = normalizeState(state)
	t.lastSeen = t.now()
}

func (t *Tracker) EndPoll() {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.activePolls > 0 {
		t.activePolls--
	}
	t.lastSeen = t.now()
}

func (t *Tracker) Touch() {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.state == StateOffline {
		t.state = StateOnline
	}
	t.lastSeen = t.now()
}

func (t *Tracker) State() string {
	t.mu.RLock()
	defer t.mu.RUnlock()
	if t.lastSeen.IsZero() {
		return StateOffline
	}
	if t.activePolls == 0 && t.now().Sub(t.lastSeen) > t.timeout {
		return StateOffline
	}
	return t.state
}
