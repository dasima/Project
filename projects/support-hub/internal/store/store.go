// Package store persists a complete support-hub state with optimistic concurrency.
package store

import (
	"bytes"
	"context"
	"database/sql"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	_ "github.com/jackc/pgx/v5/stdlib"
)

var ErrConflict = errors.New("客服数据已更新，请刷新后重试")

//go:embed schema.sql
var migration string

type Store struct {
	db    *sql.DB
	table string
	file  string
}

// Open uses PostgreSQL whenever a DSN is supplied. Local mode is only selected
// when the caller passes an explicit file path and an empty DSN.
func Open(ctx context.Context, dsn, file string) (*Store, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if dsn != "" {
		return openDB(ctx, dsn, "support_hub")
	}
	if strings.TrimSpace(file) == "" {
		return nil, errors.New("请配置 PostgreSQL 连接或显式指定本地演示文件")
	}
	if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
		return nil, err
	}
	return &Store{file: file}, nil
}

func openDB(ctx context.Context, dsn, schema string) (*Store, error) {
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(5)
	db.SetMaxIdleConns(2)
	db.SetConnMaxIdleTime(5 * time.Minute)
	space := pgx.Identifier{schema}.Sanitize()
	if err = initialize(ctx, db, space); err != nil {
		db.Close()
		return nil, fmt.Errorf("初始化客服数据库失败: %w", err)
	}
	return &Store{db: db, table: space + ".state"}, nil
}

func initialize(ctx context.Context, db *sql.DB, schema string) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// Serialize migrations across simultaneously starting workers.
	if _, err = tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(hashtext($1))", schema); err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, strings.ReplaceAll(migration, "support_hub", schema)); err != nil {
		return err
	}
	return tx.Commit()
}

// Ready checks the initialized state row without fetching the full snapshot.
func (s *Store) Ready(ctx context.Context) error {
	if s.db == nil {
		_, err := os.Stat(s.file)
		return err
	}
	var revision int64
	return s.db.QueryRowContext(ctx, "SELECT revision FROM "+s.table+" WHERE singleton").Scan(&revision)
}

func (s *Store) Close() error {
	if s.db != nil {
		return s.db.Close()
	}
	return nil
}

type snapshot struct {
	Revision int64           `json:"revision"`
	Data     json.RawMessage `json:"data"`
}

func validObject(data []byte) bool {
	trimmed := bytes.TrimSpace(data)
	return len(trimmed) > 0 && trimmed[0] == '{' && json.Valid(trimmed)
}

func (s *Store) Load(ctx context.Context) ([]byte, int64, error) {
	if err := ctx.Err(); err != nil {
		return nil, 0, err
	}
	if s.db != nil {
		var data []byte
		var revision int64
		err := s.db.QueryRowContext(ctx, "SELECT data,revision FROM "+s.table+" WHERE singleton").Scan(&data, &revision)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, 0, nil
		}
		return data, revision, err
	}
	b, err := os.ReadFile(s.file)
	if errors.Is(err, os.ErrNotExist) {
		return nil, 0, nil
	}
	if err != nil {
		return nil, 0, err
	}
	var v snapshot
	if err = json.Unmarshal(b, &v); err != nil {
		return nil, 0, err
	}
	if v.Revision < 1 || !validObject(v.Data) {
		return nil, 0, errors.New("本地演示数据损坏，请从备份恢复")
	}
	return v.Data, v.Revision, nil
}

// The local demo supports a single application process. Protect CAS operations
// across all handles in that process. Multiple workers must use PostgreSQL.
var fileWrites sync.Mutex

func (s *Store) Save(ctx context.Context, data []byte, expected int64) (int64, error) {
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	if expected < 0 || !validObject(data) {
		return 0, errors.New("客服数据必须是 JSON 对象且版本号不得为负数")
	}
	if s.db != nil {
		var next int64
		var err error
		if expected == 0 {
			err = s.db.QueryRowContext(ctx, "INSERT INTO "+s.table+
				" (singleton,revision,data) VALUES (true,1,$1::jsonb) ON CONFLICT (singleton) DO NOTHING RETURNING revision", string(data)).Scan(&next)
		} else {
			err = s.db.QueryRowContext(ctx, "UPDATE "+s.table+
				" SET data=$1::jsonb, revision=revision+1, updated_at=now() WHERE singleton AND revision=$2 RETURNING revision", string(data), expected).Scan(&next)
		}
		if errors.Is(err, sql.ErrNoRows) {
			return 0, ErrConflict
		}
		return next, err
	}
	fileWrites.Lock()
	defer fileWrites.Unlock()
	_, actual, err := s.Load(ctx)
	if err != nil {
		return 0, err
	}
	if actual != expected {
		return 0, ErrConflict
	}
	b, err := json.Marshal(snapshot{expected + 1, data})
	if err != nil {
		return 0, err
	}
	f, err := os.CreateTemp(filepath.Dir(s.file), ".support-hub-*")
	if err != nil {
		return 0, err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(b); err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return 0, err
	}
	if closeErr != nil {
		return 0, closeErr
	}
	if err = ctx.Err(); err != nil {
		return 0, err
	}
	if err = os.Rename(f.Name(), s.file); err != nil {
		return 0, err
	}
	return expected + 1, nil
}
