// Package observe exposes low-cardinality metrics through the default Prometheus registry.
package observe

import (
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"chy/gateway/internal/provider"
	"github.com/google/uuid"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/promauto"
)

var (
	buckets  = []float64{.005, .01, .025, .05, .1, .25, .5, 1, 2.5, 5, 10, 20, 30, 60, 90, 120, 180, 240}
	requests = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "chy_http_requests_total", Help: "Completed HTTP requests by route template, method and status.",
	}, []string{"route", "method", "status"})
	duration = promauto.NewHistogramVec(prometheus.HistogramOpts{
		Name: "chy_http_duration_seconds", Help: "HTTP handler time including the full response stream.", Buckets: buckets,
	}, []string{"route", "method"})
	inflight = promauto.NewGaugeVec(prometheus.GaugeOpts{
		Name: "chy_inflight_requests", Help: "HTTP requests currently in progress.",
	}, []string{"route", "method"})
	calls = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "chy_provider_calls_total", Help: "Upstream attempts by provider, configured model and normalized result.",
	}, []string{"provider", "model", "result"})
	providerDuration = promauto.NewHistogramVec(prometheus.HistogramOpts{
		Name: "chy_provider_duration_seconds", Help: "Elapsed time of each upstream attempt.", Buckets: buckets,
	}, []string{"provider", "model"})
	firstOutput = promauto.NewHistogramVec(prometheus.HistogramOpts{
		Name: "chy_provider_first_output_seconds", Help: "Time to first output when observed.", Buckets: buckets,
	}, []string{"provider", "model"})
	tokens = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "chy_provider_tokens_total", Help: "Reported upstream tokens, excluding unknown quantities.",
	}, []string{"provider", "model", "direction"})
	modelName  = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$`)
	admissions = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "chy_quota_admissions_total", Help: "Admission decisions by configured provider and model group.",
	}, []string{"provider", "model_group", "kind", "result"})
	releaseErrors = promauto.NewCounterVec(prometheus.CounterOpts{
		Name: "chy_quota_release_errors_total", Help: "Concurrent leases that could not be explicitly released.",
	}, []string{"provider", "model_group", "kind"})
)

// Call with configured groups and fixed enums only. IDs and raw model names
// supplied by clients must never become time-series labels.
func Admission(provider, group, kind, result string) {
	admissions.WithLabelValues(provider, group, kind, result).Inc()
}

func LeaseReleaseError(provider, group, kind string) {
	releaseErrors.WithLabelValues(provider, group, kind).Inc()
}

// HTTP wraps the business ServeMux. Never use a client-supplied path, ID or method as a label.
func HTTP(mux *http.ServeMux) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		w.Header().Set("X-Request-Id", uuid.NewString())
		_, pattern := mux.Handler(r)
		route, method := labels(pattern, r.Method)
		active := inflight.WithLabelValues(route, method)
		active.Inc()
		rec := &recorder{ResponseWriter: w}
		completed := false
		defer func() {
			active.Dec()
			status := rec.status
			if status == 0 {
				status = http.StatusOK
				if !completed {
					status = http.StatusInternalServerError
				}
			}
			requests.WithLabelValues(route, method, strconv.Itoa(status)).Inc()
			duration.WithLabelValues(route, method).Observe(time.Since(start).Seconds())
		}()
		mux.ServeHTTP(rec, r)
		completed = true
	})
}

func labels(pattern, method string) (string, string) {
	switch method {
	case "GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS":
	default:
		method = "OTHER"
	}
	// ServeMux's implicit slash redirects may return the actual request path
	// instead of a pattern. The application registers method-qualified routes.
	if pattern == "" || strings.HasSuffix(pattern, "/") {
		return "unmatched", method
	}
	_, route, qualified := strings.Cut(pattern, " ")
	if !qualified {
		route = pattern
	}
	return route, method
}

type recorder struct {
	http.ResponseWriter
	status int
}

func (w *recorder) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (w *recorder) WriteHeader(status int) {
	if w.status == 0 && (status >= 200 || status == http.StatusSwitchingProtocols) {
		w.status = status
	}
	w.ResponseWriter.WriteHeader(status)
}

func (w *recorder) Write(p []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return w.ResponseWriter.Write(p)
}

func (w *recorder) Flush() { _ = w.FlushError() }

func (w *recorder) FlushError() error {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return http.NewResponseController(w.ResponseWriter).Flush()
}

// Provider records one dispatch. model must come from the authorized catalog,
// never the unvalidated request body. A nonpositive first means no output.
func Provider(name, model, result string, elapsed, first time.Duration, in, out int64) {
	if name != "mock" && !slices.Contains(provider.ProductionProviders(), name) {
		name = "other"
	}
	if !modelName.MatchString(model) {
		model = "other"
	}
	switch result {
	case "success", "rejected", "unknown", "cancelled", "error":
	default:
		result = "error"
	}
	calls.WithLabelValues(name, model, result).Inc()
	if elapsed >= 0 {
		providerDuration.WithLabelValues(name, model).Observe(elapsed.Seconds())
	}
	if first > 0 {
		firstOutput.WithLabelValues(name, model).Observe(first.Seconds())
	}
	if in > 0 {
		tokens.WithLabelValues(name, model, "input").Add(float64(in))
	}
	if out > 0 {
		tokens.WithLabelValues(name, model, "output").Add(float64(out))
	}
}
