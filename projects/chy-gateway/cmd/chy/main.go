// One image, isolated roles. Only the api process resolves model credentials.
package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"chy/gateway/internal/control"
	"chy/gateway/internal/inference"
	"chy/gateway/internal/observe"
	"chy/gateway/internal/router"
	"chy/gateway/internal/settle"
	"chy/gateway/internal/store"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/prometheus/client_golang/prometheus/promhttp"
	"github.com/redis/go-redis/v9"
)

func main() {
	if len(os.Args) != 2 {
		fmt.Fprintln(os.Stderr, "usage: chy api|admin|finance|worker|migrate|sync|seed")
		os.Exit(2)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1]); err != nil {
		// Avoid logging driver details, DSNs, credential values or SQL parameters.
		var pg *pgconn.PgError
		reason := "operation failed"
		if errors.As(err, &pg) {
			reason = "SQLSTATE " + pg.Code
		} else if errors.Is(err, context.DeadlineExceeded) {
			reason = "timeout"
		} else if strings.HasPrefix(err.Error(), "configuration:") || strings.HasPrefix(err.Error(), "accounts:") || strings.HasPrefix(err.Error(), "control:") || strings.HasPrefix(err.Error(), "migrate:") || strings.HasPrefix(err.Error(), "seed:") || strings.HasPrefix(err.Error(), "sync:") {
			reason = err.Error()
		}
		slog.Error("chy stopped", "role", os.Args[1], "reason", reason)
		os.Exit(1)
	}
}

func run(parent context.Context, role string) error {
	env := os.Getenv
	dev := env("CHY_DEV") == "true"
	if !dev && env("CHY_DEV") != "" && env("CHY_DEV") != "false" {
		return errors.New("configuration: invalid CHY_DEV")
	}
	switch role {
	case "seed":
		if !dev {
			return errors.New("configuration: development mode required for seed")
		}
	case "migrate", "sync", "api", "admin", "finance", "worker":
	default:
		return errors.New("configuration: invalid role")
	}
	hmacKey := []byte(env("CHY_HMAC_KEY"))
	if role == "api" || role == "admin" || role == "seed" {
		if len(hmacKey) < 32 || (!dev && string(hmacKey) == store.DevHMACKey) {
			return errors.New("configuration: invalid CHY_HMAC_KEY")
		}
	}
	dsn := env("CHY_DATABASE_URL")
	if dsn == "" {
		return errors.New("configuration: CHY_DATABASE_URL required")
	}
	boot, cancel := context.WithTimeout(parent, 240*time.Second)
	defer cancel()
	db, err := pgxpool.New(boot, dsn)
	if err != nil {
		return errors.New("configuration: invalid CHY_DATABASE_URL")
	}
	defer db.Close()
	if err = db.Ping(boot); err != nil {
		return errors.New("configuration: PostgreSQL connection failed")
	}
	cfgPath := env("CHY_CONFIG")
	mux := http.NewServeMux()
	var cache *redis.Client
	var security *tls.Config
	switch role {
	case "migrate":
		return store.Migrate(boot, db)
	case "sync":
		return store.Sync(boot, db, cfgPath, dev)
	case "seed":
		if k := env("CHY_PROJECT_KEY"); k != "" && k != store.DevAPIKey {
			return errors.New("configuration: seed uses the fixed local demo project key")
		}
		return store.Seed(boot, db, hmacKey)
	case "api":
		accounts, routing, err := store.LoadRuntime(cfgPath, dev, true)
		if err != nil {
			return err
		}
		policy, err := router.New(routing)
		if err != nil {
			return fmt.Errorf("configuration: routing: %w", err)
		}
		opts, err := redis.ParseURL(env("CHY_REDIS_URL"))
		if err != nil {
			return errors.New("configuration: invalid CHY_REDIS_URL")
		}
		opts.MaxRetries = -1
		opts.ContextTimeoutEnabled = true
		cache = redis.NewClient(opts)
		defer cache.Close()
		if err = cache.Ping(boot).Err(); err != nil {
			return errors.New("configuration: Redis connection failed")
		}
		tr := http.DefaultTransport.(*http.Transport).Clone()
		tr.MaxIdleConnsPerHost = 64
		tr.ResponseHeaderTimeout = 90 * time.Second
		tr.DisableCompression = true
		client := &http.Client{Transport: tr, Timeout: 180 * time.Second}
		inference.New(inference.Config{DB: db, Redis: cache, HMACKey: hmacKey, Accounts: accounts, Router: policy, Dev: dev, Client: client}).Register(mux)
	case "admin":
		c := control.Config{DB: db, Dev: dev, HMACKey: hmacKey, AdminToken: env("CHY_ADMIN_TOKEN"), Issuer: env("CHY_OIDC_ISSUER"), ClientID: env("CHY_OIDC_CLIENT_ID")}
		if dev {
			c.TenantID = env("CHY_TENANT_ID")
			c.Subject = env("CHY_SUBJECT")
			if c.AdminToken == "" {
				return errors.New("configuration: CHY_ADMIN_TOKEN required for local administrator")
			}
		}
		a, err := control.New(boot, c)
		if err != nil {
			return err
		}
		a.RegisterAdmin(mux)
	case "finance":
		token := env("CHY_FINANCE_TOKEN")
		if token == "" || (!dev && (len(token) < 32 || token == store.DevFinanceToken)) {
			return errors.New("configuration: invalid CHY_FINANCE_TOKEN")
		}
		if !dev {
			security, err = financeTLS(env("CHY_CLIENT_CA"), env("CHY_FINANCE_CLIENT_URI"))
			if err != nil {
				return err
			}
			pair, err := tls.LoadX509KeyPair(env("CHY_TLS_CERT"), env("CHY_TLS_KEY"))
			if err != nil {
				return errors.New("configuration: invalid finance server certificate")
			}
			security.Certificates = []tls.Certificate{pair}
		}
		f, err := control.New(boot, control.Config{DB: db, Dev: dev, FinanceToken: token})
		if err != nil {
			return err
		}
		f.RegisterFinance(mux)
	}
	cancel()
	return serve(parent, role, db, cache, mux, security)
}

