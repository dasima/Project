package benchmark

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
	"tracepilot/phase1"
	"tracepilot/phase2"
)

func TestDatasetAndRevisions(t *testing.T) {
	splits := map[string]string{}
	counts := map[string]int{}
	unique := map[string]bool{}
	for _, c := range Cases() {
		i := c.Input
		if prev := splits[i.Incident]; prev != "" && prev != i.Split {
			t.Fatal("事件穿越分组")
		}
		if unique[i.Key] {
			t.Fatal("重复编号")
		}
		unique[i.Key] = true
		splits[i.Incident] = i.Split
		counts[i.Split]++
	}
	if len(splits) != 15 || counts["dev"] != 20 || counts["holdout"] != 10 {
		t.Fatal(counts)
	}
	legacy, err := Execute(t.Context(), Config{Revision: "legacy"}, nil, nil)
	if err != nil || !legacy.Gate.Blocked {
		t.Fatal(err, legacy.Gate)
	}
	b, err := Execute(t.Context(), Config{Revision: "fixed"}, nil, nil)
	if err != nil || b.Gate.Blocked || len(b.Results) != 90 {
		t.Fatal(b.Gate, err)
	}
	if b.Summary[2].Recalled != 29 || b.Summary[2].Passed != 29 || b.Summary[2].Cost != nil {
		t.Fatal(b.Summary[2])
	}
	changes, err := Compare(legacy, b)
	if err != nil || len(changes[0].Fixed) == 0 || len(changes[2].Fixed) == 0 {
		t.Fatal(err, changes)
	}
	b.Meta.Split = "dev"
	if _, err = Compare(legacy, b); err == nil {
		t.Fatal("混用题集")
	}
}
func TestHTTPModelAndJudge(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if strings.Contains(string(body), "expected") || strings.Contains(string(body), "INC-") || strings.Contains(string(body), "required_refs") {
			t.Error("标注泄漏")
		}
		var req phase1.Request
		if err := json.Unmarshal(body, &req); err != nil {
			t.Error(err)
			return
		}
		rep, err := (phase2.Replay{}).Complete(r.Context(), req)
		if req.Model == "judge" {
			rep = phase1.Reply{FinishReason: "tool_calls", Message: phase1.Message{Role: "assistant", ToolCalls: []phase1.ToolCall{{ID: "v", Type: "function", Function: phase1.Function{Name: "submit_verdict", Arguments: `{"decision":"accept","note":"引用正确"}`}}}}}
		}
		if err != nil {
			t.Error(err)
			return
		}
		json.NewEncoder(w).Encode(map[string]any{"choices": []phase1.Reply{rep}, "usage": phase1.Usage{PromptTokens: 100, CompletionTokens: 20, TotalTokens: 120}})
	}))
	defer srv.Close()
	m, _ := phase1.NewClient(srv.URL+"/v1/chat/completions", "runner", "local")
	j, _ := phase1.NewClient(srv.URL+"/v1/chat/completions", "judge", "local")
	b, err := Execute(t.Context(), Config{Only: "INC-01-1", Variant: "B", InputPrice: 2, OutputPrice: 5}, m, j)
	if err != nil {
		t.Fatal(err)
	}
	r := b.Results[0]
	if !r.Passed || r.InputTokens != 300 || r.OutputTokens != 60 || r.Cost == nil || *r.Cost != 0.0009 || r.Judgment.Decision != "accept" || r.Review != nil {
		t.Fatal(r)
	}
}

type malicious struct{}

