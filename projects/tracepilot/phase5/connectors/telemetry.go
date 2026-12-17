package connectors

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"
	"tracepilot/phase1"
)

// 用 range vector 读取原始采样时间，避免 PromQL 五分钟 lookback 把旧值当成新事故。
// 分桶取组内最大值，只表示最慢实例的已发布指标，不能用作全局 P99。
func (c Config) metrics(ctx context.Context, s Scope, metric, group string, step int) (phase1.ToolResult, error) {
	r := good()
	var res struct {
		Status string
		Data   struct {
			ResultType string
			Result     []struct {
				Metric map[string]string
				Values [][2]json.RawMessage
			}
		}
	}
	q := fmt.Sprintf(`tracepilot_%s{service="%s"}[%dms]`, metric, s.Service, s.End.Sub(s.Start).Milliseconds()+2)
	if err := get(ctx, c.Prometheus, "/api/v1/query", url.Values{"query": {q}, "time": {s.End.Format(time.RFC3339Nano)}}, &res); err != nil {
		return r, err
	}
	if res.Status != "success" || res.Data.ResultType != "matrix" {
		return r, badResponse
	}
	type point struct {
		key   string
		at    time.Time
		value float64
	}
	type bucket struct {
		key string
		n   time.Duration
	}
	points := map[bucket]point{}
	for _, series := range res.Data.Result {
		key := series.Metric[group]
		if series.Metric["service"] != s.Service || !word.MatchString(key) {
			continue
		}
		for _, v := range series.Values {
			var stamp float64
			var text string
			if json.Unmarshal(v[0], &stamp) != nil || json.Unmarshal(v[1], &text) != nil {
				return r, badResponse
			}
			at := time.UnixMilli(int64(math.Round(stamp * 1000))).UTC()
			if !s.has(at) {
				continue
			}
			value, err := strconv.ParseFloat(text, 64)
			if err != nil || math.IsNaN(value) || math.IsInf(value, 0) {
				continue
			}
			k := bucket{key, at.Sub(s.Start) / (time.Duration(step) * time.Second)}
			if prev, ok := points[k]; !ok || value > prev.value {
				points[k] = point{key, at, value}
			}
		}
	}
	var sorted []point
	for _, p := range points {
		sorted = append(sorted, p)
	}
	sort.Slice(sorted, func(i, j int) bool {
		if sorted[i].at.Equal(sorted[j].at) {
			return sorted[i].key < sorted[j].key
		}
		return sorted[i].at.After(sorted[j].at)
	})
	unit := "ratio"
	if strings.HasSuffix(metric, "_ms") {
		unit = "ms"
	}
	for i, p := range sorted {
		if i == 20 {
			r.Truncated = true
			break
		}
		r.Items = append(r.Items, phase1.Item{ID: fmt.Sprintf("M%d", i+1), At: p.at.Format(time.RFC3339Nano),
			Text: fmt.Sprintf("metric=%s value=%g unit=%s %s=%s step_seconds=%d aggregation=max", metric, p.value, unit, group, p.key, step)})
	}
	return r, nil
}

