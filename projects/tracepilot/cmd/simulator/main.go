package main

import (
	"context"
	"flag"
	"log"
	"net/http"
	"time"
	"tracepilot/phase5/connectors"
	"tracepilot/phase5/simulator"
)

func main() {
	container := flag.Bool("container", false, "仅在 Compose 网络中启用")
	dir := flag.String("git-dir", "runtime/monitor-git", "专用模拟仓库")
	flag.Parse()
	cfg := connectors.Local()
	cfg.GitDir = *dir
	addr, otlp := "127.0.0.1:18935", "http://127.0.0.1:18939"
	if *container {
		addr = "0.0.0.0:18935"
		cfg.Prometheus, cfg.Loki, cfg.Jaeger, otlp = "http://prometheus:9090", "http://loki:3100", "http://jaeger:16686", "http://jaeger:4318"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	svc, err := simulator.New(ctx, cfg, otlp)
	cancel()
	if err != nil {
		log.Fatal(err)
	}
	s := http.Server{Addr: addr, Handler: svc.Handler(), ReadHeaderTimeout: 3 * time.Second, ReadTimeout: 5 * time.Second, WriteTimeout: 12 * time.Second, IdleTimeout: 15 * time.Second}
	log.Printf("TracePilot 模拟器 %s", addr)
	log.Fatal(s.ListenAndServe())
}
