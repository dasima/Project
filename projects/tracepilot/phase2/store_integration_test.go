package phase2

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"tracepilot/phase3"
	"tracepilot/phase3/knowledge"
)

// 必须显式提供本机练习库。管理连接只创建和清理本次随机生成的测试库。
// 连接字符串含有密码，错误里不打印 URI、pgx 配置或解析失败的原始内容。
func postgresSandbox(t *testing.T) *Store {
	t.Helper()
	dsn := os.Getenv("TRACEPILOT_TEST_DB")
	if dsn == "" {
		t.Skip("未设置 TRACEPILOT_TEST_DB，跳过独立 PostgreSQL 16 集成测试")
	}
	u, err := url.Parse(dsn)
	if err != nil || u.Scheme != "postgres" || u.Host != "127.0.0.1:55483" || u.User.Username() != "tracepilot" ||
		u.Path != "/tracepilot_lab" || u.RawPath != "" || u.RawQuery != "sslmode=disable" || u.Fragment != "" {
		t.Fatal("仅允许指定的回环地址与 tracepilot_lab 练习库")
	}
	cfg, err := pgx.ParseConfig(dsn)
	if err != nil || cfg.Host != "127.0.0.1" || cfg.Port != 55483 || cfg.Database != "tracepilot_lab" || cfg.User != "tracepilot" || len(cfg.Fallbacks) > 0 {
		t.Fatal("练习库连接配置无效")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	admin, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		t.Fatal("无法连接本机 PostgreSQL 16 练习库")
	}
	t.Cleanup(func() { _ = admin.Close(context.Background()) })
	var ok bool
	if err = admin.QueryRow(ctx, `SELECT current_database()='tracepilot_lab' AND current_user='tracepilot'
		AND current_setting('server_version_num')::int / 10000=16`).Scan(&ok); err != nil || !ok {
		t.Fatal("服务版本、角色或数据库不匹配，未运行 DDL")
	}
	var random [12]byte
	if _, err = rand.Read(random[:]); err != nil {
		t.Fatal(err)
	}
	name := "tracepilot_test_" + hex.EncodeToString(random[:])
	if !regexp.MustCompile(`^tracepilot_test_[a-f0-9]{24}$`).MatchString(name) {
		t.Fatal("测试库名无效")
	}
	ident := pgx.Identifier{name}.Sanitize()
	if _, err = admin.Exec(ctx, "CREATE DATABASE "+ident); err != nil {
		t.Fatal("创建临时库失败，请确认练习角色有 CREATEDB 权限")
	}
	var oid uint32
	if err = admin.QueryRow(ctx, "SELECT oid FROM pg_database WHERE datname=$1", name).Scan(&oid); err != nil {
		t.Fatalf("无法记录临时库 %s 的标识", name)
	}
	t.Cleanup(func() {
		// 连接池在此之前关闭。核对 OID 和名称，拒绝碰同名重建库。
		c, stop := context.WithTimeout(context.Background(), 10*time.Second)
		defer stop()
		var same bool
		if err := admin.QueryRow(c, "SELECT EXISTS (SELECT 1 FROM pg_database WHERE datname=$1 AND oid=$2)", name, oid).Scan(&same); err != nil || !same {
			t.Errorf("临时库 %s 标识不匹配，跳过清理", name)
			return
		}
		if _, err := admin.Exec(c, "DROP DATABASE "+ident); err != nil {
			t.Errorf("未能清理临时库 %s", name)
		}
	})
	u.Path = "/" + name
	s, err := Open(ctx, u.String())
	if err != nil {
		t.Fatalf("在独立库初始化失败 %v", err)
	}
	t.Cleanup(s.DB.Close)
	return s
}

const testLease = 10 * time.Second

func expireLease(t *testing.T, s *Store, l Lease) {
	t.Helper()
	tag, err := s.DB.Exec(t.Context(), `UPDATE runs SET lease_until=clock_timestamp()-interval '1 second'
	WHERE workspace_id=$1 AND id=$2 AND lease_owner=$3 AND lease_epoch=$4 AND status='running'`, Workspace, l.ID, l.Owner, l.Epoch)
	if err != nil || tag.RowsAffected() != 1 {
		t.Fatalf("模拟租约过期失败 %v", err)
	}
}

