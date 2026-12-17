package migrations

import (
	"context"
	_ "embed"
	"errors"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"strings"
	"tracepilot/design"
)

//go:embed 006_team.sql
var team string

func Open(ctx context.Context, dsn string) (*pgxpool.Pool, error) {
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil || cfg.ConnConfig.Database != "tracepilot_team" && !strings.HasPrefix(cfg.ConnConfig.Database, "tracepilot_test_") {
		return nil, errors.New("请指定独立的 tracepilot_team 数据库")
	}
	cfg.ConnConfig.RuntimeParams["search_path"] = "tracepilot,pg_catalog,public"
	cfg.ConnConfig.RuntimeParams["application_name"] = "tracepilot-team"
	cfg.MaxConns = 16
	db, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	err = pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "select pg_advisory_xact_lock(7548317)"); err != nil {
			return err
		}
		var exists bool
		if err := tx.QueryRow(ctx, "select to_regclass('tracepilot.runs') is not null").Scan(&exists); err != nil {
			return err
		}
		if !exists {
			_, ddl, ok := strings.Cut(design.CoreSQL, "BEGIN;")
			if !ok {
				return errors.New("核心迁移格式错误")
			}
			if _, err := tx.Exec(ctx, strings.TrimSuffix(strings.TrimSpace(ddl), "COMMIT;")); err != nil {
				return err
			}
		}
		_, err := tx.Exec(ctx, team)
		return err
	})
	if err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}