func financeTLS(path, expected string) (*tls.Config, error) {
	u, err := url.Parse(expected)
	if err != nil || !u.IsAbs() || u.User != nil || u.Fragment != "" || u.RawQuery != "" {
		return nil, errors.New("configuration: invalid CHY_FINANCE_CLIENT_URI")
	}
	ca, err := os.ReadFile(path)
	pool := x509.NewCertPool()
	if err != nil || !pool.AppendCertsFromPEM(ca) {
		return nil, errors.New("configuration: invalid CHY_CLIENT_CA")
	}
	return &tls.Config{MinVersion: tls.VersionTLS12, ClientCAs: pool, ClientAuth: tls.RequireAndVerifyClientCert,
		VerifyConnection: func(cs tls.ConnectionState) error {
			if len(cs.VerifiedChains) > 0 && len(cs.PeerCertificates) > 0 {
				for _, uri := range cs.PeerCertificates[0].URIs {
					if uri.String() == expected {
						return nil
					}
				}
			}
			return errors.New("unapproved finance client")
		}}, nil
}

func serve(parent context.Context, role string, db *pgxpool.Pool, cache *redis.Client, business *http.ServeMux, security *tls.Config) error {
	ctx, stop := context.WithCancel(parent)
	defer stop()
	health := http.NewServeMux()
	health.Handle("GET /metrics", promhttp.Handler())
	health.HandleFunc("GET /livez", func(w http.ResponseWriter, r *http.Request) { fmt.Fprintln(w, "ok") })
	health.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		check, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()
		if ctx.Err() != nil || db.Ping(check) != nil || (cache != nil && cache.Ping(check).Err() != nil) {
			http.Error(w, "unavailable", 503)
			return
		}
		fmt.Fprintln(w, "ok")
	})
	servers := []*http.Server{{Addr: ":9090", Handler: health, ReadHeaderTimeout: 5 * time.Second, WriteTimeout: 15 * time.Second, IdleTimeout: 30 * time.Second}}
	errs := make(chan error, 3)
	if role == "worker" {
		go observe.Queue(ctx, db)
		go func() { errs <- settle.Run(ctx, db) }()
	} else {
		servers = append(servers, &http.Server{Addr: ":8080", Handler: observe.HTTP(business), TLSConfig: security,
			ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, WriteTimeout: 210 * time.Second, IdleTimeout: 75 * time.Second, MaxHeaderBytes: 32 << 10})
	}
	for _, srv := range servers {
		listener, err := net.Listen("tcp", srv.Addr)
		if err != nil {
			for _, started := range servers {
				_ = started.Close()
			}
			return fmt.Errorf("configuration: cannot listen on %s", srv.Addr)
		}
		go func() {
			if srv.TLSConfig != nil {
				errs <- srv.ServeTLS(listener, "", "")
			} else {
				errs <- srv.Serve(listener)
			}
		}()
	}
	slog.Info("chy ready", "role", role)
	var result error
	select {
	case <-ctx.Done():
	case result = <-errs:
	}
	stop()
	drain, cancel := context.WithTimeout(context.Background(), 210*time.Second)
	defer cancel()
	for i := len(servers) - 1; i >= 0; i-- {
		if err := servers[i].Shutdown(drain); err != nil {
			_ = servers[i].Close()
			result = err
		}
	}
	return result
}
