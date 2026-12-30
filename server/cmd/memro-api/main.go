// Copyright 2026 Memro (https://memro.co), subal@memro.co
// SPDX-License-Identifier: PolyForm-Noncommercial-1.0.0

// Command memro-api runs the community edition of the Memro HTTP API.
package main

import (
	"context"
	"log/slog"
	"net/http"
	_ "net/http/pprof" // served only when PPROF_ADDR is set
	"os"
	"os/signal"
	"syscall"

	"github.com/joho/godotenv"

	"github.com/memrohq/memro/server/app"
	"github.com/memrohq/memro/server/config"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "local-init" {
		if err := runLocalInit(); err != nil {
			slog.Error("local setup failed", "err", err)
			os.Exit(1)
		}
		return
	}
	_ = godotenv.Load()
	slog.SetDefault(slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: logLevel()})))

	// PPROF_ADDR (e.g. 127.0.0.1:6060) serves Go's profiler for load testing; keep it off the internet.
	if addr := os.Getenv("PPROF_ADDR"); addr != "" {
		go func() { slog.Warn("pprof", "err", http.ListenAndServe(addr, nil)) }()
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	if err := app.Run(ctx, config.Load()); err != nil {
		slog.Error("fatal", "err", err)
		os.Exit(1)
	}
}

func logLevel() slog.Level {
	var l slog.Level
	if err := l.UnmarshalText([]byte(os.Getenv("LOG_LEVEL"))); err != nil {
		return slog.LevelInfo
	}
	return l
}
