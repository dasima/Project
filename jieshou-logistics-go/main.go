package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed schema.sql
var schema string

type service struct {
	db *pgxpool.Pool
}

func main() {
	if err := run(); err != nil {
		slog.Error("物流服务退出", "error", err)
		os.Exit(1)
	}
}

func run() error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	dsn := os.Getenv("DATABASE_URL")
	if dsn == "" && os.Getenv("PGHOST") == "" {
		return errors.New("需要设置 DATABASE_URL 或 PGHOST")
	}
	config, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return errors.New("DATABASE_URL 格式错误")
	}
	config.MaxConns = 10
	config.ConnConfig.ConnectTimeout = 3 * time.Second
	db, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		return err
	}
	defer db.Close()
	s := service{db: db}

	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "migrate":
			return migrate(ctx, db)
		case "issue-token":
			if len(os.Args) == 4 {
				return s.issueToken(ctx, os.Args[2], os.Args[3])
			}
		}
		return errors.New("用法为 logistics [migrate | issue-token 账号 岗位]")
	}

	address := os.Getenv("HTTP_ADDR")
	if address == "" {
		address = ":8080"
	}
	server := &http.Server{
		Addr: address, Handler: s.routes(), ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout: 15 * time.Second, WriteTimeout: 15 * time.Second, IdleTimeout: 60 * time.Second,
	}
	result := make(chan error, 1)
	go func() { result <- server.ListenAndServe() }()
	slog.Info("物流服务开始监听", "address", address)
	select {
	case err := <-result:
		return err
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		return server.Shutdown(shutdown)
	}
}

func migrate(ctx context.Context, db *pgxpool.Pool) error {
	return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(36041228)`); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, schema)
		return err
	})
}

func (s service) issueToken(ctx context.Context, id, role string) error {
	if !validID(id) || !contains([]string{"dispatch", "gate", "yard", "scale", "print", "shipper", "checker", "driver", "registry", "erp"}, role) {
		return errors.New("账号或岗位无效")
	}
	token := newID(32)
	hash := sha256.Sum256([]byte(token))
	result, err := s.db.Exec(ctx, `INSERT INTO accounts (id, role, token_hash) VALUES ($1, $2, $3)
		ON CONFLICT (id) DO UPDATE SET token_hash=EXCLUDED.token_hash, enabled=true WHERE accounts.role=EXCLUDED.role`, id, role, hash[:])
	if err != nil {
		return err
	}
	if result.RowsAffected() != 1 {
		return errors.New("该账号已绑定其他岗位")
	}
	fmt.Println(token)
	return nil
}

func newID(size int) string {
	data := make([]byte, size)
	rand.Read(data)
	return hex.EncodeToString(data)
}
