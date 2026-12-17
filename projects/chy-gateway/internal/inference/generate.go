package inference

import (
	"context"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"regexp"
	"time"

	"chy/gateway/internal/observe"
	"chy/gateway/internal/provider"
	"chy/gateway/internal/request"
	"chy/gateway/internal/router"
)

var idemRE = regexp.MustCompile(`^[a-zA-Z0-9._:-]{8,128}$`)

func (s *Server) generate(ctx context.Context, w http.ResponseWriter, r *http.Request, p identity, op, id string) {
	native := op != "chat"
	key := r.Header.Get("Idempotency-Key")
	if native && len(r.Header.Values("Idempotency-Key")) == 0 {
		key = id
	}
	media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || media != "application/json" || len(r.Header.Values("Idempotency-Key")) > 1 || !idemRE.MatchString(key) ||
		(r.URL.RawQuery != "" && !(native && r.URL.RawQuery == "beta=true")) {
		fail(w, native, false, id, bad)
		return
	}
	beta := ""
	if native {
		version := r.Header.Get("Anthropic-Version")
		if (version != "" && version != "2023-06-01") || len(r.Header.Values("Anthropic-Version")) > 1 || len(r.Header.Values("Anthropic-Beta")) > 1 {
			fail(w, true, false, id, bad)
			return
		}
		beta = r.Header.Get("Anthropic-Beta")
	}
	const limit = 1 << 20
	raw, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if len(raw) > limit {
		fail(w, native, false, id, fault{413, "request_too_large", "请求体超过 1 MiB。"})
		return
	}
	if err != nil {
		fail(w, native, false, id, bad)
		return
	}
	in, err := request.Parse(op, raw)
	if err != nil {
		fail(w, native, false, id, bad)
		return
	}
	routes, f := s.routes(ctx, p, in.Model, native)
	if f.status != 0 {
		fail(w, native, false, id, f)
		return
	}
	// Limits belong to the public model and are identical on every channel.
	if int64(in.MaxTokens) > routes[0].output || in.Estimate+int64(in.MaxTokens) > routes[0].window {
		fail(w, native, false, id, bad)
		return
	}
	c := call{identity: p, id: id, idem: key, protocol: op, beta: beta, input: in}
	a, selection := s.selectRoute(routes, in.Estimate, int64(in.MaxTokens))
	if selection == nil {
		original, problem := id, busy
		if op != "count" {
			original, problem = lookupDuplicate(ctx, s.DB, c, s.requestHash(c))
		}
		fail(w, native, false, original, problem)
		return
	}
	defer selection.Cancel()
	c.route = a
	// Admission must precede any financial or provider side effect. The lease
	// spans the whole response, including streaming and final accounting.
	lease, f := s.acquire(ctx, modelPool(p, a, op), id)
	if f.status != 0 {
		fail(w, native, false, id, f)
		return
	}
	defer lease.release()
	if op != "count" {
		original, f := s.reserve(ctx, c)
		if f.status != 0 {
			fail(w, native, false, original, f)
			return
		}
		if err = s.beginAttempt(ctx, c); err != nil {
			slog.Warn("dispatch blocked", "request_id", id)
			fail(w, native, false, id, busy)
			return
		}
	}
	lease.dispatched = true
	s.dispatch(r.Context(), w, c, selection)
}

func (s *Server) dispatch(parent context.Context, w http.ResponseWriter, c call, selection *router.Selection) {
	ctx, cancel := context.WithTimeout(parent, 180*time.Second)
	defer cancel()
	var data []byte
	var first *time.Time
	var delay time.Duration
	var reference string
	stream, native, count := c.input.Stream, c.protocol != "chat", c.protocol == "count"
	sent, writeFailed := false, false
	rc := http.NewResponseController(w)
	start := time.Now()
	u, err := provider.Call(ctx, s.Client, c.account, provider.Request{
		Protocol: c.protocol, Body: c.input.Canonical, Stream: stream, RequestID: c.id, PublicModel: c.model, Beta: c.beta,
		OnReference: func(ref string) { reference = ref },
	}, func(raw []byte) error {
		if first == nil {
			now := time.Now()
			first = &now
			delay = now.Sub(start)
		}
		if !stream {
			data = raw
			return nil
		}
		if !sent {
			w.Header().Set("Content-Type", "text/event-stream")
			w.Header().Set("X-Accel-Buffering", "no")
			sent = true
		}
		_, e := w.Write(raw)
		if e == nil {
			e = rc.Flush()
		}
		if e != nil {
			writeFailed = true
		}
		return e
	})
	elapsed := time.Since(start)
	selection.Report(routeResult(err, u.Known || count, writeFailed || parent.Err() != nil), elapsed)
	o := classify(err, u, count)
	observe.Provider(c.account.Provider, c.model, o.result, elapsed, delay, u.Input, u.Output)
	if !count {
		if err = s.finish(c, u, o, first, reference); err != nil {
			slog.Error("usage commit unconfirmed", "request_id", c.id)
			fail(w, native, sent, c.id, busy)
			return
		}
	}
	if o.problem.status != 0 {
		fail(w, native, sent, c.id, o.problem)
		return
	}
	if !stream {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_, _ = w.Write(data)
		return
	}
	end := "data: [DONE]\n\n"
	if native {
		end = "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n"
	}
	_, _ = io.WriteString(w, end)
	_ = rc.Flush()
}
