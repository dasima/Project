package observe

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/prometheus/client_golang/prometheus"
)

func sample(t *testing.T, name string, labels map[string]string) float64 {
	t.Helper()
	families, err := prometheus.DefaultGatherer.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range families {
		if f.GetName() != name {
			continue
		}
		for _, m := range f.Metric {
			if len(m.Label) != len(labels) {
				continue
			}
			matched := true
			for _, pair := range m.Label {
				if labels[pair.GetName()] != pair.GetValue() {
					matched = false
				}
			}
			if matched {
				return m.GetCounter().GetValue() + m.GetGauge().GetValue() + float64(m.GetHistogram().GetSampleCount())
			}
		}
	}
	return 0
}

type controlledWriter struct {
	*httptest.ResponseRecorder
	deadline time.Time
}

func (w *controlledWriter) SetWriteDeadline(d time.Time) error {
	w.deadline = d
	return nil
}

func TestHTTPStream(t *testing.T) {
	mux := http.NewServeMux()
	rec := &controlledWriter{ResponseRecorder: httptest.NewRecorder()}
	d := time.Now().Add(time.Second)
	labels := map[string]string{"route": "/v1/requests/{id}", "method": "GET"}
	count := map[string]string{"route": labels["route"], "method": "GET", "status": "202"}
	before := sample(t, "chy_http_requests_total", count)
	mux.HandleFunc("GET /v1/requests/{id}", func(w http.ResponseWriter, r *http.Request) {
		if r.PathValue("id") != "sensitive" || sample(t, "chy_inflight_requests", labels) != 1 {
			t.Fatal("missing route value or in-flight observation")
		}
		if err := http.NewResponseController(w).SetWriteDeadline(d); err != nil {
			t.Fatal(err)
		}
		w.WriteHeader(http.StatusAccepted)
		w.(http.Flusher).Flush()
		if !rec.Flushed {
			t.Fatal("SSE flush did not reach underlying writer")
		}
		if err := http.NewResponseController(w).Flush(); err != nil {
			t.Fatal(err)
		}
		_, _ = w.Write([]byte("data: hello\n\n"))
	})
	r := httptest.NewRequest("GET", "/v1/requests/sensitive?token=untrusted", nil)
	r.Header.Set("X-Request-Id", "untrusted")
	HTTP(mux).ServeHTTP(rec, r)
	id, err := uuid.Parse(rec.Header().Get("X-Request-Id"))
	if err != nil || id.Version() != 4 || !d.Equal(rec.deadline) || rec.Body.String() != "data: hello\n\n" {
		t.Fatal("response ID, deadline or stream changed")
	}
	if sample(t, "chy_inflight_requests", labels) != 0 || sample(t, "chy_http_requests_total", count) != before+1 ||
		sample(t, "chy_http_duration_seconds", labels) < 1 {
		t.Fatal("incorrect HTTP metrics")
	}
}

func TestHTTPUnknownRouteAndStatus(t *testing.T) {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /scoped/{id}/", func(http.ResponseWriter, *http.Request) {})
	for _, tc := range []struct{ method, path, label, code string }{
		{"CUSTOM", "/private", "OTHER", "404"},
		{"GET", "/scoped/private%20data", "GET", "301"},
	} {
		labels := map[string]string{"route": "unmatched", "method": tc.label, "status": tc.code}
		before := sample(t, "chy_http_requests_total", labels)
		HTTP(mux).ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(tc.method, tc.path, nil))
		if sample(t, "chy_http_requests_total", labels) != before+1 {
			t.Errorf("unsafe or wrong route label for %s", tc.path)
		}
	}
}

func TestQuotaMetrics(t *testing.T) {
	labels := map[string]string{"provider": "openai", "model_group": "gpt", "kind": "gen"}
	before := sample(t, "chy_quota_release_errors_total", labels)
	LeaseReleaseError("openai", "gpt", "gen")
	if sample(t, "chy_quota_release_errors_total", labels) != before+1 {
		t.Fatal("missing lease release error")
	}
	labels["result"] = "group_concurrent"
	before = sample(t, "chy_quota_admissions_total", labels)
	Admission("openai", "gpt", "gen", "group_concurrent")
	if sample(t, "chy_quota_admissions_total", labels) != before+1 {
		t.Fatal("missing group admission decision")
	}
}

func TestChatProviderLabels(t *testing.T) {
	for _, name := range []string{"deepseek", "qwen", "minimax", "xai", "unregistered"} {
		expected := name
		if name == "unregistered" {
			expected = "other"
		}
		labels := map[string]string{"provider": expected, "model": "chat-test", "result": "success"}
		before := sample(t, "chy_provider_calls_total", labels)
		Provider(name, "chat-test", "success", time.Second, time.Millisecond, 10, 5)
		if sample(t, "chy_provider_calls_total", labels) != before+1 {
			t.Errorf("missing distinct provider label for %q", name)
		}
	}
}

func TestProvider(t *testing.T) {
	l := map[string]string{"provider": "openai", "model": "test-tiny"}
	first := sample(t, "chy_provider_first_output_seconds", l)
	l["direction"] = "input"
	used := sample(t, "chy_provider_tokens_total", l)
	Provider("openai", "test-tiny", "success", time.Second, 50*time.Millisecond, 8, 13)
	Provider("openai", "test-tiny", "cancelled", time.Second, 0, -1, 0)
	if sample(t, "chy_provider_tokens_total", l) != used+8 {
		t.Fatal("unexpected input total")
	}
	delete(l, "direction")
	if sample(t, "chy_provider_first_output_seconds", l) != first+1 {
		t.Fatal("missing output skewed first-output histogram")
	}
	l["result"] = "cancelled"
	if sample(t, "chy_provider_calls_total", l) < 1 {
		t.Fatal("missing cancellation")
	}
}

type queueRow struct{ err error }

func (q queueRow) QueryRow(context.Context, string, ...any) pgx.Row { return q }
func (q queueRow) Scan(dst ...any) error {
	if q.err != nil {
		return q.err
	}
	*dst[0].(*int64), *dst[1].(*int64), *dst[2].(*int64), *dst[3].(*float64) = 9, 2, 4, 47.5
	return nil
}

func TestQueueSnapshot(t *testing.T) {
	cancelled, stop := context.WithCancel(t.Context())
	stop()
	Queue(cancelled, nil)
	Queue(cancelled, nil)
	before := sample(t, "chy_queue_refresh_errors_total", nil)
	refresh(t.Context(), queueRow{})
	refresh(t.Context(), queueRow{err: errors.New("unavailable")})
	if sample(t, "chy_queue_refresh_errors_total", nil) != before+1 ||
		sample(t, "chy_queue_last_success_timestamp_seconds", nil) <= 0 ||
		sample(t, "chy_outbox_events", map[string]string{"status": "ready"}) != 9 ||
		sample(t, "chy_outbox_events", map[string]string{"status": "dead"}) != 2 ||
		sample(t, "chy_requests_in_review", nil) != 4 || sample(t, "chy_outbox_oldest_seconds", nil) != 47.5 {
		t.Fatal("failed refresh must preserve last known snapshot and count error")
	}
}
