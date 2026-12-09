package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	_ "embed"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

//go:embed workbench.html
var workbench []byte

type businessError struct {
	status int
	text   string
}

func (e businessError) Error() string { return e.text }

func problem(status int, message string) error { return businessError{status, message} }

type reader func(context.Context, actor, *http.Request) (any, error)
type writer func(context.Context, pgx.Tx, actor, *http.Request, []byte) (any, error)

func (s service) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-cache")
		_, _ = w.Write(workbench)
	})
	mux.HandleFunc("GET /livez", func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusNoContent) })
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
		defer cancel()
		var ready bool
		err := s.db.QueryRow(ctx, `SELECT NOT pg_is_in_recovery() AND to_regclass('public.waybill_events') IS NOT NULL`).Scan(&ready)
		if err != nil || !ready {
			http.Error(w, "database unavailable", http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("GET /api/me", s.read(func(_ context.Context, a actor, _ *http.Request) (any, error) {
		return map[string]string{"id": a.ID, "role": a.Role}, nil
	}))
	mux.HandleFunc("GET /api/orders", s.read(s.orders))
	mux.HandleFunc("GET /api/drivers", s.read(s.drivers))
	mux.HandleFunc("GET /api/waybills", s.read(s.waybills))
	mux.HandleFunc("GET /api/waybills/{id}/events", s.read(s.events))
	mux.HandleFunc("GET /api/tickets", s.read(s.tickets))
	mux.HandleFunc("POST /api/orders", s.write(importOrder))
	mux.HandleFunc("POST /api/drivers", s.write(saveDriver))
	mux.HandleFunc("POST /api/waybills", s.write(allocate))
	mux.HandleFunc("POST /api/waybills/{id}/actions", s.write(applyAction))
	return mux
}

func (s service) authenticate(ctx context.Context, r *http.Request) (actor, error) {
	var a actor
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || len(token) != 64 {
		return a, problem(http.StatusUnauthorized, "请输入有效的岗位访问令牌")
	}
	hash := sha256.Sum256([]byte(token))
	err := s.db.QueryRow(ctx, `SELECT id, role FROM accounts WHERE token_hash=$1 AND enabled`, hash[:]).Scan(&a.ID, &a.Role)
	if errors.Is(err, pgx.ErrNoRows) {
		return a, problem(http.StatusUnauthorized, "访问令牌无效")
	}
	return a, err
}

func (s service) read(action reader) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
		defer cancel()
		a, err := s.authenticate(ctx, r)
		if err != nil {
			failure(w, err)
			return
		}
		value, err := action(ctx, a, r)
		if err != nil {
			failure(w, err)
			return
		}
		data, err := json.Marshal(value)
		if err != nil {
			failure(w, err)
			return
		}
		sendJSON(w, http.StatusOK, data)
	}
}

func (s service) write(action writer) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), 8*time.Second)
		defer cancel()
		a, err := s.authenticate(ctx, r)
		if err != nil {
			failure(w, err)
			return
		}
		key := r.Header.Get("Idempotency-Key")
		if !validID(key) {
			failure(w, problem(http.StatusBadRequest, "需要有效的 Idempotency-Key"))
			return
		}
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 64<<10))
		if err != nil {
			failure(w, problem(http.StatusBadRequest, "请求体读取失败或超过 64 KiB"))
			return
		}
		digest := sha256.Sum256(append([]byte(r.URL.Path+"\n"), body...))
		var result []byte
		err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
			inserted, err := tx.Exec(ctx, `INSERT INTO request_results(actor,request_key,digest) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`, a.ID, key, digest[:])
			if err != nil {
				return err
			}
			if inserted.RowsAffected() == 0 {
				var stored []byte
				err := tx.QueryRow(ctx, `SELECT digest,response FROM request_results WHERE actor=$1 AND request_key=$2`, a.ID, key).Scan(&stored, &result)
				if err == nil && !bytes.Equal(stored, digest[:]) {
					return problem(http.StatusConflict, "操作标识已用于另一请求")
				}
				return err
			}
			value, err := action(ctx, tx, a, r, body)
			if err != nil {
				return err
			}
			result, err = json.Marshal(value)
			if err != nil {
				return err
			}
			_, err = tx.Exec(ctx, `UPDATE request_results SET response=$3 WHERE actor=$1 AND request_key=$2`, a.ID, key, result)
			return err
		})
		if err != nil {
			failure(w, err)
			return
		}
		sendJSON(w, http.StatusOK, result)
	}
}

func decode(body []byte, target any) error {
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if err := dec.Decode(target); err != nil || dec.Decode(new(any)) != io.EOF {
		return problem(http.StatusBadRequest, "请求字段或数据格式有误")
	}
	return nil
}

func validID(id string) bool {
	return len(id) > 0 && len(id) <= 100 && !strings.ContainsAny(id, " \t\r\n/\\?#%") && !strings.ContainsRune(id, 0)
}

func sendJSON(w http.ResponseWriter, status int, body []byte) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func failure(w http.ResponseWriter, err error) {
	var business businessError
	var database *pgconn.PgError
	switch {
	case errors.As(err, &business):
	case errors.Is(err, pgx.ErrNoRows):
		business = businessError{http.StatusNotFound, "记录不存在"}
	case errors.As(err, &database) && database.ConstraintName == "waybills_active_plate":
		business = businessError{http.StatusConflict, "该车辆已有在厂运单"}
	default:
		slog.Error("请求执行失败", "error", err)
		business = businessError{http.StatusServiceUnavailable, "服务暂不可用，请用原操作标识重试"}
		w.Header().Set("Retry-After", "2")
	}
	body, _ := json.Marshal(map[string]string{"error": business.text})
	sendJSON(w, business.status, body)
}
