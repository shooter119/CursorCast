package httpapi

import (
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strings"
	"time"

	"github.com/shooter119/CursorCast/server/internal/auth"
	"github.com/shooter119/CursorCast/server/internal/presence"
	"github.com/shooter119/CursorCast/server/internal/queue"
)

const (
	MaxBodyBytes      = 256 * 1024
	DefaultAckTimeout = 3500 * time.Millisecond
	MaxPollTimeoutSec = 20
)

type Options struct {
	SecretPrefix string
	Verifier     *auth.Verifier
	Queue        *queue.Queue
	Presence     *presence.Tracker
	WebFS        fs.FS
	AckTimeout   time.Duration
	Now          func() time.Time
}

type Router struct {
	prefix     string
	verifier   *auth.Verifier
	queue      *queue.Queue
	presence   *presence.Tracker
	webFS      fs.FS
	ackTimeout time.Duration
	now        func() time.Time
}

func NewRouter(opts Options) *Router {
	if opts.AckTimeout <= 0 {
		opts.AckTimeout = DefaultAckTimeout
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	return &Router{
		prefix:     "/" + strings.Trim(opts.SecretPrefix, "/"),
		verifier:   opts.Verifier,
		queue:      opts.Queue,
		presence:   opts.Presence,
		webFS:      opts.WebFS,
		ackTimeout: opts.AckTimeout,
		now:        opts.Now,
	}
}

func (rt *Router) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	reqPath := r.URL.Path
	if reqPath == rt.prefix {
		http.Redirect(w, r, rt.prefix+"/", http.StatusMovedPermanently)
		return
	}
	prefixWithSlash := rt.prefix + "/"
	if !strings.HasPrefix(reqPath, prefixWithSlash) {
		// Stealth 404: empty body, no custom fingerprint headers.
		w.WriteHeader(http.StatusNotFound)
		return
	}

	subPath := strings.TrimPrefix(reqPath, rt.prefix)
	switch {
	case subPath == "/api/v1/messages":
		rt.handlePostMessage(w, r)
	case subPath == "/api/v1/poll":
		rt.handlePoll(w, r)
	case subPath == "/api/v1/ack":
		rt.handleAck(w, r)
	case subPath == "/api/v1/status":
		rt.handleStatus(w, r)
	case strings.HasPrefix(subPath, "/api/"):
		w.WriteHeader(http.StatusNotFound)
	default:
		rt.handleStatic(w, r, strings.TrimPrefix(subPath, "/"))
	}
}

func readLimitedBody(w http.ResponseWriter, r *http.Request) ([]byte, error) {
	if r.Body == nil {
		return nil, nil
	}
	r.Body = http.MaxBytesReader(w, r.Body, MaxBodyBytes)
	defer r.Body.Close()
	data, err := io.ReadAll(r.Body)
	if err != nil {
		return nil, err
	}
	return data, nil
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func (rt *Router) authenticate(w http.ResponseWriter, r *http.Request, expectedRole string) ([]byte, bool) {
	body, err := readLimitedBody(w, r)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			w.WriteHeader(http.StatusRequestEntityTooLarge)
		} else {
			w.WriteHeader(http.StatusBadRequest)
		}
		return nil, false
	}
	code, err := rt.verifier.Verify(r, body, expectedRole)
	if err != nil {
		w.WriteHeader(code)
		return nil, false
	}
	return body, true
}

type postMessageReq struct {
	MsgID      string `json:"msg_id"`
	Seq        int64  `json:"seq"`
	IV         string `json:"iv"`
	Ciphertext string `json:"ciphertext"`
}

