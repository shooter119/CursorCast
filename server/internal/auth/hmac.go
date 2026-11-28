package auth

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	HKDFSalt     = "cursorcast-v1"
	HKDFInfoAuth = "relay-hmac-auth"
	HKDFInfoEnc  = "e2ee-aes-256-gcm"

	HeaderRole      = "X-CC-Role"
	HeaderTimestamp = "X-CC-Timestamp"
	HeaderNonce     = "X-CC-Nonce"
	HeaderSignature = "X-CC-Signature"

	RoleMobile  = "mobile"
	RoleDesktop = "desktop"

	MaxClockSkew             = 60 * time.Second
	NonceTTL                 = 120 * time.Second
	DefaultMaxTrackedEntries = 10000
)

// HKDFSHA256 implements RFC 5869 HKDF with SHA-256 using only Go stdlib.
func HKDFSHA256(ikm, salt, info []byte, length int) ([]byte, error) {
	if length <= 0 || length > 255*sha256.Size {
		return nil, errors.New("invalid HKDF output length")
	}
	if len(salt) == 0 {
		salt = make([]byte, sha256.Size)
	}
	// Extract: PRK = HMAC-Hash(salt, IKM)
	extractMac := hmac.New(sha256.New, salt)
	extractMac.Write(ikm)
	prk := extractMac.Sum(nil)

	// Expand
	out := make([]byte, 0, length)
	var prev []byte
	for counter := byte(1); len(out) < length; counter++ {
		mac := hmac.New(sha256.New, prk)
		mac.Write(prev)
		mac.Write(info)
		mac.Write([]byte{counter})
		prev = mac.Sum(nil)
		out = append(out, prev...)
	}
	return out[:length], nil
}

// DeriveKeys derives K_auth and K_enc (32 bytes each) from 32-byte master key M.
func DeriveKeys(masterKey []byte) (kAuth, kEnc []byte, err error) {
	if len(masterKey) != 32 {
		return nil, nil, fmt.Errorf("master key must be 32 bytes, got %d", len(masterKey))
	}
	salt := []byte(HKDFSalt)
	kAuth, err = HKDFSHA256(masterKey, salt, []byte(HKDFInfoAuth), 32)
	if err != nil {
		return nil, nil, err
	}
	kEnc, err = HKDFSHA256(masterKey, salt, []byte(HKDFInfoEnc), 32)
	if err != nil {
		return nil, nil, err
	}
	return kAuth, kEnc, nil
}

func EncodeBase64URL(b []byte) string {
	return base64.RawURLEncoding.EncodeToString(b)
}

func DecodeBase64URL(s string) ([]byte, error) {
	s = strings.TrimSpace(s)
	s = strings.TrimRight(s, "=")
	s = strings.ReplaceAll(s, "+", "-")
	s = strings.ReplaceAll(s, "/", "_")
	return base64.RawURLEncoding.DecodeString(s)
}

// SignRequest computes lowercase hex HMAC-SHA256(K_auth, METHOD\nPATH\nTS\nNONCE\nSHA256_HEX(BODY)).
func SignRequest(kAuth []byte, method, path, timestamp, nonce string, body []byte) string {
	bodySum := sha256.Sum256(body)
	canonical := strings.ToUpper(method) + "\n" + path + "\n" + timestamp + "\n" + nonce + "\n" + hex.EncodeToString(bodySum[:])
	mac := hmac.New(sha256.New, kAuth)
	mac.Write([]byte(canonical))
	return hex.EncodeToString(mac.Sum(nil))
}

type VerifierOptions struct {
	TrustProxyHeaders bool
	MaxFailures       int
	FailureWindow     time.Duration
	BanDuration       time.Duration
	MaxTrackedEntries int
	Now               func() time.Time
}

type Verifier struct {
	authKey       []byte
	trustProxy    bool
	maxFailures   int
	failureWindow time.Duration
	banDuration   time.Duration
	maxTracked    int
	now           func() time.Time

	mu          sync.Mutex
	nonces      map[string]time.Time
	ipFailures  map[string][]time.Time
	ipBans      map[string]time.Time
	lastCleanup time.Time
}

