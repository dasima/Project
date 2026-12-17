package team

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"tracepilot/phase2"
	"tracepilot/phase6/auth"
)

const localTeamHost = "127.0.0.1:8936"

type teamJSON = map[string]any

// 只对本机专用练习端点开放。管理连接只做建库和清理，应用从不在原库做迁移。
// 不使用真实模型、监控模拟器或监听套接字，所有 HTTP 请求都交给内存 Recorder。
func isolatedTeam(t *testing.T) (*App, map[string]string) {
	t.Helper()
	dsn := os.Getenv("TRACEPILOT_TEAM_TEST_DB")
	if dsn == "" {
		t.Skip("未配置 TRACEPILOT_TEAM_TEST_DB，跳过独立团队库测试")
	}
	uri, err := url.Parse(dsn)
	if err != nil || uri.Scheme != "postgres" || uri.Host != "127.0.0.1:55484" || uri.Path != "/tracepilot_team" ||
		uri.RawPath != "" || uri.RawQuery != "sslmode=disable" || uri.Fragment != "" || uri.User.Username() != "tracepilot" {
		t.Fatal("测试地址必须是固定的本机团队练习库")
	}
	cfg, err := pgx.ParseConfig(dsn)
	if err != nil || cfg.Host != "127.0.0.1" || cfg.Port != 55484 || cfg.Database != "tracepilot_team" || cfg.User != "tracepilot" || len(cfg.Fallbacks) != 0 {
		t.Fatal("测试数据库配置无效")
	}
	for _, k := range []string{"TP_ENABLE_EMBED", "TP_ENABLE_LIVE", "TP_OTLP_ENDPOINT", "TRACEPILOT_KEY", "TRACEPILOT_MODEL", "TRACEPILOT_ENDPOINT", "TRACEPILOT_EMBED_ENDPOINT", "TRACEPILOT_EMBED_MODEL", "TRACEPILOT_EMBED_KEY"} {
		t.Setenv(k, "")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	admin, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		t.Fatal("请检查本机团队练习库是否已就绪")
	}
	t.Cleanup(func() { _ = admin.Close(context.Background()) })
	var ok bool
	if err = admin.QueryRow(ctx, `SELECT current_database()='tracepilot_team' AND current_user='tracepilot'`).Scan(&ok); err != nil || !ok {
		t.Fatal("数据库或角色不符")
	}
	var token [12]byte
	if _, err = rand.Read(token[:]); err != nil {
		t.Fatal(err)
	}
	name := "tracepilot_test_" + hex.EncodeToString(token[:])
	quoted := pgx.Identifier{name}.Sanitize()
	if _, err = admin.Exec(ctx, "CREATE DATABASE "+quoted); err != nil {
		t.Fatal("随机测试库创建失败")
	}
	var oid uint32
	if err = admin.QueryRow(ctx, `SELECT oid FROM pg_database WHERE datname=$1`, name).Scan(&oid); err != nil {
		t.Fatalf("无法核对新库 %s", name)
	}
	t.Cleanup(func() {
		cleanup, stop := context.WithTimeout(context.Background(), 10*time.Second)
		defer stop()
		var same bool
		if err := admin.QueryRow(cleanup, `SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname=$1 AND oid=$2)`, name, oid).Scan(&same); err != nil || !same {
			t.Errorf("测试库名或 OID 不符，保留 %s", name)
			return
		}
		if _, err := admin.Exec(cleanup, "DROP DATABASE "+quoted); err != nil {
			t.Errorf("独立测试库 %s 清理失败", name)
		}
	})
	uri.Path = "/" + name
	passwords := map[string]string{"admin": rand.Text(), "developer": rand.Text(), "reviewer": rand.Text()}
	a, err := Open(ctx, uri.String(), passwords, true)
	if err != nil {
		t.Fatalf("初始化团队测试库失败 %v", err)
	}
	t.Cleanup(a.DB.Close)
	return a, passwords
}

type teamBrowser struct {
	h      http.Handler
	cookie *http.Cookie
}

func (b teamBrowser) request(ctx context.Context, method, path, key string, body any) *httptest.ResponseRecorder {
	var data []byte
	if body != nil {
		data, _ = json.Marshal(body)
	}
	if !strings.Contains(path, "?") && !slices.Contains([]string{"/v1/login", "/v1/logout", "/v1/demo", "/v1/me", "/metrics", "/"}, path) {
		path += "?service=gateway"
	}
	req := httptest.NewRequestWithContext(ctx, method, "http://"+localTeamHost+path, bytes.NewReader(data))
	req.RemoteAddr = "127.0.0.1:52341"
	req.Header.Set("Origin", "http://"+localTeamHost)
	req.Header.Set("Content-Type", "application/json")
	if b.cookie != nil {
		req.AddCookie(b.cookie)
	}
	if key != "" {
		req.Header.Set("Idempotency-Key", key)
	}
	w := httptest.NewRecorder()
	b.h.ServeHTTP(w, req)
	return w
}

