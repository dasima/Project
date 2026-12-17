package vectorstore

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"math"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"tracepilot/design"
	"tracepilot/phase3/knowledge"
)

// 只访问显式启用的本机练习库，所有 DDL 与模拟数据写入独立随机库。
func scratch(t *testing.T) (*pgxpool.Pool, Scope) {
	t.Helper()
	dsn := os.Getenv("TRACEPILOT_VECTOR_TEST_DB")
	if dsn == "" {
		t.Skip("使用 TRACEPILOT_VECTOR_TEST_DB 启用本机独立向量测试库")
	}
	cfg, err := pgx.ParseConfig(dsn)
	if err != nil || cfg.Host != "127.0.0.1" || cfg.User != "tracepilot" || len(cfg.Fallbacks) != 0 ||
		!((cfg.Port == 55484 && cfg.Database == "tracepilot_team") || (cfg.Port == 55483 && cfg.Database == "tracepilot_lab")) {
		t.Fatal("只允许本机 TracePilot 练习库")
	}
	ctx := t.Context()
	admin, err := pgx.ConnectConfig(ctx, cfg)
	if err != nil {
		t.Fatal("无法连接练习库")
	}
	t.Cleanup(func() { _ = admin.Close(context.Background()) })
	var nonce [12]byte
	if _, err = rand.Read(nonce[:]); err != nil {
		t.Fatal(err)
	}
	name := "tracepilot_test_" + hex.EncodeToString(nonce[:])
	quoted := pgx.Identifier{name}.Sanitize()
	if _, err = admin.Exec(ctx, "CREATE DATABASE "+quoted); err != nil {
		t.Fatal("无法创建独立测试库")
	}
	var oid uint32
	if err = admin.QueryRow(ctx, "SELECT oid FROM pg_database WHERE datname=$1", name).Scan(&oid); err != nil {
		t.Fatalf("无法确认新库 %s", name)
	}
	t.Cleanup(func() {
		c, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		var ok bool
		if err := admin.QueryRow(c, `SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname=$1 AND oid=$2)`, name, oid).Scan(&ok); err != nil || !ok {
			t.Errorf("未确认独立库 %s 身份，跳过清理", name)
			return
		}
		if _, err := admin.Exec(c, "DROP DATABASE "+quoted); err != nil {
			t.Errorf("清理测试库 %s 失败", name)
		}
	})
	poolCfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		t.Fatal("连接池配置有误")
	}
	poolCfg.ConnConfig.Database = name
	poolCfg.ConnConfig.RuntimeParams["search_path"] = "tracepilot,pg_catalog,public"
	db, err := pgxpool.NewWithConfig(ctx, poolCfg)
	if err != nil {
		t.Fatal("临时库连接失败")
	}
	t.Cleanup(db.Close)
	if _, err = db.Exec(ctx, design.CoreSQL); err != nil {
		t.Fatal(err)
	}
	sc := Scope{"00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002", "00000000-0000-4000-8000-000000000003"}
	_, err = db.Exec(ctx, `WITH w AS (INSERT INTO workspaces(id,name) VALUES($1,'ws') RETURNING id),
        m AS (INSERT INTO members SELECT id,$3,'reader' FROM w RETURNING id),
        s AS (INSERT INTO services SELECT id,$2,'gateway','test','fixture' FROM w RETURNING id)
        INSERT INTO service_grants(workspace_id,service_id,member_id) SELECT w.id,s.id,m.id FROM w,m,s`,
		sc.Workspace, sc.Service, sc.Member)
	if err != nil {
		t.Fatal(err)
	}
	return db, sc
}

func TestMCPPhase5Child(t *testing.T) {
	if len(os.Args) < 3 || os.Args[len(os.Args)-2] != "--" || os.Args[len(os.Args)-1] != "knowledge-v5" {
		return
	}
	if os.Getenv("TRACEPILOT_VECTOR_TEST_DB") != "" || os.Getenv("TRACEPILOT_DATABASE_URL") != "" || os.Getenv("TRACEPILOT_EMBED_KEY") != "" {
		os.Exit(3)
	}
	if ServeMCP(t.Context()) != nil {
		os.Exit(2)
	}
	os.Exit(0)
}