func testClaim(t *testing.T, s *Store, id, owner string) Lease {
	t.Helper()
	l, err := s.Claim(t.Context(), owner, testLease)
	if err != nil || l.ID != id {
		t.Fatalf("领取失败 %+v %v", l, err)
	}
	return l
}

func testRun(t *testing.T, s *Store, id, want string) Run {
	t.Helper()
	r, err := s.Get(t.Context(), id)
	if err != nil || r.Status != want {
		t.Fatalf("预期 %s，实际 %s，详情 %q，读取错误 %v", want, r.Status, r.Error, err)
	}
	return r
}

func testSubmit(t *testing.T, s *Store, session, key, scenario, mode string) string {
	t.Helper()
	id, fresh, err := s.Submit(t.Context(), Input{SessionID: session, Case: scenario, Mode: mode}, key)
	if err != nil || !fresh {
		t.Fatalf("提交 %s 失败 %v", key, err)
	}
	return id
}

func TestPostgres16(t *testing.T) {
	s := postgresSandbox(t)
	ctx := t.Context()
	session, err := s.Session(ctx)
	if err != nil {
		t.Fatal(err)
	}
	// 共享一个隔离库，按顺序跑，每组都把任务推进到终态。故障时避免后续误领旧任务。
	if !t.Run("并发去重与租约接管", func(t *testing.T) { testPGTakeover(t, s, session) }) {
		return
	}
	if !t.Run("知识与会话隔离", func(t *testing.T) { testPGKnowledge(t, s, session) }) {
		return
	}
	if !t.Run("模型复核与调用预算", func(t *testing.T) { testPGReview(t, s, session) }) {
		return
	}
	if !t.Run("只读工具重试", func(t *testing.T) { testPGRetry(t, s, session) }) {
		return
	}
	if !t.Run("自动续租与取消", func(t *testing.T) { testPGCancel(t, s, session) }) {
		return
	}
	t.Run("撤权不可读", func(t *testing.T) { testPGRevoke(t, s, session) })
}