func NewVerifier(authKey []byte, opts VerifierOptions) (*Verifier, error) {
	if len(authKey) != 32 {
		return nil, fmt.Errorf("auth key must be 32 bytes, got %d", len(authKey))
	}
	if opts.MaxFailures <= 0 {
		opts.MaxFailures = 10
	}
	if opts.FailureWindow <= 0 {
		opts.FailureWindow = 5 * time.Minute
	}
	if opts.BanDuration <= 0 {
		opts.BanDuration = 15 * time.Minute
	}
	if opts.MaxTrackedEntries <= 0 {
		opts.MaxTrackedEntries = DefaultMaxTrackedEntries
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	keyCopy := make([]byte, len(authKey))
	copy(keyCopy, authKey)
	return &Verifier{
		authKey:       keyCopy,
		trustProxy:    opts.TrustProxyHeaders,
		maxFailures:   opts.MaxFailures,
		failureWindow: opts.FailureWindow,
		banDuration:   opts.BanDuration,
		maxTracked:    opts.MaxTrackedEntries,
		now:           opts.Now,
		nonces:        make(map[string]time.Time),
		ipFailures:    make(map[string][]time.Time),
		ipBans:        make(map[string]time.Time),
	}, nil
}

func (v *Verifier) ClientIP(r *http.Request) string {
	if v.trustProxy {
		if xri := strings.TrimSpace(r.Header.Get("X-Real-IP")); xri != "" {
			return xri
		}
		if xff := strings.TrimSpace(r.Header.Get("X-Forwarded-For")); xff != "" {
			if idx := strings.IndexByte(xff, ','); idx >= 0 {
				return strings.TrimSpace(xff[:idx])
			}
			return xff
		}
	}
	host, _, err := net.SplitHostPort(strings.TrimSpace(r.RemoteAddr))
	if err == nil && host != "" {
		return host
	}
	return r.RemoteAddr
}

// Verify checks IP ban, role, timestamp skew, nonce uniqueness, and HMAC signature.
// Returns HTTP status code (200 on success, 429 if banned, 401/403 on auth failure).
func (v *Verifier) Verify(r *http.Request, body []byte, expectedRole string) (int, error) {
	now := v.now()
	ip := v.ClientIP(r)

	v.mu.Lock()
	v.maybeCleanupLocked(now)
	if until, banned := v.ipBans[ip]; banned {
		if now.Before(until) {
			v.mu.Unlock()
			return http.StatusTooManyRequests, errors.New("ip temporarily banned")
		}
		delete(v.ipBans, ip)
	}
	v.mu.Unlock()

	fail := func(code int, reason string) (int, error) {
		v.recordFailure(ip, now)
		return code, errors.New(reason)
	}

	role := strings.TrimSpace(r.Header.Get(HeaderRole))
	if role != expectedRole {
		return fail(http.StatusForbidden, "invalid role")
	}

	tsStr := strings.TrimSpace(r.Header.Get(HeaderTimestamp))
	tsSec, err := strconv.ParseInt(tsStr, 10, 64)
	if err != nil {
		return fail(http.StatusUnauthorized, "invalid timestamp")
	}
	skew := now.Sub(time.Unix(tsSec, 0))
	if skew < -MaxClockSkew || skew > MaxClockSkew {
		return fail(http.StatusUnauthorized, "timestamp out of window")
	}

	nonce := strings.TrimSpace(r.Header.Get(HeaderNonce))
	if len(nonce) < 16 || len(nonce) > 64 {
		return fail(http.StatusUnauthorized, "invalid nonce")
	}
	for i := 0; i < len(nonce); i++ {
		if nonce[i] < 0x21 || nonce[i] > 0x7e {
			return fail(http.StatusUnauthorized, "invalid nonce characters")
		}
	}

	sigHex := strings.ToLower(strings.TrimSpace(r.Header.Get(HeaderSignature)))
	sigBytes, err := hex.DecodeString(sigHex)
	if err != nil || len(sigBytes) != sha256.Size {
		return fail(http.StatusUnauthorized, "invalid signature format")
	}

	expectedHex := SignRequest(v.authKey, r.Method, r.URL.Path, tsStr, nonce, body)
	expectedBytes, _ := hex.DecodeString(expectedHex)
	if !hmac.Equal(sigBytes, expectedBytes) {
		return fail(http.StatusUnauthorized, "signature mismatch")
	}

	// Check and record nonce after signature verification to prevent unauthenticated nonce table flooding.
	v.mu.Lock()
	if exp, exists := v.nonces[nonce]; exists && now.Before(exp) {
		v.mu.Unlock()
		return fail(http.StatusUnauthorized, "replayed nonce")
	}
	if len(v.nonces) >= v.maxTracked {
		v.evictExpiredLocked(now)
		if len(v.nonces) >= v.maxTracked {
			v.evictOldestTimeMapLocked(v.nonces)
		}
	}
	v.nonces[nonce] = now.Add(NonceTTL)
	v.mu.Unlock()

	return http.StatusOK, nil
}

func (v *Verifier) recordFailure(ip string, now time.Time) {
	v.mu.Lock()
	defer v.mu.Unlock()

	cutoff := now.Add(-v.failureWindow)
	prev := v.ipFailures[ip]
	kept := prev[:0]
	for _, t := range prev {
		if t.After(cutoff) {
			kept = append(kept, t)
		}
	}
	kept = append(kept, now)
	if len(kept) >= v.maxFailures {
		if len(v.ipBans) >= v.maxTracked {
			v.evictExpiredLocked(now)
			if len(v.ipBans) >= v.maxTracked {
				v.evictOldestTimeMapLocked(v.ipBans)
			}
		}
		v.ipBans[ip] = now.Add(v.banDuration)
		delete(v.ipFailures, ip)
		return
	}
	if _, exists := v.ipFailures[ip]; !exists && len(v.ipFailures) >= v.maxTracked {
		v.evictExpiredLocked(now)
		if len(v.ipFailures) >= v.maxTracked {
			v.evictOldestFailureIPLocked()
		}
	}
	v.ipFailures[ip] = kept
}

func (v *Verifier) evictOldestTimeMapLocked(m map[string]time.Time) {
	var oldestKey string
	var oldestTime time.Time
	first := true
	for k, t := range m {
		if first || t.Before(oldestTime) {
			oldestKey = k
			oldestTime = t
			first = false
		}
	}
	if !first {
		delete(m, oldestKey)
	}
}

func (v *Verifier) evictOldestFailureIPLocked() {
	var oldestIP string
	var oldestTime time.Time
	first := true
	for ip, ts := range v.ipFailures {
		var latest time.Time
		if len(ts) > 0 {
			latest = ts[len(ts)-1]
		}
		if first || latest.Before(oldestTime) {
			oldestIP = ip
			oldestTime = latest
			first = false
		}
	}
	if !first {
		delete(v.ipFailures, oldestIP)
	}
}

func (v *Verifier) evictExpiredLocked(now time.Time) {
	v.lastCleanup = now
	for k, exp := range v.nonces {
		if !now.Before(exp) {
			delete(v.nonces, k)
		}
	}
	for ip, until := range v.ipBans {
		if !now.Before(until) {
			delete(v.ipBans, ip)
		}
	}
	cutoff := now.Add(-v.failureWindow)
	for ip, ts := range v.ipFailures {
		kept := ts[:0]
		for _, t := range ts {
			if t.After(cutoff) {
				kept = append(kept, t)
			}
		}
		if len(kept) == 0 {
			delete(v.ipFailures, ip)
		} else {
			v.ipFailures[ip] = kept
		}
	}
}

func (v *Verifier) maybeCleanupLocked(now time.Time) {
	if now.Sub(v.lastCleanup) < 30*time.Second {
		return
	}
	v.evictExpiredLocked(now)
}