func TestVectorLifecycle(t *testing.T) {
	db, sc := scratch(t)
	ctx := t.Context()
	s, err := New(ctx, db, nil)
	if err != nil {
		t.Fatal(err)
	}
	var available, installed bool
	err = db.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM pg_available_extensions WHERE name='vector'),
        EXISTS(SELECT 1 FROM pg_extension WHERE extname='vector' AND extnamespace='public'::regnamespace)`).Scan(&available, &installed)
	if err != nil || s.native != installed || (available && !installed) {
		t.Fatalf("扩展未就绪 available=%t public=%t native=%t %v", available, installed, s.native, err)
	}
	t.Logf("后端 %s，扩展位于 public=%t", s.Backend(), installed)
	if err = s.Seed(ctx, sc); err != nil {
		t.Fatal(err)
	}
	if err = s.Seed(ctx, sc); err != nil {
		t.Fatal(err)
	}
	if s, err = New(ctx, db, nil); err != nil {
		t.Fatal(err)
	}
	q := knowledge.Query{Topic: "latency", DocumentType: "runbook", Text: "网关 504 首字节超时 upstream_timeout", TopK: 2}
	hits, err := s.Search(ctx, sc, q)
	if err != nil || len(hits) != 2 || hits[0].Source != "gw-first-byte" || hits[0].Version != 2 || hits[0].Ordinal != 0 || hits[0].VectorScore <= 0 {
		t.Fatal(hits, err)
	}
	arrays := *s
	arrays.native = false
	alternate, err := arrays.Search(ctx, sc, q)
	if err != nil || len(alternate) != 2 || alternate[0].Ordinal != 0 || math.Abs(alternate[0].VectorScore-hits[0].VectorScore) > 1e-5 {
		t.Fatal("数据库与精确扫描不符", err, alternate)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	viaMCP, err := s.SearchMCP(ctx, sc, q, exe, []string{"-test.run=^TestMCPPhase5Child$", "--", "knowledge-v5"})
	if err != nil || !reflect.DeepEqual(viaMCP, hits) {
		t.Fatal("MCP 没有返回同源结果", err)
	}
	if err = s.Rebuild(ctx, sc); err != nil {
		t.Fatal(err)
	}
	if err = s.CheckHits(ctx, sc, hits); err != nil {
		t.Fatal("重建后原引用丢失", err)
	}
	d := knowledge.Document{Source: "gw-first-byte", Version: 3, Title: "网关 504 排障", Topic: "latency", DocumentType: "runbook", Status: "published", Body: "# 首字节超时\n新版 504 核查流程"}
	if err = s.Import(ctx, sc, d); err != nil {
		t.Fatal(err)
	}
	if err = s.Import(ctx, sc, d); !errors.Is(err, ErrVersion) {
		t.Fatal("重复版本被接受", err)
	}
	if err = s.CheckHits(ctx, sc, hits); !errors.Is(err, ErrVersion) {
		t.Fatal("旧版仍可引用", err)
	}
	latest, err := s.Search(ctx, sc, q)
	if err != nil || len(latest) != 1 || latest[0].Version != 3 {
		t.Fatal("未查到新版", err)
	}
	if err = s.Expire(ctx, sc, d.Source); err != nil {
		t.Fatal(err)
	}
	if err = s.CheckHits(ctx, sc, latest); !errors.Is(err, ErrVersion) {
		t.Fatal("手动失效后仍可引用")
	}
	if err = s.Seed(ctx, sc); err != nil {
		t.Fatal(err)
	}
	if h, e := s.Search(ctx, sc, q); e != nil || len(h) > 0 {
		t.Fatal("重启恢复了旧版本", h, e)
	}
	d.Version++
	d.ExpiresAt = time.Now().Add(-time.Minute)
	if err = s.Import(ctx, sc, d); !errors.Is(err, ErrVersion) {
		t.Fatal("发布了已到期文档", err)
	}
	docs, err := s.List(ctx, sc)
	if err != nil || len(docs) != 3 {
		t.Fatal("文档未按服务和状态过滤", err, len(docs))
	}
	outside := sc
	outside.Member = sc.Service
	if _, err = s.List(ctx, outside); !errors.Is(err, ErrDenied) {
		t.Fatal("越权列出文档")
	}
	if _, err = db.Exec(ctx, `UPDATE service_grants SET revoked_at=clock_timestamp() WHERE workspace_id=$1 AND service_id=$2 AND member_id=$3`, sc.Workspace, sc.Service, sc.Member); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Search(ctx, sc, q); !errors.Is(err, ErrDenied) {
		t.Fatal("撤权后仍可检索")
	}
	if err = s.Rebuild(ctx, sc); !errors.Is(err, ErrDenied) {
		t.Fatal("撤权后仍可重建")
	}
	if err = s.CheckHits(ctx, sc, latest); !errors.Is(err, ErrDenied) {
		t.Fatal("撤权后仍可用旧引用")
	}
}

func TestScopeBeforeEmbedding(t *testing.T) {
	sc := Scope{"w", "s", "m"}
	s := &Store{}
	if err := s.Import(t.Context(), sc, knowledge.Document{Workspace: "other"}); !errors.Is(err, ErrDenied) {
		t.Fatal(err)
	}
	if _, err := s.Search(t.Context(), sc, knowledge.Query{Service: "other"}); !errors.Is(err, ErrDenied) {
		t.Fatal(err)
	}
	if err := s.Seed(t.Context(), sc); !errors.Is(err, ErrDenied) {
		t.Fatal("非法成员标识")
	}
	t.Setenv("TRACEPILOT_MCP_QUERY", `{"address":"192.0.2.1:8080","secret":"`+strings.Repeat("x", 26)+`"}`)
	if err := ServeMCP(t.Context()); err == nil {
		t.Fatal("MCP 允许访问非回环地址")
	}
}