func (b teamBrowser) call(t *testing.T, method, path, key string, body any, want ...int) *httptest.ResponseRecorder {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	w := b.request(ctx, method, path, key, body)
	ok := w.Code >= 200 && w.Code < 300
	if len(want) > 0 {
		ok = slices.Contains(want, w.Code)
	}
	if !ok {
		msg := w.Body.String()
		if len(msg) > 240 {
			msg = msg[:240]
		}
		if path == "/v1/login" || path == "/v1/demo" {
			msg = "登录未按预期处理"
		}
		t.Fatalf("%s %s 返回 %d，预期 %v，%s", method, path, w.Code, want, msg)
	}
	return w
}

func (b teamBrowser) login(t *testing.T, name, password string) teamBrowser {
	t.Helper()
	path, body := "/v1/demo", teamJSON{"name": name}
	if password != "" {
		path = "/v1/login"
		body["password"] = password
	}
	r := b.call(t, "POST", path, "", body)
	for _, c := range r.Result().Cookies() {
		if c.Name == "tp_team" && c.HttpOnly && c.SameSite == http.SameSiteStrictMode && c.Value != "" {
			b.cookie = c
			var who struct {
				User auth.User `json:"user"`
			}
			if json.Unmarshal(b.call(t, "GET", "/v1/me", "", nil).Body.Bytes(), &who) != nil || who.User.Name != name || who.User.Role != name {
				t.Fatal("登录身份与演示角色不符")
			}
			return b
		}
	}
	t.Fatal("登录没有返回安全会话 Cookie")
	return b
}

func snapshotInput(name string) teamJSON {
	questions := map[string]string{
		"timeout": "网关 504，请定位首字节超时。", "pool": "请求超时，请检查数据库连接池。", "rate": "上游 429 是否涉及限流？",
		"release": "发布后错误率上升，请核对变更和指标。", "empty": "现场数据不足，能否定位故障？",
	}
	return teamJSON{"case": name, "source": "snapshot", "mode": "direct", "live": false, "question": questions[name]}
}

func (b teamBrowser) submit(t *testing.T, idempotency, scenario string) string {
	t.Helper()
	var res struct {
		ID string `json:"run_id"`
	}
	r := b.call(t, "POST", "/v1/runs", idempotency, snapshotInput(scenario))
	if json.Unmarshal(r.Body.Bytes(), &res) != nil || res.ID == "" {
		t.Fatal("提交成功但未返回任务号")
	}
	return res.ID
}

func (b teamBrowser) process(t *testing.T, app *App, id string) phase2.Run {
	t.Helper()
	worker := app.Worker("test-worker-" + rand.Text())
	worker.Delay = 0
	worker.TTL = 10 * time.Second
	ctx, cancel := context.WithTimeout(t.Context(), 25*time.Second)
	defer cancel()
	lease, err := worker.Store.Claim(ctx, worker.Owner, worker.TTL)
	if err != nil || lease.ID != id {
		t.Fatalf("领取任务失败 %v %+v", err, lease)
	}
	if err = worker.Process(ctx, lease); err != nil {
		t.Fatal("任务执行失败", err)
	}
	var r phase2.Run
	w := b.call(t, "GET", "/v1/runs/"+id, "", nil)
	if json.Unmarshal(w.Body.Bytes(), &r) != nil || r.ID != id || r.Status != "succeeded" || r.Report == nil || len(r.Steps) == 0 {
		t.Fatalf("未生成完整报告 id=%s status=%s error=%s steps=%d", r.ID, r.Status, r.Error, len(r.Steps))
	}
	observed := map[string]bool{}
	for _, e := range r.Evidence {
		if observed[e.ID] {
			t.Fatal("重复证据别名", e.ID)
		}
		observed[e.ID] = true
	}
	for _, ref := range r.Report.Refs {
		if !observed[ref] {
			t.Fatal("引用了未持久化的证据", ref)
		}
	}
	return r
}