func (rt *Router) handlePostMessage(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	body, ok := rt.authenticate(w, r, auth.RoleMobile)
	if !ok {
		return
	}

	var req postMessageReq
	if err := json.Unmarshal(body, &req); err != nil || req.MsgID == "" || req.IV == "" || req.Ciphertext == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{
			"status": "bad_request",
			"error":  "invalid message payload",
		})
		return
	}

	pcState := rt.presence.State()
	if pcState == presence.StateOffline {
		writeJSON(w, http.StatusConflict, map[string]any{
			"status": "pc_offline",
			"error":  "PC 客户端不在线",
		})
		return
	}
	if pcState == presence.StateLocked {
		writeJSON(w, http.StatusLocked, map[string]any{
			"status": "pc_locked",
			"error":  "PC 已锁屏，拒绝输入",
		})
		return
	}

	start := rt.now()
	ackCh, err := rt.queue.Enqueue(queue.Message{
		MsgID:      req.MsgID,
		Seq:        req.Seq,
		IV:         req.IV,
		Ciphertext: req.Ciphertext,
	})
	if err != nil {
		if errors.Is(err, queue.ErrQueueFull) {
			writeJSON(w, http.StatusTooManyRequests, map[string]any{
				"status": "queue_full",
				"error":  "队列已满，请稍后重试",
			})
			return
		}
		writeJSON(w, http.StatusInternalServerError, map[string]any{
			"status": "error",
			"error":  "enqueue failed",
		})
		return
	}
	defer rt.queue.CancelWaiter(req.MsgID)

	timer := time.NewTimer(rt.ackTimeout)
	defer timer.Stop()

	select {
	case ack := <-ackCh:
		latency := rt.now().Sub(start).Milliseconds()
		if latency < 0 {
			latency = 0
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"msg_id":     ack.MsgID,
			"status":     ack.Status,
			"detail":     ack.Detail,
			"latency_ms": latency,
		})
	case <-timer.C:
		writeJSON(w, http.StatusAccepted, map[string]any{
			"msg_id": req.MsgID,
			"status": "queued_timeout",
			"detail": "等待桌面端回执超时",
		})
	case <-r.Context().Done():
		return
	}
}

type pollReq struct {
	State      string `json:"state"`
	TimeoutSec int    `json:"timeout_sec"`
}

func (rt *Router) handlePoll(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	body, ok := rt.authenticate(w, r, auth.RoleDesktop)
	if !ok {
		return
	}

	req := pollReq{
		State:      presence.StateOnline,
		TimeoutSec: MaxPollTimeoutSec,
	}
	if len(body) > 0 {
		_ = json.Unmarshal(body, &req)
	}
	if req.TimeoutSec <= 0 || req.TimeoutSec > MaxPollTimeoutSec {
		req.TimeoutSec = MaxPollTimeoutSec
	}

	rt.presence.BeginPoll(req.State)
	defer rt.presence.EndPoll()

	// When PC is locked, never dequeue messages; hold briefly as heartbeat and return empty.
	if req.State == presence.StateLocked {
		hold := time.Duration(req.TimeoutSec) * time.Second
		if hold > 5*time.Second {
			hold = 5 * time.Second
		}
		timer := time.NewTimer(hold)
		defer timer.Stop()
		select {
		case <-r.Context().Done():
			return
		case <-timer.C:
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"messages": []queue.Message{},
		})
		return
	}

	msgs := rt.queue.WaitAndDequeue(r.Context(), time.Duration(req.TimeoutSec)*time.Second)
	if r.Context().Err() != nil {
		return
	}
	if msgs == nil {
		msgs = []queue.Message{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"messages": msgs,
	})
}

func (rt *Router) handleAck(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	body, ok := rt.authenticate(w, r, auth.RoleDesktop)
	if !ok {
		return
	}
	rt.presence.Touch()

	var ack queue.Ack
	if err := json.Unmarshal(body, &ack); err != nil || ack.MsgID == "" || ack.Status == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false})
		return
	}
	rt.queue.DeliverAck(ack)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (rt *Router) handleStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if _, ok := rt.authenticate(w, r, auth.RoleMobile); !ok {
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"pc_state":    rt.presence.State(),
		"queue_depth": rt.queue.Len(),
		"server_time": rt.now().Unix(),
	})
}

func (rt *Router) handleStatic(w http.ResponseWriter, r *http.Request, relPath string) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	if rt.webFS == nil {
		w.WriteHeader(http.StatusNotFound)
		return
	}

	cleaned := strings.TrimPrefix(path.Clean("/"+relPath), "/")
	if cleaned == "" || cleaned == "." {
		cleaned = "index.html"
	}

	data, err := fs.ReadFile(rt.webFS, cleaned)
	if err != nil {
		w.WriteHeader(http.StatusNotFound)
		return
	}

	if ct := mime.TypeByExtension(path.Ext(cleaned)); ct != "" {
		w.Header().Set("Content-Type", ct)
	}
	switch {
	case strings.HasPrefix(cleaned, "assets/"):
		w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	case cleaned == "sw.js" || cleaned == "index.html" || cleaned == "manifest.json":
		w.Header().Set("Cache-Control", "no-cache")
	default:
		w.Header().Set("Cache-Control", "public, max-age=3600")
	}

	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodGet {
		_, _ = w.Write(data)
	}
}
