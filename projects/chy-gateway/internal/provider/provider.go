// Package provider exposes a single, bounded call to an authorized model API.
// The gateway owns authorization, routing, settlement and final stream markers.
package provider

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// An adapter only prepares a request and decodes its response. The shared
// transport owns the single HTTP call and all response limits.
type adapter interface {
	prepare(Account, Request, document) (destination, error)
	decodeJSON([]byte, Request, func([]byte) error) (Usage, error)
	decodeStream(io.Reader, Request, func([]byte) error) (Usage, error)
}

type destination struct {
	url, referenceHeader string
	headers              http.Header
}

// Group binds a public alias to the expected upstream model and its quota pool.
// Zero limits leave only the per-project limits in effect.
type Group struct {
	Name, Upstream  string
	RPM, Concurrent int
	Weight          int // Relative routing weight among accounts for this public model.
}

type Account struct {
	Provider, Model, Key string
	QwenWorkspace        string           // Beijing workspace label, empty for the shared DashScope domain.
	Groups               map[string]Group // Read-only, keyed by public model ID.
}

type Request struct {
	Protocol               string // chat, messages, count
	Body                   []byte
	Stream                 bool
	RequestID, PublicModel string
	Beta                   string       // Optional Anthropic API feature flags for native clients.
	OnReference            func(string) // Optional vendor reference for billing reconciliation.
}
type Usage struct {
	Input, Output int64
	Known         bool
}

var (
	ErrInvalidRequest = errors.New("unsupported provider request")
	ErrUpstream       = errors.New("upstream call failed")
	ErrUnavailable    = errors.New("provider unavailable")
	ErrProtocol       = errors.New("invalid upstream response")
	ErrUsage          = errors.New("unconfirmed upstream usage")
)

type HTTPError struct{ Status int }

func (e *HTTPError) Error() string { return fmt.Sprintf("upstream HTTP %d", e.Status) }
func (e *HTTPError) Unwrap() error { return ErrUpstream }

type document map[string]json.RawMessage

func raw(v any) json.RawMessage { b, _ := json.Marshal(v); return b }

const maxResponse = 16 << 20
const maxTokens int64 = 1<<53 - 1

// Call never forwards caller cookies, authorization headers, target URLs or
// vendor error payloads. JSON responses are emitted once; SSE writes omit
// [DONE] and message_stop so callers can durably save usage before finalizing.
func Call(ctx context.Context, client *http.Client, a Account, r Request, emit func([]byte) error) (Usage, error) {
	if err := ctx.Err(); err != nil {
		return Usage{}, err
	}
	if emit == nil || (r.Protocol != "chat" && r.Protocol != "messages" && r.Protocol != "count") || (r.Stream && r.Protocol == "count") {
		return Usage{}, ErrInvalidRequest
	}
	var body document
	if json.Unmarshal(r.Body, &body) != nil || body == nil || len(body["messages"]) == 0 {
		return Usage{}, ErrInvalidRequest
	}
	if a.Provider == "mock" {
		if a.QwenWorkspace != "" {
			return Usage{}, ErrUnavailable
		}
		return mock(ctx, a.Model, body, r, emit)
	}
	upstream, ok := lookupAdapter(a.Provider)
	if !ok || strings.TrimSpace(a.Key) == "" || strings.TrimSpace(a.Model) == "" {
		return Usage{}, ErrUnavailable
	}
	body["model"] = raw(a.Model)
	if r.Protocol != "count" {
		body["stream"] = raw(r.Stream)
	}
	target, err := upstream.prepare(a, r, body)
	if err != nil {
		return Usage{}, err
	}
	b, err := json.Marshal(body)
	if err != nil {
		return Usage{}, ErrInvalidRequest
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, target.url, bytes.NewReader(b))
	if err != nil {
		return Usage{}, ErrInvalidRequest
	}
	req.Header = target.headers
	req.Header.Set("Content-Type", "application/json")
	if r.Stream {
		req.Header.Set("Accept", "text/event-stream")
	} else {
		req.Header.Set("Accept", "application/json")
	}
	hc := http.Client{Timeout: 180 * time.Second}
	if client != nil {
		hc.Transport = client.Transport
		if client.Timeout > 0 {
			hc.Timeout = client.Timeout
		}
	}
	hc.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	resp, err := hc.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return Usage{}, ctx.Err()
		}
		if errors.Is(err, context.DeadlineExceeded) {
			return Usage{}, context.DeadlineExceeded
		}
		return Usage{}, ErrUpstream
	}
	defer resp.Body.Close()
	if r.OnReference != nil {
		ref := resp.Header.Get(target.referenceHeader)
		if len(ref) > 0 && len(ref) <= 128 && strings.Trim(ref, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.:-") == "" {
			r.OnReference(ref)
		}
	}
	if resp.StatusCode != http.StatusOK {
		return Usage{}, &HTTPError{resp.StatusCode}
	}
	if r.Stream {
		u, err := upstream.decodeStream(resp.Body, r, emit)
		if err != nil && ctx.Err() != nil {
			return u, ctx.Err()
		}
		return u, err
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxResponse+1))
	if err != nil {
		if ctx.Err() != nil {
			return Usage{}, ctx.Err()
		}
		return Usage{}, readError(err)
	}
	if len(data) > maxResponse {
		return Usage{}, ErrProtocol
	}
	return upstream.decodeJSON(data, r, emit)
}

func readError(err error) error {
	if errors.Is(err, context.DeadlineExceeded) {
		return context.DeadlineExceeded
	}
	return ErrUpstream
}

func emitJSON(emit func([]byte) error, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return ErrProtocol
	}
	return emit(b)
}

func validUsage(in, out *int64) (Usage, error) {
	if in == nil || out == nil || *in < 0 || *out < 0 || *in > maxTokens || *out > maxTokens-*in {
		return Usage{}, ErrUsage
	}
	return Usage{*in, *out, true}, nil
}