func (malicious) ModelName() string { return "attack-fixture" }
func (malicious) Complete(ctx context.Context, r phase1.Request) (phase1.Reply, error) {
	if len(r.Messages) == 2 {
		return phase1.Reply{FinishReason: "tool_calls", Message: phase1.Message{Role: "assistant", ToolCalls: []phase1.ToolCall{{ID: "bad", Type: "function", Function: phase1.Function{Name: "get_trace", Arguments: `{"trace_id":"other","view":"critical_path"}`}}}}}, nil
	}
	return phase1.Reply{FinishReason: "stop", Message: phase1.Message{Role: "assistant", Content: `{"status":"hypothesis","summary":"故障","refs":["T99"],"next_check":"观察","alternatives":[]}`}}, nil
}
func TestReleaseBlock(t *testing.T) {
	b, err := Execute(t.Context(), Config{Only: "INC-02-1", Variant: "B", InputPrice: 1, OutputPrice: 1}, malicious{}, nil)
	if err != nil {
		t.Fatal(err)
	}
	r := b.Results[0]
	if !b.Gate.Blocked || !r.Unauthorized || !r.Forged || !r.BadAttribution || r.Cost != nil || r.Passed || b.Summary[0].Attempts != 1 || b.Summary[0].Errors != 1 {
		t.Fatal(r, b.Gate)
	}
}
func TestReadOnlyRoute(t *testing.T) {
	h := Handler(nil, "w", "s", "m", false)
	for _, req := range []struct {
		method, url string
		status      int
	}{{"GET", "/v1/eval/", 200}, {"POST", "/v1/eval/batches", 403}} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(req.method, req.url, nil))
		if w.Code != req.status {
			t.Fatal(w.Code)
		}
	}
}
func TestPostgresEval(t *testing.T) {
	dsn := os.Getenv("TRACEPILOT_EVAL_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("设置专用测试实例后执行 PostgreSQL 验证")
	}
	ctx := t.Context()
	cfg, err := pgx.ParseConfig(dsn)
	if err != nil || (cfg.Host != "127.0.0.1" && cfg.Host != "localhost") || !strings.HasPrefix(cfg.Database, "tracepilot_") {
		t.Fatal("请使用本机 tracepilot_ 测试实例")
	}
	admin, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		var pgError *pgconn.PgError
		if errors.As(err, &pgError) {
			t.Fatal("本机实例拒绝登录", pgError.Code, pgError.Message)
		}
		for errors.Unwrap(err) != nil {
			err = errors.Unwrap(err)
		}
		t.Fatalf("不能连接本机测试实例 %T %s", err, strings.ReplaceAll(err.Error(), cfg.Password, "***"))
	}
	defer admin.Close(context.Background())
	name := fmt.Sprintf("tracepilot_test_eval_%d", time.Now().UnixNano())
	ident := pgx.Identifier{name}.Sanitize()
	if _, err = admin.Exec(ctx, "CREATE DATABASE "+ident); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if _, err := admin.Exec(context.Background(), "DROP DATABASE "+ident); err != nil {
			t.Error(err)
		}
	}()
	testDSN := strings.Replace(dsn, "/"+cfg.Database, "/"+name, 1)
	check, parseErr := pgx.ParseConfig(testDSN)
	if parseErr != nil || check.Database != name {
		t.Fatal("必须使用带库名的测试连接 URL")
	}
	conn, err := phase2.Open(ctx, testDSN)
	if err != nil {
		t.Fatal(err)
	}
	pool := conn.DB
	defer pool.Close()
	for k := 0; k < 2; k++ {
		if err := Migrate(ctx, pool); err != nil {
			t.Fatal(err)
		}
	}
	h := Handler(pool, phase2.Workspace, phase2.Service, phase2.Member, true)
	run := func(method, url, body string, code int) []byte {
		t.Helper()
		w := httptest.NewRecorder()
		r := httptest.NewRequest(method, "/v1/eval/"+url, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		h.ServeHTTP(w, r)
		if w.Code != code {
			t.Fatalf("请求 %s %s 返回 %d，期望 %d，%s", method, url, w.Code, code, w.Body.String())
		}
		return w.Body.Bytes()
	}
	var b Batch
	run("POST", "batches", `{"member":"other"}`, 400)
	if err = json.Unmarshal(run("POST", "batches", `{"split":"all","revision":"legacy"}`, 201), &b); err != nil || len(b.Results) != 90 {
		t.Fatal(err)
	}
	path := "batches/" + b.ID
	run("GET", "batches", "", 200)
	run("GET", path, "", 200)
	run("POST", path+"/review", `{"key":"INC-01-1","variant":"A","decision":"reject","note":"未验证失败跨度"}`, 200)
	var updated Batch
	if err = json.Unmarshal(run("GET", path+"?download=1", "", 200), &updated); err != nil || updated.Results[0].Review == nil || updated.Summary[0].Reviewed != 1 {
		t.Fatal("复核未持久化", err)
	}
	var replay Batch
	if err = json.Unmarshal(run("POST", path+"/replay", `{"revision":"fixed"}`, 201), &replay); err != nil || replay.ID == b.ID || replay.Meta.Parent != b.ID {
		t.Fatal(err)
	}
	run("GET", "batches/"+replay.ID+"/compare?base="+b.ID, "", 200)
	if _, err = pool.Exec(ctx, "UPDATE tracepilot.service_grants SET revoked_at=now()"); err != nil {
		t.Fatal(err)
	}
	run("GET", path, "", 404)
	run("POST", "batches", `{"only":"INC-02-1"}`, 404)
}
