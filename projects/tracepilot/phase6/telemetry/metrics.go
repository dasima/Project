// Package telemetry 暴露团队练习库的聚合指标并可选导出 OTLP/HTTP JSON。
package telemetry

import (
	"context"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

type snapshot struct {
	runs                   map[string]int64
	steps                  map[[2]string]int64
	p95                    float64
	input, output, unknown int64
}

var runStates = []string{"queued", "running", "waiting_review", "succeeded", "failed", "cancelled"}
var stepStates = []string{"prepared", "sent", "succeeded", "failed", "unknown"}
var kinds = []string{"model", "tool", "retrieval"}

// Metrics 只暴露固定标签的聚合值。这里不读取任务问题、用户名、模型参数或证据。
// 周期清理会减少留存记录数，因此这些统计都是 gauge。
func Metrics(db *pgxpool.Pool) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", "GET")
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		ctx, cancel := context.WithTimeout(r.Context(), 650*time.Millisecond)
		defer cancel()
		s := snapshot{runs: map[string]int64{}, steps: map[[2]string]int64{}}
		healthy := db != nil && s.load(ctx, db) == nil
		// 抓取可达性与数据库可用性分开。故障时不把未知状态误写成全零。
		_, _ = w.Write([]byte(s.render(healthy)))
	})
}

func (s *snapshot) load(ctx context.Context, db *pgxpool.Pool) error {
	rows, err := db.Query(ctx, `
        SELECT status, count(*),coalesce(percentile_cont(0.95) WITHIN GROUP (ORDER BY
            extract(epoch FROM finished_at-created_at)::double precision) FILTER(WHERE status='succeeded'),0)
        FROM tracepilot.runs GROUP BY status`)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var status string
		var count int64
		var p95 float64
		if err = rows.Scan(&status, &count, &p95); err != nil {
			return err
		}
		s.runs[status] = count
		if status == "succeeded" {
			s.p95 = p95
		}
	}
	if err = rows.Err(); err != nil {
		return err
	}
	rows, err = db.Query(ctx, `SELECT kind,status,count(*),
          coalesce(sum(input_tokens),0),coalesce(sum(output_tokens),0),
          count(*) FILTER(WHERE status IN ('succeeded','failed','unknown')
               AND (input_tokens IS NULL OR output_tokens IS NULL))
        FROM tracepilot.steps GROUP BY kind,status`)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var kind, status string
		var n, in, out, unknown int64
		if err = rows.Scan(&kind, &status, &n, &in, &out, &unknown); err != nil {
			return err
		}
		s.steps[[2]string{kind, status}] = n
		if kind == "model" {
			s.input += in
			s.output += out
			s.unknown += unknown
		}
	}
	return rows.Err()
}

func (s snapshot) render(healthy bool) string {
	var b strings.Builder
	gauge := func(name, help string) {
		fmt.Fprintf(&b, "# HELP tracepilot_%s %s\n# TYPE tracepilot_%s gauge\n", name, help, name)
	}
	gauge("db_up", "1 if all team database aggregates were read successfully.")
	v := 0
	if healthy {
		v = 1
	}
	fmt.Fprintf(&b, "tracepilot_db_up %d\n", v)
	b.WriteString("# HELP tracepilot_span_exports_total Local OTLP export attempts by outcome.\n# TYPE tracepilot_span_exports_total counter\n")
	for i, label := range []string{"success", "failed", "dropped"} {
		fmt.Fprintf(&b, "tracepilot_span_exports_total{outcome=%q} %d\n", label, exports[i].Load())
	}
	if !healthy {
		return b.String()
	}
	gauge("runs", "Retained investigation runs by current status.")
	for _, status := range runStates {
		fmt.Fprintf(&b, "tracepilot_runs{status=%q} %d\n", status, s.runs[status])
	}
	gauge("steps", "Retained physical calls by type and status.")
	for _, kind := range kinds {
		for _, status := range stepStates {
			fmt.Fprintf(&b, "tracepilot_steps{kind=%q,status=%q} %d\n", kind, status, s.steps[[2]string{kind, status}])
		}
	}
	gauge("model_tokens", "Known model tokens in retained steps.")
	fmt.Fprintf(&b, "tracepilot_model_tokens{direction=\"input\"} %d\ntracepilot_model_tokens{direction=\"output\"} %d\n", s.input, s.output)
	gauge("unknown_usage", "Finished model steps with incomplete token usage.")
	fmt.Fprintf(&b, "tracepilot_unknown_usage %d\n", s.unknown)
	gauge("run_p95_seconds", "P95 wall time including queue time across retained succeeded runs, absent if empty.")
	if s.runs["succeeded"] > 0 {
		fmt.Fprintf(&b, "tracepilot_run_p95_seconds %s\n", strconv.FormatFloat(s.p95, 'g', -1, 64))
	}
	return b.String()
}
