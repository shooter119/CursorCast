package httpapi

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"testing/fstest"
	"time"

	"github.com/shooter119/CursorCast/server/internal/auth"
	"github.com/shooter119/CursorCast/server/internal/presence"
	"github.com/shooter119/CursorCast/server/internal/queue"
)

func signedRequest(t *testing.T, kAuth []byte, role, method, path string, body []byte, nonce string) *http.Request {
	t.Helper()
	ts := fmt.Sprintf("%d", time.Now().Unix())
	sig := auth.SignRequest(kAuth, method, path, ts, nonce, body)
	req := httptest.NewRequest(method, path, bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(auth.HeaderRole, role)
	req.Header.Set(auth.HeaderTimestamp, ts)
	req.Header.Set(auth.HeaderNonce, nonce)
	req.Header.Set(auth.HeaderSignature, sig)
	return req
}

func newTestRouter(t *testing.T) (*Router, []byte, string) {
	t.Helper()
	kAuth, _ := auth.DecodeBase64URL("zwguRHY3IC4ljAch45qc_a6uGNoz7lKYN4XFLELIvac")
	verifier, err := auth.NewVerifier(kAuth, auth.VerifierOptions{})
	if err != nil {
		t.Fatalf("NewVerifier: %v", err)
	}
	q := queue.New(queue.DefaultMaxSize, queue.DefaultTTL, nil)
	tracker := presence.NewTracker(28*time.Second, nil)
	webFS := fstest.MapFS{
		"index.html":    &fstest.MapFile{Data: []byte("<html>CursorCast</html>")},
		"manifest.json": &fstest.MapFile{Data: []byte(`{"name":"CursorCast"}`)},
	}
	prefix := "secretprefix1234"
	rt := NewRouter(Options{
		SecretPrefix: prefix,
		Verifier:     verifier,
		Queue:        q,
		Presence:     tracker,
		WebFS:        webFS,
		AckTimeout:   2 * time.Second,
	})
	return rt, kAuth, prefix
}

func TestStealth404AndStaticServing(t *testing.T) {
	rt, _, prefix := newTestRouter(t)

	// Non-matching paths return empty 404
	for _, p := range []string{"/", "/api/v1/status", "/wrongprefix/", "/favicon.ico"} {
		rec := httptest.NewRecorder()
		rt.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, p, nil))
		if rec.Code != http.StatusNotFound {
			t.Fatalf("path %s: expected 404, got %d", p, rec.Code)
		}
		if rec.Body.Len() != 0 {
			t.Fatalf("path %s: expected empty body, got %q", p, rec.Body.String())
		}
	}

	// Matching prefix serves static PWA
	rec := httptest.NewRecorder()
	rt.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/"+prefix+"/", nil))
	if rec.Code != http.StatusOK || !bytes.Contains(rec.Body.Bytes(), []byte("CursorCast")) {
		t.Fatalf("expected 200 index.html, got %d %q", rec.Code, rec.Body.String())
	}
}

func TestOfflineAndLockedRejections(t *testing.T) {
	rt, kAuth, prefix := newTestRouter(t)
	msgPath := "/" + prefix + "/api/v1/messages"
	msgBody := []byte(`{"msg_id":"m1","seq":1,"iv":"iv1","ciphertext":"ct1"}`)

	// PC offline -> 409 Conflict
	rec := httptest.NewRecorder()
	rt.ServeHTTP(rec, signedRequest(t, kAuth, auth.RoleMobile, http.MethodPost, msgPath, msgBody, "nonce-offline-0001"))
	if rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 when PC offline, got %d (%s)", rec.Code, rec.Body.String())
	}

	// PC locked -> 423 Locked
	rt.presence.BeginPoll(presence.StateLocked)
	rec2 := httptest.NewRecorder()
	rt.ServeHTTP(rec2, signedRequest(t, kAuth, auth.RoleMobile, http.MethodPost, msgPath, msgBody, "nonce-locked-00001"))
	if rec2.Code != http.StatusLocked {
		t.Fatalf("expected 423 when PC locked, got %d (%s)", rec2.Code, rec2.Body.String())
	}
	rt.presence.EndPoll()
}

