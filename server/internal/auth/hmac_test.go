package auth

import (
	"crypto/aes"
	"crypto/cipher"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestCrossLanguageVector(t *testing.T) {
	// Canonical vector from docs/protocol.md
	masterKey, err := DecodeBase64URL("AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8")
	if err != nil {
		t.Fatalf("decode master key: %v", err)
	}
	if got := hex.EncodeToString(masterKey); got != "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f" {
		t.Fatalf("master key mismatch: %s", got)
	}

	kAuth, kEnc, err := DeriveKeys(masterKey)
	if err != nil {
		t.Fatalf("DeriveKeys: %v", err)
	}
	if got := hex.EncodeToString(kAuth); got != "cf082e447637202e258c0721e39a9cfdaeae18da33ee52983785c52c42c8bda7" {
		t.Fatalf("kAuth hex mismatch: got %s", got)
	}
	if got := EncodeBase64URL(kAuth); got != "zwguRHY3IC4ljAch45qc_a6uGNoz7lKYN4XFLELIvac" {
		t.Fatalf("kAuth b64u mismatch: got %s", got)
	}
	if got := hex.EncodeToString(kEnc); got != "6331136ff81427fa0d46972ef4e9a0329f8c5d3cfb9ab0abb553bc1199074dac" {
		t.Fatalf("kEnc hex mismatch: got %s", got)
	}
	if got := EncodeBase64URL(kEnc); got != "YzETb_gUJ_oNRpcu9OmgMp-MXTz7mrCrtVO8EZkHTaw" {
		t.Fatalf("kEnc b64u mismatch: got %s", got)
	}

	// Verify AES-256-GCM vector roundtrip (with AAD)
	iv, err := DecodeBase64URL("obLD1OX2BxgpOktc")
	if err != nil {
		t.Fatalf("decode iv: %v", err)
	}
	ctWithTag, err := DecodeBase64URL("jK9bqm8tBTupcFrDH0-ylZnFOxx1_v5yQqWGg13IZNVHdnE5pAQDlVGjfe4oXj8M2KmP4ddFyCW_9_Ju0SKVguNAVv6iduewMUanpoRuOMjZqw")
	if err != nil {
		t.Fatalf("decode ciphertext: %v", err)
	}
	block, err := aes.NewCipher(kEnc)
	if err != nil {
		t.Fatalf("aes.NewCipher: %v", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		t.Fatalf("cipher.NewGCM: %v", err)
	}
	plain, err := gcm.Open(nil, iv, ctWithTag, []byte("vec-msg-001:42"))
	if err != nil {
		t.Fatalf("gcm.Open failed: %v", err)
	}
	wantPlain := `{"type":"text","text":"Hello 投字 🚀","sent_at":1735689600123}`
	if string(plain) != wantPlain {
		t.Fatalf("plaintext mismatch:\ngot:  %s\nwant: %s", string(plain), wantPlain)
	}

	// Verify HMAC signature vector
	body := []byte(`{"msg_id":"vec-msg-001","seq":42,"iv":"obLD1OX2BxgpOktc","ciphertext":"jK9bqm8tBTupcFrDH0-ylZnFOxx1_v5yQqWGg13IZNVHdnE5pAQDlVGjfe4oXj8M2KmP4ddFyCW_9_Ju0SKVguNAVv6iduewMUanpoRuOMjZqw"}`)
	sig := SignRequest(kAuth, "POST", "/0123456789abcdef0123456789abcdef/api/v1/messages", "1735689600", "nonce-fixed-0001", body)
	wantSig := "0b8b3cd7bea2919fb4716252948e20ca4b31d7bd2dcf69c1076074f81cb08565"
	if sig != wantSig {
		t.Fatalf("signature mismatch:\ngot:  %s\nwant: %s", sig, wantSig)
	}
}

func TestVerifierReplaySkewAndIPBan(t *testing.T) {
	kAuth, _ := DecodeBase64URL("zwguRHY3IC4ljAch45qc_a6uGNoz7lKYN4XFLELIvac")
	now := time.Unix(1735689600, 0)
	v, err := NewVerifier(kAuth, VerifierOptions{
		TrustProxyHeaders: true,
		MaxFailures:       3,
		FailureWindow:     5 * time.Minute,
		BanDuration:       15 * time.Minute,
		Now:               func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("NewVerifier: %v", err)
	}

	makeReq := func(role, ts, nonce, sig, ip string) *http.Request {
		r := httptest.NewRequest(http.MethodPost, "/pref/api/v1/messages", nil)
		r.Header.Set(HeaderRole, role)
		r.Header.Set(HeaderTimestamp, ts)
		r.Header.Set(HeaderNonce, nonce)
		r.Header.Set(HeaderSignature, sig)
		r.Header.Set("X-Real-IP", ip)
		return r
	}

	body := []byte(`{"hello":"world"}`)
	validSig := SignRequest(kAuth, "POST", "/pref/api/v1/messages", "1735689600", "nonce-unique-0001", body)

	// Valid request passes
	if code, err := v.Verify(makeReq(RoleMobile, "1735689600", "nonce-unique-0001", validSig, "1.2.3.4"), body, RoleMobile); err != nil || code != http.StatusOK {
		t.Fatalf("expected 200, got %d (%v)", code, err)
	}

	// Replayed nonce fails
	if code, err := v.Verify(makeReq(RoleMobile, "1735689600", "nonce-unique-0001", validSig, "1.2.3.4"), body, RoleMobile); err == nil || code != http.StatusUnauthorized {
		t.Fatalf("expected 401 on replay, got %d (%v)", code, err)
	}

	// Out-of-window timestamp fails
	oldSig := SignRequest(kAuth, "POST", "/pref/api/v1/messages", "1735689500", "nonce-unique-0002", body)
	if code, err := v.Verify(makeReq(RoleMobile, "1735689500", "nonce-unique-0002", oldSig, "1.2.3.4"), body, RoleMobile); err == nil || code != http.StatusUnauthorized {
		t.Fatalf("expected 401 on clock skew, got %d (%v)", code, err)
	}

	// Third failure triggers ban
	if code, err := v.Verify(makeReq(RoleMobile, "1735689600", "nonce-unique-0003", "deadbeef", "1.2.3.4"), body, RoleMobile); err == nil || code != http.StatusUnauthorized {
		t.Fatalf("expected 401 on bad sig, got %d (%v)", code, err)
	}

	// Subsequent valid request from banned IP returns 429
	validSig2 := SignRequest(kAuth, "POST", "/pref/api/v1/messages", "1735689600", "nonce-unique-0004", body)
	if code, err := v.Verify(makeReq(RoleMobile, "1735689600", "nonce-unique-0004", validSig2, "1.2.3.4"), body, RoleMobile); err == nil || code != http.StatusTooManyRequests {
		t.Fatalf("expected 429 on banned IP, got %d (%v)", code, err)
	}

	// Different IP still succeeds
	if code, err := v.Verify(makeReq(RoleMobile, "1735689600", "nonce-unique-0004", validSig2, "5.6.7.8"), body, RoleMobile); err != nil || code != http.StatusOK {
		t.Fatalf("expected 200 on other IP, got %d (%v)", code, err)
	}
}

func TestVerifierBoundedMaps(t *testing.T) {
	kAuth, _ := DecodeBase64URL("zwguRHY3IC4ljAch45qc_a6uGNoz7lKYN4XFLELIvac")
	now := time.Unix(1735689600, 0)
	const capLimit = 5
	v, err := NewVerifier(kAuth, VerifierOptions{
		TrustProxyHeaders: true,
		MaxFailures:       2,
		FailureWindow:     5 * time.Minute,
		BanDuration:       15 * time.Minute,
		MaxTrackedEntries: capLimit,
		Now:               func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("NewVerifier: %v", err)
	}

	body := []byte(`{}`)
	// Flood valid nonces beyond capLimit
	for i := 0; i < 12; i++ {
		now = now.Add(time.Second)
		ts := "1735689600"
		nonce := "nonce-bounded-000" + string(rune('a'+i))
		sig := SignRequest(kAuth, "POST", "/pref/api/v1/messages", ts, nonce, body)
		r := httptest.NewRequest(http.MethodPost, "/pref/api/v1/messages", nil)
		r.Header.Set(HeaderRole, RoleMobile)
		r.Header.Set(HeaderTimestamp, ts)
		r.Header.Set(HeaderNonce, nonce)
		r.Header.Set(HeaderSignature, sig)
		r.Header.Set("X-Real-IP", "10.0.0.1")
		if code, err := v.Verify(r, body, RoleMobile); err != nil || code != http.StatusOK {
			t.Fatalf("nonce %d failed: %d %v", i, code, err)
		}
	}
	if len(v.nonces) > capLimit {
		t.Fatalf("nonces exceeded cap %d: got %d", capLimit, len(v.nonces))
	}

	// Flood distinct failing IPs to exercise ipFailures and ipBans caps
	for i := 0; i < 15; i++ {
		now = now.Add(time.Second)
		ip := "192.0.2." + string(rune('1'+(i%9))) + string(rune('0'+(i/9)))
		for attempt := 0; attempt < 2; attempt++ {
			r := httptest.NewRequest(http.MethodPost, "/pref/api/v1/messages", nil)
			r.Header.Set(HeaderRole, RoleMobile)
			r.Header.Set(HeaderTimestamp, "1735689600")
			r.Header.Set(HeaderNonce, "nonce-bad-00000001")
			r.Header.Set(HeaderSignature, "deadbeef")
			r.Header.Set("X-Real-IP", ip)
			_, _ = v.Verify(r, body, RoleMobile)
		}
	}
	if len(v.ipFailures) > capLimit {
		t.Fatalf("ipFailures exceeded cap %d: got %d", capLimit, len(v.ipFailures))
	}
	if len(v.ipBans) > capLimit {
		t.Fatalf("ipBans exceeded cap %d: got %d", capLimit, len(v.ipBans))
	}
}
