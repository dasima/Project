package benchmark

import (
	_ "embed"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed center.html
var page []byte

func write(w http.ResponseWriter, status int, data any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(data)
}
func fail(w http.ResponseWriter, err error) {
	status, msg := 500, "评测记录不可用"
	if errors.Is(err, pgx.ErrNoRows) {
		status, msg = 404, "找不到本服务的记录"
	}
	if errors.Is(err, ErrInvalid) {
		status, msg = 400, "请检查题集、版本、方案和参数"
	}
	write(w, status, map[string]string{"error": msg})
}
func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192))
	d.DisallowUnknownFields()
	if media != "application/json" || d.Decode(v) != nil || d.Decode(new(any)) != io.EOF {
		fail(w, ErrInvalid)
		return false
	}
	return true
}

// Handler 由外层认证路由注入身份。Web 端只执行离线回归，用户无法提交模型地址、凭据或数据范围。
func Handler(db *pgxpool.Pool, workspace, service, member string, canWrite bool) http.Handler {
	s := store{db, workspace, service, member}
	m := http.NewServeMux()
	m.HandleFunc("GET /v1/eval/{$}", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write(page)
	})
	m.HandleFunc("GET /v1/eval/batches", func(w http.ResponseWriter, r *http.Request) {
		rows, err := s.list(r.Context())
		if err != nil {
			fail(w, err)
			return
		}
		write(w, 200, map[string]any{"batches": rows, "can_write": canWrite})
	})
	create := func(w http.ResponseWriter, r *http.Request, c Config, parent string) {
		b, err := Execute(r.Context(), c, nil, nil)
		if err != nil {
			fail(w, err)
			return
		}
		b.Meta.Parent = parent
		if err = s.save(r.Context(), &b); err != nil {
			fail(w, err)
			return
		}
		write(w, http.StatusCreated, b)
	}
	m.HandleFunc("POST /v1/eval/batches", func(w http.ResponseWriter, r *http.Request) {
		var c Config
		if !decode(w, r, &c) {
			return
		}
		create(w, r, c, "")
	})
	m.HandleFunc("GET /v1/eval/batches/{id}", func(w http.ResponseWriter, r *http.Request) {
		b, err := s.load(r.Context(), r.PathValue("id"))
		if err != nil {
			fail(w, err)
			return
		}
		if r.URL.Query().Get("download") == "1" {
			w.Header().Set("Content-Disposition", `attachment; filename="tracepilot-`+b.ID+`.json"`)
		}
		write(w, 200, b)
	})
	m.HandleFunc("POST /v1/eval/batches/{id}/review", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Key      string `json:"key"`
			Variant  string `json:"variant"`
			Decision string `json:"decision"`
			Note     string `json:"note"`
		}
		if !decode(w, r, &body) {
			return
		}
		if err := s.review(r.Context(), r.PathValue("id"), Review{Key: body.Key, Variant: body.Variant, Decision: body.Decision, Note: body.Note}); err != nil {
			fail(w, err)
			return
		}
		write(w, 200, map[string]bool{"saved": true})
	})
	m.HandleFunc("POST /v1/eval/batches/{id}/replay", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Key      string `json:"key"`
			Revision string `json:"revision"`
		}
		if !decode(w, r, &body) {
			return
		}
		b, err := s.load(r.Context(), r.PathValue("id"))
		if err != nil {
			fail(w, err)
			return
		}
		c := b.Meta.Config
		c.Revision = body.Revision
		if b.Meta.Live || b.Meta.Dataset != DatasetVersion {
			fail(w, ErrInvalid)
			return
		}
		if body.Key != "" {
			found := false
			for _, x := range b.Results {
				if x.Key == body.Key {
					found = true
				}
			}
			if !found {
				fail(w, ErrInvalid)
				return
			}
			c.Only = body.Key
		}
		create(w, r, c, b.ID)
	})
	m.HandleFunc("GET /v1/eval/batches/{id}/compare", func(w http.ResponseWriter, r *http.Request) {
		old, err := s.load(r.Context(), r.URL.Query().Get("base"))
		if err != nil {
			fail(w, err)
			return
		}
		now, err := s.load(r.Context(), r.PathValue("id"))
		if err != nil {
			fail(w, err)
			return
		}
		delta, err := Compare(old, now)
		if err != nil {
			fail(w, ErrInvalid)
			return
		}
		write(w, 200, delta)
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if strings.TrimSpace(member) == "" || workspace == "" || service == "" || (!canWrite && r.Method != http.MethodGet && r.Method != http.MethodHead) {
			write(w, 403, map[string]string{"error": "没有评测写入权限"})
			return
		}
		m.ServeHTTP(w, r)
	})
}