func TestTeamEndToEnd(t *testing.T) {
	app, passwords := isolatedTeam(t)
	guest := teamBrowser{h: app.Handler(localTeamHost)}
	guest.call(t, "GET", "/v1/me", "", nil, 401)
	guest.call(t, "POST", "/v1/login", "", teamJSON{"name": "admin", "password": "invalid-password"}, 401)
	admin := guest.login(t, "admin", passwords["admin"])
	dev := guest.login(t, "developer", passwords["developer"])
	reviewer := guest.login(t, "reviewer", "")
	reviewer.call(t, "GET", "/v1/docs", "", nil)
	reviewer.call(t, "POST", "/v1/runs", "read-only", snapshotInput("timeout"), 403)
	reviewer.call(t, "POST", "/v1/docs/rebuild", "", teamJSON{}, 403)
	dev.call(t, "GET", "/v1/access", "", nil, 403)
	dev.call(t, "GET", "/v1/docs?service=billing", "", nil, 403, 404)
	dev.call(t, "POST", "/v1/feedback", "", teamJSON{"review": "accepted", "run_id": phase2.Service}, 403)
	admin.call(t, "GET", "/v1/access", "", nil)
	billing := admin.call(t, "GET", "/v1/docs?service=billing", "", nil).Body.String()
	if strings.Contains(billing, "gw-first-byte") || !strings.Contains(billing, "billing-guide") {
		t.Fatal("计费服务手册范围错误")
	}
	for _, scenario := range []string{"timeout", "pool", "rate", "release", "empty"} {
		t.Run(scenario, func(t *testing.T) {
			id := admin.submit(t, "snapshot-"+scenario, scenario)
			run := admin.process(t, app, id)
			if run.Case != scenario || run.Mode != "direct" {
				t.Fatal("场景未正确冻结")
			}
			if (scenario == "empty" && run.Report.Status != "insufficient") || (scenario != "empty" && run.Report.Status != "hypothesis") {
				t.Fatalf("报告判断错误 %+v", run.Report)
			}
			if scenario == "timeout" {
				dev.call(t, "GET", "/v1/runs/"+id, "", nil, 403, 404)
				dev.call(t, "GET", "/v1/runs/"+id+"/events", "", nil, 403, 404)
				stream := admin.call(t, "GET", "/v1/runs/"+id+"/events", "", nil)
				if stream.Header().Get("Content-Type") != "text/event-stream" || !strings.Contains(stream.Body.String(), "succeeded") || strings.Contains(stream.Body.String(), run.Question) {
					t.Fatal("事件流缺失或暴露正文")
				}
				admin.call(t, "GET", "/v1/runs/"+id+"?service=billing", "", nil, 403, 404)
				dev.call(t, "PUT", "/v1/runs/"+id+"/feedback", "", teamJSON{"rating": "useful", "note": "越权评价"}, 403, 404)
			}
			t.Logf("%s · %d 步 · %s · %v", scenario, len(run.Steps), run.Report.Status, run.Report.Refs)
		})
	}
	var history []struct {
		ID string `json:"run_id"`
	}
	if json.Unmarshal(admin.call(t, "GET", "/v1/runs", "", nil).Body.Bytes(), &history) != nil || len(history) != 5 {
		t.Fatalf("管理员任务数应为 5，当前 %d", len(history))
	}
	if json.Unmarshal(dev.call(t, "GET", "/v1/runs", "", nil).Body.Bytes(), &history) != nil || len(history) != 0 {
		t.Fatal("开发者读到了管理员的任务")
	}
	admin.call(t, "POST", "/v1/access", "", teamJSON{"member_id": auth.Developer, "max_active": 1, "daily": 2})
	first := dev.submit(t, "dev-once", "timeout")
	if first != dev.submit(t, "dev-once", "timeout") {
		t.Fatal("同键同参产生了两个任务")
	}
	dev.call(t, "POST", "/v1/runs", "dev-once", snapshotInput("pool"), 409)
	dev.call(t, "POST", "/v1/runs", "blocked-active", snapshotInput("pool"), 429)
	dev.process(t, app, first)
	dev.call(t, "PUT", "/v1/runs/"+first+"/feedback", "", teamJSON{"rating": "useful", "note": "证据编号便于复核"})
	admin.call(t, "POST", "/v1/feedback", "", teamJSON{"run_id": first, "review": "accepted"})
	var feedback []struct {
		ID     string `json:"run_id"`
		Rating string `json:"rating"`
		Review string `json:"review"`
	}
	if json.Unmarshal(admin.call(t, "GET", "/v1/feedback", "", nil).Body.Bytes(), &feedback) != nil || len(feedback) != 1 || feedback[0].ID != first || feedback[0].Rating != "useful" || feedback[0].Review != "accepted" {
		t.Fatal("评价或审核结果未保存", feedback)
	}
	dev.call(t, "PUT", "/v1/runs/"+first+"/feedback", "", teamJSON{"rating": "misleading", "note": "更正，现场只证明现象。"})
	var clearedReview bool
	if err := app.DB.QueryRow(t.Context(), "select review is null and reviewed_by is null and reviewed_at is null from feedback where run_id=$1", first).Scan(&clearedReview); err != nil || !clearedReview {
		t.Fatal("修改后的反馈仍沿用原审核记录")
	}
	second := dev.submit(t, "dev-second", "pool")
	change := func(allow bool) {
		admin.call(t, "POST", "/v1/access", "", teamJSON{"member_id": auth.Developer, "service_id": phase2.Service, "allow": allow})
	}
	change(false)
	dev.call(t, "GET", "/v1/runs/"+first, "", nil, 403, 404)
	dev.call(t, "GET", "/v1/docs", "", nil, 403, 404)
	dev.call(t, "POST", "/v1/runs", "revoked", snapshotInput("empty"), 403, 404)
	change(true)
	var cancelled phase2.Run
	if json.Unmarshal(dev.call(t, "GET", "/v1/runs/"+second, "", nil).Body.Bytes(), &cancelled) != nil || cancelled.Status != "cancelled" {
		t.Fatal("撤销授权后未终止待处理任务")
	}
	dev.call(t, "POST", "/v1/runs", "blocked-daily", snapshotInput("rate"), 429)
	if first != dev.submit(t, "dev-once", "timeout") {
		t.Fatal("额度耗尽后幂等重试未取回原任务")
	}
	var n int
	if err := app.DB.QueryRow(t.Context(), `SELECT count(*) FROM tracepilot.runs WHERE owner_id=$1`, auth.Developer).Scan(&n); err != nil || n != 2 {
		t.Fatal("配额与幂等校验未原子提交", n, err)
	}
	dev.call(t, "POST", "/v1/logout", "", teamJSON{})
	// 人为继续发送旧 Cookie，确认服务端登录记录已删除。
	dev.call(t, "GET", "/v1/me", "", nil, 401)
	metrics := guest.call(t, "GET", "/metrics", "", nil).Body.String()
	for _, line := range []string{"tracepilot_db_up 1\n", "tracepilot_runs{status=\"succeeded\"} 6\n", "tracepilot_runs{status=\"cancelled\"} 1\n", "tracepilot_run_p95_seconds "} {
		if !strings.Contains(metrics, line) {
			t.Fatalf("实时聚合缺少 %q", line)
		}
	}
	if strings.Contains(metrics, first) || strings.Contains(metrics, auth.Developer) {
		t.Fatal("指标暴露任务号或成员标识")
	}
}