func testPGTakeover(t *testing.T, s *Store, session string) {
	ctx := t.Context()
	in := Input{SessionID: session}
	type submitted struct {
		id    string
		fresh bool
		err   error
	}
	start, results := make(chan struct{}), make(chan submitted, 20)
	for range 20 {
		go func() {
			<-start
			id, created, err := s.Submit(ctx, in, "same")
			results <- submitted{id, created, err}
		}()
	}
	close(start)
	var id string
	created := 0
	for range 20 {
		x := <-results
		if x.err != nil || x.id == "" || (id != "" && x.id != id) {
			t.Fatalf("并发提交没有返回同一任务 %v", x.err)
		}
		id = x.id
		if x.fresh {
			created++
		}
	}
	if created != 1 || testRun(t, s, id, "queued").Seq != 1 {
		t.Fatal("产生了多条任务或初始事件")
	}
	in.Question = "另一组输入"
	if _, _, err := s.Submit(ctx, in, "same"); !errors.Is(err, ErrConflict) {
		t.Fatal("同键异输入未返回冲突", err)
	}
	type claimed struct {
		l   Lease
		err error
	}
	gate, claims := make(chan struct{}), make(chan claimed, 2)
	for _, owner := range []string{"worker-a", "worker-b"} {
		go func() { <-gate; l, err := s.Claim(ctx, owner, testLease); claims <- claimed{l, err} }()
	}
	close(gate)
	a, b := <-claims, <-claims
	if a.err != nil {
		a, b = b, a
	}
	if a.err != nil || !errors.Is(b.err, pgx.ErrNoRows) || a.l.ID != id || a.l.Epoch != 1 {
		t.Fatalf("两个 Worker 未互斥 %v %v", a.err, b.err)
	}
	old := a.l
	w := Worker{Store: s, Owner: old.Owner, TTL: testLease, ExitAfter: 2}
	if err := w.Process(ctx, old); !errors.Is(err, ErrExit) {
		t.Fatal("未在日志提交后停机", err)
	}
	partial := testRun(t, s, id, "running")
	if len(partial.Steps) != 2 || len(partial.Evidence) != 1 || partial.Evidence[0].ID != "L1" {
		t.Fatal("日志未随步骤提交")
	}
	expireLease(t, s, old)
	now := testClaim(t, s, id, b.l.Owner)
	if now.Epoch != 2 || now.Owner == old.Owner {
		t.Fatal("接管未生成新租约")
	}
	if err := s.renew(ctx, old, testLease); !errors.Is(err, ErrLease) {
		t.Fatal("旧租约仍可续租", err)
	}
	if err := s.begin(ctx, old, Step{Number: 3}); !errors.Is(err, ErrLease) {
		t.Fatal("旧 Worker 可以追加步骤", err)
	}
	// 绕开应用层直接尝试写旧版本，验证数据库触发器本身。
	_, err := s.DB.Exec(ctx, `UPDATE steps SET lease_epoch=$1 WHERE workspace_id=$2 AND run_id=$3 AND step_no=1`, old.Epoch, Workspace, id)
	var pg *pgconn.PgError
	if !errors.As(err, &pg) || pg.Code != "TP001" {
		t.Fatal("数据库未拦截旧 epoch", err)
	}
	w.Owner, w.ExitAfter = now.Owner, 0
	if err = w.Process(ctx, now); err != nil {
		t.Fatal(err)
	}
	r := testRun(t, s, id, "succeeded")
	if len(r.Steps) != 5 || r.Steps[0].Epoch != 1 || r.Steps[1].Epoch != 1 || r.Steps[2].Epoch != 2 ||
		len(r.Evidence) != 3 || r.Report == nil || !slices.Equal(r.Report.Refs, []string{"L1", "T2"}) {
		t.Fatal("接管后发生重复执行或证据缺失")
	}
	all, status, err := s.Events(ctx, id, 0)
	if err != nil || status != "succeeded" || len(all) == 0 || int64(len(all)) != r.Seq || all[len(all)-1].Type != status {
		t.Fatal("终态事件缺失", err)
	}
	for j, e := range all {
		if e.Seq != int64(j+1) {
			t.Fatal("事件号有重号或空洞")
		}
	}
	tail, _, err := s.Events(ctx, id, partial.Seq)
	if err != nil || len(tail) == 0 || int64(len(tail)) != r.Seq-partial.Seq || tail[0].Seq != partial.Seq+1 {
		t.Fatal("断点补发错误", err)
	}
	if _, _, err = s.Events(ctx, id, r.Seq+1); !errors.Is(err, ErrConflict) {
		t.Fatal("越界事件号未被拒绝", err)
	}
	if err = s.Decide(ctx, id, "cancel", "", 0); err != nil || testRun(t, s, id, "succeeded").Seq != r.Seq {
		t.Fatal("已提交报告被覆盖", err)
	}
	for _, rating := range []string{"useful", "unhelpful"} {
		if err = s.Feedback(ctx, id, rating, "脱敏样例"); err != nil {
			t.Fatal(err)
		}
	}
}

func testPGKnowledge(t *testing.T, s *Store, session string) {
	ctx := t.Context()
	idx, err := knowledge.New(ctx, knowledge.DefaultDocuments(), nil)
	if err != nil {
		t.Fatal(err)
	}
	// 先在同一会话里完成一次有现场证据的排查，随后只给知识库材料。
	w := Worker{Store: s, Owner: "knowledge", TTL: testLease, Retriever: phase3.Retriever{Index: idx}}
	seed := testSubmit(t, s, session, "memory-seed", "serial", "direct")
	if err = w.Process(ctx, testClaim(t, s, seed, w.Owner)); err != nil {
		t.Fatal(err)
	}
	previous := testRun(t, s, seed, "succeeded")
	if previous.Report == nil || !slices.Equal(previous.Report.Refs, []string{"L1", "T2", "K1"}) {
		t.Fatal("首轮排查未关联现场证据和知识引用")
	}
	id := testSubmit(t, s, session, "memory", "empty", "direct")
	r := testRun(t, s, id, "queued")
	if r.Memory == "" || strings.Contains(r.Memory, "gw81") {
		t.Fatal("未读取到脱离旧证据的摘要")
	}
	if err = w.Process(ctx, testClaim(t, s, id, w.Owner)); err != nil {
		t.Fatal(err)
	}
	r = testRun(t, s, id, "succeeded")
	if r.Report == nil || r.Report.Status != "insufficient" || !slices.Equal(r.Report.Refs, []string{"K1"}) ||
		len(r.Evidence) == 0 || r.Evidence[0].TraceID != "" || r.Evidence[0].ID != "K1" {
		t.Fatal("旧摘要或手册冒充本次现场证据")
	}
	id2, fresh, err := s.Submit(ctx, Input{SessionID: session, Case: "empty", Mode: "direct"}, "memory")
	if err != nil || fresh || id2 != id {
		t.Fatal("摘要更新破坏了幂等重试", err)
	}
}

