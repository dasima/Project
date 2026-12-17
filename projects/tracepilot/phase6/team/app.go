package team

import (
	"context"
	"errors"
	"github.com/jackc/pgx/v5/pgxpool"
	"math"
	"os"
	"strconv"
	"time"
	"tracepilot/migrations"
	"tracepilot/phase1"
	"tracepilot/phase2"
	"tracepilot/phase3/knowledge"
	"tracepilot/phase4/benchmark"
	"tracepilot/phase5/connectors"
	"tracepilot/phase5/model"
	"tracepilot/phase5/vectorstore"
	"tracepilot/phase6/auth"
)

type App struct {
	DB          *pgxpool.Pool
	Engine      *model.Engine
	Demo        bool
	Passwords   map[string]string
	Simulator   string
	submitSlots chan struct{}
}

func Open(ctx context.Context, dsn string, passwords map[string]string, demo bool) (*App, error) {
	db, err := migrations.Open(ctx, dsn)
	if err != nil {
		return nil, err
	}
	ok := false
	defer func() {
		if !ok {
			db.Close()
		}
	}()
	if err = auth.Seed(ctx, db, passwords); err != nil {
		return nil, err
	}
	if err = benchmark.Migrate(ctx, db); err != nil {
		return nil, err
	}
	var emb knowledge.Embedder
	if os.Getenv("TP_ENABLE_EMBED") == "1" {
		emb, err = knowledge.NewHTTPEmbedder(os.Getenv("TRACEPILOT_EMBED_ENDPOINT"), os.Getenv("TRACEPILOT_EMBED_MODEL"), os.Getenv("TRACEPILOT_EMBED_KEY"))
		if err != nil {
			return nil, err
		}
	}
	kb, err := vectorstore.New(ctx, db, emb)
	if err != nil {
		return nil, err
	}
	for _, service := range []string{phase2.Service, auth.Billing} {
		if err = kb.Seed(ctx, vectorstore.Scope{Workspace: phase2.Workspace, Member: phase2.Member, Service: service}); err != nil && !errors.Is(err, vectorstore.ErrDenied) {
			return nil, err
		}
	}
	cfg := connectors.Local()
	sim := "http://127.0.0.1:18935"
	for key, p := range map[string]*string{"TP_PROMETHEUS": &cfg.Prometheus, "TP_LOKI": &cfg.Loki, "TP_JAEGER": &cfg.Jaeger, "TP_GIT_DIR": &cfg.GitDir, "TP_SIMULATOR": &sim} {
		if value := os.Getenv(key); value != "" {
			*p = value
		}
	}
	e := &model.Engine{KB: kb, Mon: cfg}
	if os.Getenv("TP_ENABLE_LIVE") == "1" {
		if e.Pricing, err = pricing(); err != nil {
			return nil, err
		}
		e.Endpoint = os.Getenv("TRACEPILOT_ENDPOINT")
		e.Live, err = phase1.NewClient(e.Endpoint, os.Getenv("TRACEPILOT_MODEL"), os.Getenv("TRACEPILOT_KEY"))
		if err != nil {
			return nil, err
		}
	}
	if !demo {
		passwords = nil
	}
	ok = true
	return &App{DB: db, Engine: e, Demo: demo, Passwords: passwords, Simulator: sim, submitSlots: make(chan struct{}, 6)}, nil
}
func pricing() (phase2.Pricing, error) {
	input, output := os.Getenv("TP_INPUT_PRICE"), os.Getenv("TP_OUTPUT_PRICE")
	if input == "" && output == "" {
		return phase2.Pricing{}, nil
	}
	p := phase2.Pricing{Currency: os.Getenv("TP_CURRENCY")}
	if p.Currency == "" {
		p.Currency = "CNY"
	}
	var err error
	for _, dst := range []struct {
		s string
		v *float64
	}{{input, &p.Input}, {output, &p.Output}} {
		*dst.v, err = strconv.ParseFloat(dst.s, 64)
		if err != nil || math.IsNaN(*dst.v) || *dst.v <= 0 || *dst.v > 1e6 || (p.Currency != "USD" && p.Currency != "CNY") {
			return phase2.Pricing{}, errors.New("请同时设置有效的每百万 Token 输入、输出单价和币种 CNY 或 USD")
		}
	}
	return p, nil
}

func (a *App) Worker(owner string) phase2.Worker {
	return phase2.Worker{Store: &phase2.Store{DB: a.DB, Team: true}, Owner: owner, TTL: 15 * time.Second, Engine: a.Engine}
}