func (c Config) logs(ctx context.Context, s Scope, signal, scope string, limit int) (phase1.ToolResult, error) {
	r := good()
	var res struct {
		Status string
		Data   struct {
			ResultType string
			Result     []struct {
				Stream map[string]string
				Values [][2]string
			}
		}
	}
	selector := fmt.Sprintf(`{service="%s",job="tracepilot"}`, s.Service)
	if scope == "selected_request" {
		selector += ` |= "trace=` + s.Selected + ` "`
	}
	selector += map[string]string{"http_5xx": ` |= "status=5"`, "error": ` |= "level=error"`, "upstream_429": ` |= "upstream_429"`, "pool_wait_timeout": ` |= "pool_wait_timeout"`, "upstream_timeout": ` |= "upstream_timeout"`}[signal]
	q := url.Values{"query": {selector}, "start": {strconv.FormatInt(s.Start.UnixNano(), 10)}, "end": {strconv.FormatInt(s.End.UnixNano(), 10)}, "direction": {"backward"}, "limit": {strconv.Itoa(limit + 1)}}
	if err := get(ctx, c.Loki, "/loki/api/v1/query_range", q, &res); err != nil {
		return r, err
	}
	if res.Status != "success" || res.Data.ResultType != "streams" {
		return r, badResponse
	}
	for _, stream := range res.Data.Result {
		if stream.Stream["service"] != s.Service {
			continue
		}
		for _, v := range stream.Values {
			n, err := strconv.ParseInt(v[0], 10, 64)
			if err != nil {
				return r, badResponse
			}
			at := time.Unix(0, n).UTC()
			if !s.has(at) {
				continue
			}
			var clean []string
			var trace string
			matches := false
			for _, field := range strings.Fields(v[1]) {
				k, value, _ := strings.Cut(field, "=")
				if k == "trace" {
					trace = value
					continue
				}
				if oneOf(k, "provider", "status", "upstream_status", "phase", "elapsed_ms", "version", "level", "pool", "event", "reason") && word.MatchString(value) ||
					oneOf(field, "upstream_timeout", "pool_wait_timeout", "upstream_429") {
					clean = append(clean, field)
				}
				if field == signal || field == "event="+signal || signal == "error" && field == "level=error" || signal == "http_5xx" && k == "status" && len(value) == 3 && value[0] == '5' {
					matches = true
				}
			}
			if !matches || !traceID.MatchString(trace) || (scope == "selected_request" && trace != s.Selected) {
				continue
			}
			r.Items = append(r.Items, phase1.Item{At: at.Format(time.RFC3339Nano), TraceID: trace, Text: strings.Join(clean, " ")})
		}
	}
	sort.Slice(r.Items, func(i, j int) bool {
		a, _ := time.Parse(time.RFC3339Nano, r.Items[i].At)
		b, _ := time.Parse(time.RFC3339Nano, r.Items[j].At)
		return a.After(b)
	})
	if len(r.Items) > limit {
		r.Items = r.Items[:limit]
		r.Truncated = true
	}
	for j := range r.Items {
		r.Items[j].ID = fmt.Sprintf("L%d", j+1)
	}
	return r, nil
}

type span struct {
	TraceID, ProcessID, OperationName, SpanID string
	StartTime, Duration                       int64
	Tags                                      []struct {
		Key   string
		Value any
	}
}

func (c Config) trace(ctx context.Context, s Scope, id, view string) (phase1.ToolResult, error) {
	r := good()
	var res struct {
		Data []struct {
			TraceID   string
			Spans     []span
			Processes map[string]struct{ ServiceName string }
		}
	}
	if err := get(ctx, c.Jaeger, "/api/traces/"+id, nil, &res); err != nil {
		return r, err
	}
	for _, trace := range res.Data {
		if trace.TraceID != id {
			continue
		}
		sort.Slice(trace.Spans, func(i, j int) bool { return trace.Spans[i].StartTime < trace.Spans[j].StartTime })
		var maxDuration int64 = -1
		ordinal := 0
		for _, x := range trace.Spans {
			at := time.UnixMicro(x.StartTime).UTC()
			if x.TraceID != id || trace.Processes[x.ProcessID].ServiceName != s.Service || !s.has(at) || !word.MatchString(x.OperationName) || x.Duration < 0 {
				continue
			}
			ordinal++
			status := "UNSET"
			extra := ""
			for _, tag := range x.Tags {
				value := fmt.Sprint(tag.Value)
				switch tag.Key {
				case "tracepilot.status":
					if word.MatchString(value) {
						status = value
					}
				case "otel.status_code":
					if status == "UNSET" && oneOf(value, "OK", "ERROR") {
						status = value
					}
				case "error":
					if status == "UNSET" && value == "true" {
						status = "ERROR"
					}
				case "first_byte", "pool", "upstream_status", "version":
					if word.MatchString(value) {
						extra += " " + tag.Key + "=" + value
					}
				}
			}
			if view == "failed_spans" && oneOf(status, "OK", "UNSET") {
				continue
			}
			if view == "summary" {
				if x.Duration <= maxDuration {
					continue
				}
				maxDuration = x.Duration
				r.Items = r.Items[:0]
			}
			if len(r.Items) >= 20 {
				r.Truncated = true
				break
			}
			r.Items = append(r.Items, phase1.Item{ID: fmt.Sprintf("T%d", ordinal), At: at.Format(time.RFC3339Nano), TraceID: id,
				Text: fmt.Sprintf("span=%s duration_ms=%g status=%s%s", x.OperationName, float64(x.Duration)/1000, status, extra)})
		}
	}
	return r, nil
}