// 二十个请求同时到达，数量超过默认连接池的 16 个连接。
// 只要所有锁等待者都占住数据库连接，持锁者就无法取得事务连接。
func TestTeamConcurrentIdempotency(t *testing.T) {
	app, passwords := isolatedTeam(t)
	user := (teamBrowser{h: app.Handler(localTeamHost)}).login(t, "developer", passwords["developer"])
	const count = 20
	ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
	defer cancel()
	start := make(chan struct{})
	ready := make(chan struct{}, count)
	answers := make(chan *httptest.ResponseRecorder, count)
	for range count {
		go func() {
			ready <- struct{}{}
			<-start
			answers <- user.request(ctx, "POST", "/v1/runs", "parallel-same-key", snapshotInput("timeout"))
		}()
	}
	for range count {
		<-ready
	}
	close(start)
	fresh, replays := 0, 0
	var id string
	for n := 0; n < count; n++ {
		select {
		case <-ctx.Done():
			t.Fatalf("12 秒未能收齐全部结果，已返回 %d/%d，检查连接池是否耗尽", n, count)
		case result := <-answers:
			switch result.Code {
			case 202:
				fresh++
			case 200:
				replays++
			default:
				t.Errorf("并发请求意外状态 %d", result.Code)
				continue
			}
			var v struct {
				ID string `json:"run_id"`
			}
			if json.Unmarshal(result.Body.Bytes(), &v) != nil || v.ID == "" {
				t.Error("缺少任务编号")
				continue
			}
			if id != "" && id != v.ID {
				t.Error("同一幂等键返回不同任务编号")
			}
			id = v.ID
		}
	}
	if fresh != 1 || replays != count-1 {
		t.Fatalf("首次 %d，重放 %d", fresh, replays)
	}
	var runs, events int
	if err := app.DB.QueryRow(ctx, `SELECT (SELECT count(*) FROM tracepilot.runs),
        (SELECT count(*) FROM tracepilot.events WHERE event_type='queued' AND run_id=$1)`, id).Scan(&runs, &events); err != nil || runs != 1 || events != 1 {
		t.Fatal("任务或排队事件重复", runs, events, err)
	}
	t.Logf("%d 个并发请求，%d 次新建，%d 次重放，%d 条排队事件", count, fresh, replays, events)
}
