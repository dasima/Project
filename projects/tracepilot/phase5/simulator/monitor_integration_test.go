package simulator

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"tracepilot/phase1"
	"tracepilot/phase5/connectors"
)

// 显式打开才向本机既有的 Jaeger/Loki 写入虚构事件。测试本身不启动任何服务。
// Prometheus 拉取不到内存内的 /metrics 时，只跳过样本值断言，查询协议仍需通过。
func TestExistingMonitor(t *testing.T) {
	if os.Getenv("TRACEPILOT_TEST_MONITOR") != "local" {
		t.Skip("需显式设置 TRACEPILOT_TEST_MONITOR=local 才会向已有本机练习服务写入测试数据")
	}
	c := connectors.Local()
	c.GitDir = filepath.Join(t.TempDir(), "monitor-git")
	s, err := New(t.Context(), c, "http://127.0.0.1:18939")
	if err != nil {
		t.Fatal(err)
	}
	for name, status := range c.Health(t.Context()) {
		if status != "ok" {
			t.Fatalf("已运行练习环境 %s 未就绪", name)
		}
	}
	t.Run("Prometheus采集状态", func(t *testing.T) {
		// up 由 Prometheus 在抓取后自行记录，0 表示抓取失败，不等于业务故障率为零。
		query := url.QueryEscape(`up{job=~"tracepilot-(simulator|host)"}`)
		client := http.Client{Timeout: 3 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		resp, err := client.Get(c.Prometheus + "/api/v1/query?query=" + query)
		if err != nil {
			t.Fatal("无法读取 Prometheus 采集状态")
		}
		defer resp.Body.Close()
		var data struct {
			Status string
			Data   struct {
				Result []struct {
					Metric map[string]string
					Value  [2]json.RawMessage
				}
			}
		}
		if resp.StatusCode != 200 || json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&data) != nil || data.Status != "success" || len(data.Data.Result) == 0 {
			t.Fatal("找不到模拟器采集任务的 up 样本")
		}
		for _, row := range data.Data.Result {
			var state string
			if json.Unmarshal(row.Value[1], &state) != nil || (state != "0" && state != "1") {
				t.Fatal("采集任务 up 返回非法值")
			}
			t.Logf("实际采集样本 job=%s up=%s", row.Metric["job"], state)
		}
	})
	for _, scenario := range []string{"timeout", "release"} {
		t.Run(scenario, func(t *testing.T) {
			ctx, stop := context.WithTimeout(t.Context(), 3*time.Second)
			window, err := s.simulate(ctx, "gateway", scenario)
			stop()
			if err != nil && !strings.Contains(err.Error(), "query_metrics") {
				t.Errorf("写入或可见性检查未通过 %v", err)
			}
			if window.TraceID == "" {
				t.Fatal("缺少模拟请求号")
			}
			sc := connectors.Scope{Service: window.Service, Start: window.Start, End: window.End, Selected: window.TraceID}
			read := func(name, args string) []phase1.Item {
				got, err := c.Execute(t.Context(), sc, phase1.ToolCall{Type: "function", Function: phase1.Function{Name: name, Arguments: args}})
				if err != nil || !got.OK {
					t.Fatalf("%s 查询错误 %s %v", name, got.Code, err)
				}
				return got.Items
			}
			logs := read("search_logs", `{"signal":"error","scope":"selected_request","limit":1}`)
			if len(logs) != 1 || logs[0].TraceID != window.TraceID || logs[0].ID != "L1" || !strings.Contains(logs[0].Text, "level=error") {
				t.Error("Loki 未取回同一请求 L1")
			} else {
				t.Logf("Loki 已读回 %s %s", logs[0].ID, logs[0].Text)
			}
			spans := read("get_trace", fmt.Sprintf(`{"trace_id":"%s","view":"critical_path"}`, window.TraceID))
			expected := scenarios[scenario]
			if len(spans) != 2 || spans[0].ID != "T1" || spans[1].ID != "T2" || spans[1].TraceID != window.TraceID ||
				!strings.Contains(spans[1].Text, fmt.Sprintf("span=%s duration_ms=%d status=%s", expected.span, expected.ms, expected.status)) {
				t.Errorf("Jaeger 未取回匹配的下游失败跨度，得到 %d 条", len(spans))
			}
			for _, item := range spans {
				t.Logf("Jaeger %s %s", item.ID, item.Text)
			}
			changes := read("list_changes", `{"kind":"deployment","limit":5}`)
			if (len(changes) == 1) != (scenario == "release") {
				t.Error("Git 变更和当前场景不匹配")
			}
			if len(changes) == 1 {
				t.Logf("Git %s %s", changes[0].ID, changes[0].Text)
			}
			metrics := read("query_metrics", `{"metric":"request_p99_ms","group_by":"service","step_seconds":15}`)
			t.Logf("Prometheus 实际查询成功，当前一秒窗内 %d 条", len(metrics))
			t.Run("Prometheus样本值", func(t *testing.T) {
				if len(metrics) == 0 {
					t.Skip("未采集到当前样本。测试在内存中调用模拟器，未开放 HTTP 抓取端口")
				}
				if !strings.Contains(metrics[0].Text, fmt.Sprintf("value=%g ", expected.values[0])) {
					t.Fatal("当前样本与模拟数据不符")
				}
			})
		})
	}
}