func testPGReview(t *testing.T, s *Store, session string) {
	ctx := t.Context()
	w := Worker{Store: s, Owner: "review", TTL: testLease}
	id := testSubmit(t, s, session, "lost", "lost", "off")
	if err := w.Process(ctx, testClaim(t, s, id, w.Owner)); err != nil {
		t.Fatal(err)
	}
	r := testRun(t, s, id, "waiting_review")
	if len(r.Steps) != 1 || r.Steps[0].Status != "unknown" || r.Steps[0].Finished == nil {
		t.Fatal("发送未确认时未保留调用")
	}
	if _, err := s.Claim(ctx, "other", testLease); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatal("复核前自动重试", err)
	}
	if err := s.Decide(ctx, id, "resume", "复核", r.Seq-1); !errors.Is(err, ErrConflict) {
		t.Fatal("过期复核被接受", err)
	}
	if err := s.Decide(ctx, id, "resume", "已核对，允许重试", r.Seq); err != nil {
		t.Fatal(err)
	}
	if err := s.Decide(ctx, id, "resume", "重复决定", r.Seq); !errors.Is(err, ErrConflict) {
		t.Fatal("旧决定重复生效", err)
	}
	if err := w.Process(ctx, testClaim(t, s, id, w.Owner)); err != nil {
		t.Fatal(err)
	}
	r = testRun(t, s, id, "succeeded")
	if len(r.Steps) != 6 || r.Steps[0].Status != "unknown" || r.Steps[1].CallID == r.Steps[0].CallID {
		t.Fatal("复核后未保留原始计费记录")
	}

	// 多次模拟模型发出后进程消失。新 Worker 只能暂停，不能直接续发收费请求。
	id = testSubmit(t, s, session, "spent", "serial", "off")
	for i := 0; i < MaxModels; i++ {
		l := testClaim(t, s, id, "dead")
		r = testRun(t, s, id, "running")
		a, err := Next(r)
		if err != nil || a.Kind != "model" {
			t.Fatal("模型调用预算计算错误", err)
		}
		if err = s.begin(ctx, l, a.Step(r)); err != nil {
			t.Fatal(err)
		}
		expireLease(t, s, l)
		if err = w.Process(ctx, testClaim(t, s, id, w.Owner)); err != nil {
			t.Fatal(err)
		}
		r = testRun(t, s, id, "waiting_review")
		if len(r.Steps) != i+1 || r.Steps[i].Status != "unknown" {
			t.Fatal("重复执行未知调用")
		}
		if err = s.Decide(ctx, id, "resume", "已人工核对，批准继续", r.Seq); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Process(ctx, testClaim(t, s, id, w.Owner)); err != nil {
		t.Fatal(err)
	}
	r = testRun(t, s, id, "failed")
	if len(r.Steps) != MaxModels || r.Error != ErrBudget.Error() {
		t.Fatal("复核后调用预算被重置")
	}
}

func testPGRetry(t *testing.T, s *Store, session string) {
	ctx := t.Context()
	id := testSubmit(t, s, session, "read-retry", "serial", "off")
	l := testClaim(t, s, id, "tool-first")
	w := Worker{Store: s, Owner: l.Owner, TTL: testLease, ExitAfter: 1}
	if err := w.Process(ctx, l); !errors.Is(err, ErrExit) {
		t.Fatal("模拟中断失败", err)
	}
	r := testRun(t, s, id, "running")
	a, err := Next(r)
	if err != nil || a.Kind != "tool" {
		t.Fatal("第二步应为只读工具", err)
	}
	if err = s.begin(ctx, l, a.Step(r)); err != nil {
		t.Fatal(err)
	}
	expireLease(t, s, l)
	w.Owner, w.ExitAfter = "tool-second", 0
	if err = w.Process(ctx, testClaim(t, s, id, w.Owner)); err != nil {
		t.Fatal(err)
	}
	r = testRun(t, s, id, "succeeded")
	if len(r.Steps) != 6 || r.Steps[1].Status != "unknown" || r.Steps[2].Status != "succeeded" ||
		r.Steps[2].CallID != r.Steps[1].CallID || r.Steps[1].Number == r.Steps[2].Number {
		t.Fatal("重试没有保留原调用配对和物理尝试")
	}
}

