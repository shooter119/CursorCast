package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/shooter119/CursorCast/server/internal/auth"
	"github.com/shooter119/CursorCast/server/internal/config"
	"github.com/shooter119/CursorCast/server/internal/httpapi"
	"github.com/shooter119/CursorCast/server/internal/presence"
	"github.com/shooter119/CursorCast/server/internal/queue"
)

func main() {
	configPath := flag.String("config", "server.json", "Path to server configuration JSON")
	initMode := flag.Bool("init", false, "Initialize server.json and print one-time pairing credentials")
	outPath := flag.String("out", "server.json", "Output path for --init")
	domain := flag.String("domain", "input.meiyou.xyz", "Public domain used in --init pairing instructions")
	listenAddr := flag.String("listen", "127.0.0.1:8787", "Listen address written by --init")
	flag.Parse()

	if *initMode {
		if err := runInit(*outPath, *domain, *listenAddr); err != nil {
			log.Fatalf("init failed: %v", err)
		}
		return
	}

	cfg, err := config.Load(*configPath)
	if err != nil {
		log.Fatalf("load config failed: %v", err)
	}

	authKey, err := auth.DecodeBase64URL(cfg.AuthKey)
	if err != nil {
		log.Fatalf("invalid auth_key: %v", err)
	}

	verifier, err := auth.NewVerifier(authKey, auth.VerifierOptions{
		TrustProxyHeaders: cfg.TrustProxyHeaders,
		MaxFailures:       cfg.MaxAuthFailures,
		FailureWindow:     time.Duration(cfg.FailureWindowSec) * time.Second,
		BanDuration:       time.Duration(cfg.BanDurationSec) * time.Second,
	})
	if err != nil {
		log.Fatalf("create verifier failed: %v", err)
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	q := queue.New(queue.DefaultMaxSize, queue.DefaultTTL, nil)
	q.StartSweeper(ctx, time.Second)

	tracker := presence.NewTracker(time.Duration(cfg.PresenceTimeoutSec)*time.Second, nil)

	staticFS, err := webFS()
	if err != nil {
		log.Fatalf("load embedded web assets failed: %v", err)
	}

	router := httpapi.NewRouter(httpapi.Options{
		SecretPrefix: cfg.SecretPrefix,
		Verifier:     verifier,
		Queue:        q,
		Presence:     tracker,
		WebFS:        staticFS,
	})

	srv := &http.Server{
		Addr:              cfg.ListenAddr,
		Handler:           router,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      35 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	go func() {
		log.Printf("cursorcast-server listening on %s", cfg.ListenAddr)
		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("server error: %v", err)
		}
	}()

	<-ctx.Done()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutdownCtx)
}

func runInit(outPath, domain, listenAddr string) error {
	masterKey := make([]byte, 32)
	if _, err := rand.Read(masterKey); err != nil {
		return fmt.Errorf("generate master key: %w", err)
	}
	prefixBytes := make([]byte, 16)
	if _, err := rand.Read(prefixBytes); err != nil {
		return fmt.Errorf("generate secret prefix: %w", err)
	}
	secretPrefix := hex.EncodeToString(prefixBytes)

	kAuth, _, err := auth.DeriveKeys(masterKey)
	if err != nil {
		return fmt.Errorf("derive keys: %w", err)
	}

	cfg := config.Default()
	cfg.ListenAddr = listenAddr
	cfg.SecretPrefix = secretPrefix
	cfg.AuthKey = auth.EncodeBase64URL(kAuth)

	if err := config.Save(outPath, cfg); err != nil {
		return fmt.Errorf("save server config: %w", err)
	}

	masterKeyB64U := auth.EncodeBase64URL(masterKey)
	baseURL := fmt.Sprintf("https://%s/%s", domain, secretPrefix)
	pairingURL := fmt.Sprintf("%s/#k=%s", baseURL, masterKeyB64U)

	clientTemplate := map[string]any{
		"server_url":                baseURL,
		"master_key":                masterKeyB64U,
		"poll_timeout_sec":          20,
		"clipboard_fallback_length": 120,
		"protect_non_text_clip":     true,
	}
	clientJSON, _ := json.MarshalIndent(clientTemplate, "", "  ")

	fmt.Fprintf(os.Stdout, "============================================================\n")
	fmt.Fprintf(os.Stdout, "CursorCast（投字）初始化完成！\n")
	fmt.Fprintf(os.Stdout, "已写入服务端配置: %s（仅含 K_auth 与暗门路径，未保存主密钥 M）\n", outPath)
	fmt.Fprintf(os.Stdout, "============================================================\n\n")
	fmt.Fprintf(os.Stdout, "[1] 手机端首次配对链接（一次性显示，打开后自动持久化并抹除 #k=）:\n")
	fmt.Fprintf(os.Stdout, "    %s\n\n", pairingURL)
	fmt.Fprintf(os.Stdout, "[2] Windows 端 cursorcast.json 配置模板（放置于 CursorCast.exe 同级目录）:\n")
	fmt.Fprintf(os.Stdout, "%s\n\n", string(clientJSON))
	fmt.Fprintf(os.Stdout, "⚠️  请妥善保存上述信息，服务端不会再次输出主密钥 M。\n")
	return nil
}
