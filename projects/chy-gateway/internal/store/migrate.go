// Package store installs the gateway schema and synchronizes the authorized model catalog.
package store

import (
	"context"
	"crypto/sha256"
	_ "embed"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed schema.sql
var schemaSQL string

const schemaVersion = 1

func catalogTx(ctx context.Context, db *pgxpool.Pool, fn func(pgx.Tx) error) error {
	tx, err := db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	// Use a transaction-scoped lock so failure cannot leak a lock into the pool.
	if _, err = tx.Exec(ctx, `SELECT pg_advisory_xact_lock(1128814849,1)`); err != nil {
		return err
	}
	if err = fn(tx); err != nil {
		return err
	}
	return tx.Commit(ctx)
}

// Migrate only bootstraps an empty namespace. Never automatically adopt an
// unversioned database, or mistake a changed migration for an upgrade.
func Migrate(ctx context.Context, db *pgxpool.Pool) error {
	ddl := strings.ReplaceAll(schemaSQL, "\r\n", "\n")
	sum := fmt.Sprintf("%x", sha256.Sum256([]byte(ddl)))
	return catalogTx(ctx, db, func(tx pgx.Tx) error {
		var exists, tracked bool
		if err := tx.QueryRow(ctx, `SELECT to_regnamespace('chy') IS NOT NULL,
    to_regclass('chy.schema_migrations') IS NOT NULL`).Scan(&exists, &tracked); err != nil {
			return err
		}
		if exists {
			if !tracked {
				return errors.New("migrate: unversioned chy schema, manual verification required")
			}
			var ok bool
			if err := tx.QueryRow(ctx, `SELECT count(*)=1 AND bool_and(version=$1 AND checksum=$2) FROM chy.schema_migrations`, schemaVersion, sum).Scan(&ok); err != nil {
				return err
			}
			if !ok {
				return errors.New("migrate: unknown version or checksum mismatch")
			}
			return nil
		}
		// The SQL is also distributed as a standalone psql script. Strip just
		// its outer BEGIN/COMMIT so the checksum commits with the installation.
		_, body, found := strings.Cut(ddl, "\nBEGIN;\n")
		body, _, end := strings.Cut(body, "\nCOMMIT;\n")
		if !found || !end {
			return errors.New("migrate: unexpected migration boundaries")
		}
		if _, err := tx.Exec(ctx, body); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `CREATE TABLE chy.schema_migrations(
    version integer PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT clock_timestamp())`); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `INSERT INTO chy.schema_migrations(version,checksum) VALUES($1,$2)`, schemaVersion, sum)
		return err
	})
}
