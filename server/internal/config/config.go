package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// Config holds server runtime settings. It NEVER contains the master key M or K_enc.
type Config struct {
	ListenAddr         string `json:"listen_addr"`
	SecretPrefix       string `json:"secret_prefix"`
	AuthKey            string `json:"auth_key"`
	TrustProxyHeaders  bool   `json:"trust_proxy_headers"`
	MaxAuthFailures    int    `json:"max_auth_failures"`
	FailureWindowSec   int    `json:"failure_window_sec"`
	BanDurationSec     int    `json:"ban_duration_sec"`
	PresenceTimeoutSec int    `json:"presence_timeout_sec"`
}

func Default() Config {
	return Config{
		ListenAddr:         "127.0.0.1:8787",
		TrustProxyHeaders:  true,
		MaxAuthFailures:    10,
		FailureWindowSec:   300,
		BanDurationSec:     900,
		PresenceTimeoutSec: 28,
	}
}

func Load(path string) (Config, error) {
	cfg := Default()
	data, err := os.ReadFile(path)
	if err != nil {
		return cfg, fmt.Errorf("read config %q: %w", path, err)
	}
	if err := json.Unmarshal(data, &cfg); err != nil {
		return cfg, fmt.Errorf("parse config %q: %w", path, err)
	}
	cfg.SecretPrefix = strings.Trim(cfg.SecretPrefix, "/")
	if cfg.ListenAddr == "" {
		cfg.ListenAddr = "127.0.0.1:8787"
	}
	if cfg.SecretPrefix == "" {
		return cfg, errors.New("secret_prefix must not be empty")
	}
	if cfg.AuthKey == "" {
		return cfg, errors.New("auth_key must not be empty")
	}
	if cfg.MaxAuthFailures <= 0 {
		cfg.MaxAuthFailures = 10
	}
	if cfg.FailureWindowSec <= 0 {
		cfg.FailureWindowSec = 300
	}
	if cfg.BanDurationSec <= 0 {
		cfg.BanDurationSec = 900
	}
	if cfg.PresenceTimeoutSec <= 0 {
		cfg.PresenceTimeoutSec = 28
	}
	return cfg, nil
}

func Save(path string, cfg Config) error {
	if dir := filepath.Dir(path); dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return fmt.Errorf("create config dir: %w", err)
		}
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	return os.WriteFile(path, data, 0o600)
}