func testPGCancel(t *testing.T, s *Store, session string) {
	ctx, cancel := context.WithTimeout(t.Context(), 6*time.Second)
	defer cancel()
	id := testSubmit(t, s, session, "cancel", "slow", "off")
	ttl := 1500 * time.Millisecond
	l, err := s.Claim(ctx, "active", ttl)
	if err != nil || l.ID != id {
		t.Fatal("未领取演练任务", err)
	}
	var until time.Time
	if err = s.DB.QueryRow(ctx, `SELECT lease_until FROM runs WHERE workspace_id=$1 AND id=$2`, Workspace, id).Scan(&until); err != nil {
		t.Fatal(err)
	}
	w := Worker{Store: s, TTL: ttl, Owner: l.Owner}
	done := make(chan error, 1)
	go func() { done <- w.Process(ctx, l) }()
	for {
		var ready bool
		err = s.DB.QueryRow(ctx, `SELECT lease_until>$3 AND EXISTS(SELECT 1 FROM steps WHERE run_id=$2 AND status='sent')
        FROM runs WHERE workspace_id=$1 AND id=$2`, Workspace, id, until).Scan(&ready)
		if err != nil {
			t.Fatal("未在截止前观察到续租", err)
		}
		if ready {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal("续租未生效")
		case <-time.After(25 * time.Millisecond):
		}
	}
	if err = s.Decide(ctx, id, "cancel", "", 0); err != nil {
		t.Fatal(err)
	}
	r := testRun(t, s, id, "cancelled")
	if len(r.Steps) != 1 || r.Steps[0].Status != "unknown" || r.Report != nil {
		t.Fatal("取消丢失在途记录")
	}
	if err = s.Decide(ctx, id, "cancel", "", 0); err != nil || testRun(t, s, id, "cancelled").Seq != r.Seq {
		t.Fatal("重复取消写入了新状态", err)
	}
	select {
	case e := <-done:
		if !errors.Is(e, context.Canceled) && !errors.Is(e, ErrLease) {
			t.Fatal("旧任务未被停止", e)
		}
	case <-ctx.Done():
		t.Fatal("取消后 Worker 未退出")
	}
	if err = s.renew(ctx, l, ttl); !errors.Is(err, ErrLease) {
		t.Fatal("取消后仍可续租", err)
	}
}

func testPGRevoke(t *testing.T, s *Store, session string) {
	ctx := t.Context()
	id := testSubmit(t, s, session, "revoke", "serial", "off")
	l := testClaim(t, s, id, "before-revoke")
	testSubmit(t, s, session, "queued-revoke", "serial", "off")
	tag, err := s.DB.Exec(ctx, `UPDATE service_grants SET revoked_at=clock_timestamp() WHERE workspace_id=$1 AND service_id=$2 AND member_id=$3`, Workspace, Service, Member)
	if err != nil || tag.RowsAffected() != 1 {
		t.Fatal("撤权演练失败", err)
	}
	if _, err = s.Get(ctx, id); !errors.Is(err, ErrMissing) {
		t.Fatal("撤权仍可读取任务", err)
	}
	if _, _, err = s.Events(ctx, id, 0); !errors.Is(err, ErrMissing) {
		t.Fatal("撤权仍可查看事件", err)
	}
	if err = s.Decide(ctx, id, "cancel", "", 0); !errors.Is(err, ErrMissing) {
		t.Fatal("撤权仍可修改任务", err)
	}
	if err = s.Feedback(ctx, id, "useful", ""); !errors.Is(err, ErrMissing) {
		t.Fatal("撤权仍可评价", err)
	}
	if _, err = s.Session(ctx); !errors.Is(err, ErrMissing) {
		t.Fatal("撤权仍可创建会话", err)
	}
	if _, _, err = s.Submit(ctx, Input{SessionID: session}, "revoke"); !errors.Is(err, ErrMissing) {
		t.Fatal("重放泄露撤权前的任务", err)
	}
	if err = s.renew(ctx, l, testLease); !errors.Is(err, ErrLease) {
		t.Fatal("撤权仍可续租", err)
	}
	if _, err = s.Claim(ctx, "after-revoke", testLease); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatal("撤权仍可领取队列", err)
	}
}