func TestEndToEndLongPollAndSyncAck(t *testing.T) {
	rt, kAuth, prefix := newTestRouter(t)
	ts := httptest.NewServer(rt)
	defer ts.Close()

	pollPath := "/" + prefix + "/api/v1/poll"
	ackPath := "/" + prefix + "/api/v1/ack"
	msgPath := "/" + prefix + "/api/v1/messages"
	statusPath := "/" + prefix + "/api/v1/status"

	doSigned := func(role, method, p string, body []byte, nonce string) (*http.Response, []byte) {
		nowStr := fmt.Sprintf("%d", time.Now().Unix())
		sig := auth.SignRequest(kAuth, method, p, nowStr, nonce, body)
		req, err := http.NewRequest(method, ts.URL+p, bytes.NewReader(body))
		if err != nil {
			t.Fatalf("NewRequest: %v", err)
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set(auth.HeaderRole, role)
		req.Header.Set(auth.HeaderTimestamp, nowStr)
		req.Header.Set(auth.HeaderNonce, nonce)
		req.Header.Set(auth.HeaderSignature, sig)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("http Do %s: %v", p, err)
		}
		defer resp.Body.Close()
		var buf bytes.Buffer
		_, _ = buf.ReadFrom(resp.Body)
		return resp, buf.Bytes()
	}

	// Start desktop long-poll in goroutine
	pollDone := make(chan struct{})
	go func() {
		defer close(pollDone)
		resp, data := doSigned(auth.RoleDesktop, http.MethodPost, pollPath, []byte(`{"state":"online","timeout_sec":5}`), "nonce-poll-0000001")
		if resp.StatusCode != http.StatusOK {
			t.Errorf("poll expected 200, got %d", resp.StatusCode)
			return
		}
		var out struct {
			Messages []queue.Message `json:"messages"`
		}
		if err := json.Unmarshal(data, &out); err != nil || len(out.Messages) != 1 {
			t.Errorf("poll unexpected payload: %s", string(data))
			return
		}
		ackBody, _ := json.Marshal(queue.Ack{
			MsgID:  out.Messages[0].MsgID,
			Status: "injected",
		})
		ackResp, _ := doSigned(auth.RoleDesktop, http.MethodPost, ackPath, ackBody, "nonce-ack-00000001")
		if ackResp.StatusCode != http.StatusOK {
			t.Errorf("ack expected 200, got %d", ackResp.StatusCode)
		}
	}()

	// Wait briefly for desktop poll to register online
	time.Sleep(50 * time.Millisecond)

	// Verify status reports online
	stResp, stData := doSigned(auth.RoleMobile, http.MethodGet, statusPath, nil, "nonce-status-00001")
	if stResp.StatusCode != http.StatusOK || !bytes.Contains(stData, []byte(`"online"`)) {
		t.Fatalf("expected online status, got %d %s", stResp.StatusCode, string(stData))
	}

	// Send message from mobile and expect synchronous injected ACK
	msgBody := []byte(`{"msg_id":"e2e-1","seq":1,"iv":"obLD1OX2BxgpOktc","ciphertext":"ct-opaque"}`)
	msgResp, msgData := doSigned(auth.RoleMobile, http.MethodPost, msgPath, msgBody, "nonce-msg-00000001")
	if msgResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 with ack, got %d (%s)", msgResp.StatusCode, string(msgData))
	}
	if !bytes.Contains(msgData, []byte(`"injected"`)) {
		t.Fatalf("expected injected status in response: %s", string(msgData))
	}

	<-pollDone
}

func TestOversizedBodyReturns413(t *testing.T) {
	rt, kAuth, prefix := newTestRouter(t)
	msgPath := "/" + prefix + "/api/v1/messages"
	oversized := bytes.Repeat([]byte("a"), MaxBodyBytes+1024)
	rec := httptest.NewRecorder()
	rt.ServeHTTP(rec, signedRequest(t, kAuth, auth.RoleMobile, http.MethodPost, msgPath, oversized, "nonce-oversized-01"))
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for oversized body, got %d", rec.Code)
	}
}
