package phase2

import (
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"strconv"
	"time"
)

//go:embed lab.html
var page []byte

func write(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
func problem(w http.ResponseWriter, err error) {
	status := 500
	msg := "数据库操作未完成"
	switch {
	case errors.Is(err, ErrInput):
		status = 400
		msg = err.Error()
	case errors.Is(err, ErrMissing):
		status = 404
		msg = err.Error()
	case errors.Is(err, ErrConflict):
		status = 409
		msg = err.Error()
	}
	write(w, status, map[string]string{"error": msg})
}
func decode(w http.ResponseWriter, r *http.Request, v any) bool {
	body := http.MaxBytesReader(w, r.Body, 8192)
	decoder := json.NewDecoder(body)
	decoder.DisallowUnknownFields()
	if decoder.Decode(v) != nil || decoder.Decode(new(any)) != io.EOF {
		problem(w, ErrInput)
		return false
	}
	return true
}

func (s *Store) Handler(addr string) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write(page)
	})
	mux.HandleFunc("POST /v1/sessions", func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Service string `json:"service_id"`
		}
		if !decode(w, r, &body) {
			return
		}
		if body.Service != "gateway" && body.Service != Service {
			write(w, 403, map[string]string{"error": "未获服务授权"})
			return
		}
		id, err := s.Session(r.Context())
		if err != nil {
			problem(w, err)
			return
		}
		write(w, 201, map[string]string{"session_id": id})
	})
	mux.HandleFunc("POST /v1/runs", func(w http.ResponseWriter, r *http.Request) {
		var i Input
		if !decode(w, r, &i) {
			return
		}
		id, fresh, err := s.Submit(r.Context(), i, r.Header.Get("Idempotency-Key"))
		if err != nil {
			problem(w, err)
			return
		}
		snap, err := s.Get(r.Context(), id)
		if err != nil {
			problem(w, err)
			return
		}
		status := 200
		if fresh {
			status = 202
		}
		write(w, status, map[string]any{"run_id": snap.ID, "last_seq": snap.Seq, "status": snap.Status})
	})
	detail := func(w http.ResponseWriter, r *http.Request) {
		snap, err := s.Get(r.Context(), r.PathValue("id"))
		if err != nil {
			problem(w, err)
			return
		}
		write(w, 200, snap)
	}
	mux.HandleFunc("GET /v1/runs/{id}", detail)
	mux.HandleFunc("POST /v1/runs/{id}/cancel", func(w http.ResponseWriter, r *http.Request) {
		if !decode(w, r, &struct{}{}) {
			return
		}
		if err := s.Decide(r.Context(), r.PathValue("id"), "cancel", "", 0); err != nil {
			problem(w, err)
			return
		}
		detail(w, r)
	})
	mux.HandleFunc("POST /v1/runs/{id}/review", func(w http.ResponseWriter, r *http.Request) {
		var v struct {
			Decision string `json:"decision"`
			Reason   string `json:"reason"`
			Seq      int64  `json:"last_seq"`
		}
		if !decode(w, r, &v) {
			return
		}
		switch v.Decision {
		case "resume":
		case "cancel":
			v.Decision = "abort"
		default:
			problem(w, ErrInput)
			return
		}
		if err := s.Decide(r.Context(), r.PathValue("id"), v.Decision, v.Reason, v.Seq); err != nil {
			problem(w, err)
			return
		}
		detail(w, r)
	})
	mux.HandleFunc("PUT /v1/runs/{id}/feedback", func(w http.ResponseWriter, r *http.Request) {
		var v struct {
			Rating string `json:"rating"`
			Note   string `json:"note"`
		}
		if !decode(w, r, &v) {
			return
		}
		if err := s.Feedback(r.Context(), r.PathValue("id"), v.Rating, v.Note); err != nil {
			problem(w, err)
			return
		}
		w.WriteHeader(204)
	})
	mux.HandleFunc("GET /v1/runs/{id}/events", s.stream)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if r.Host != addr || (origin != "" && origin != "http://"+addr) || r.Header.Get("Sec-Fetch-Site") == "cross-site" {
			http.Error(w, "Forbidden", 403)
			return
		}
		if r.Method == "POST" || r.Method == "PUT" {
			m, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
			if m != "application/json" {
				http.Error(w, "JSON only", 415)
				return
			}
		}
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'")
		mux.ServeHTTP(w, r)
	})
}

// 断线只取消本次订阅。游标来自浏览器 Last-Event-ID 或首次重连时指定的 after。
func (s *Store) Stream(w http.ResponseWriter, r *http.Request, active func() bool) {
	s.eventsHTTP(w, r, active)
}
func (s *Store) stream(w http.ResponseWriter, r *http.Request) { s.eventsHTTP(w, r, nil) }
func (s *Store) eventsHTTP(w http.ResponseWriter, r *http.Request, active func() bool) {
	raw := r.Header.Get("Last-Event-ID")
	if raw == "" {
		raw = r.URL.Query().Get("after")
	}
	var after int64
	if raw != "" {
		n, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || n < 0 {
			problem(w, ErrInput)
			return
		}
		after = n
	}
	rc := http.NewResponseController(w)
	first := true
	for {
		if active != nil && !active() {
			return
		}
		events, status, err := s.Events(r.Context(), r.PathValue("id"), after)
		if err != nil {
			if first {
				problem(w, err)
			}
			return
		}
		if first {
			w.Header().Set("Content-Type", "text/event-stream")
			first = false
		}
		for _, e := range events {
			// 早期练习记录中可能含有复核原因，只允许白名单字段进入订阅。
			var public map[string]json.RawMessage
			if json.Unmarshal(e.Data, &public) != nil {
				return
			}
			for name := range public {
				switch name {
				case "mode", "lease_epoch", "step_no", "name", "aliases", "code", "previous_step", "decision":
				default:
					delete(public, name)
				}
			}
			e.Data = encode(public)
			if _, err := fmt.Fprintf(w, "id: %d\nevent: progress\ndata: %s\n\n", e.Seq, encode(e)); err != nil {
				return
			}
			after = e.Seq
		}
		if err := rc.Flush(); err != nil {
			return
		}
		if status != "queued" && status != "running" {
			return
		}
		select {
		case <-r.Context().Done():
			return
		case <-time.After(200 * time.Millisecond):
		}
	}
}
