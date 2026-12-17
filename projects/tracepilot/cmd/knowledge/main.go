// 可信的本机练习库管理命令。仅在已由团队版初始化的独立数据库运行。
// 如需多用户角色与操作审计，请通过团队 API 使用。
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"tracepilot/phase2"
	"tracepilot/phase3/knowledge"
	"tracepilot/phase5/vectorstore"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "知识库操作失败，", err)
		os.Exit(1)
	}
}

func connect(ctx context.Context) (*pgxpool.Pool, error) {
	dsn := os.Getenv("TRACEPILOT_TEAM_DATABASE_URL")
	if dsn == "" {
		raw, err := os.ReadFile("runtime/team-password.txt")
		if err != nil {
			return nil, errors.New("请先在项目根目录启动团队版，初始化 tracepilot_team 练习库")
		}
		dsn = "postgres://tracepilot:" + strings.TrimSpace(string(raw)) + "@127.0.0.1:55484/tracepilot_team?sslmode=disable"
	}
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil || cfg.ConnConfig.Database != "tracepilot_team" || cfg.ConnConfig.Host != "127.0.0.1" || cfg.ConnConfig.Port != 55484 ||
		len(cfg.ConnConfig.Fallbacks) > 0 || cfg.ConnConfig.User != "tracepilot" {
		return nil, errors.New("管理命令只支持 127.0.0.1:55484 的 tracepilot_team 练习库，使用 sslmode=disable")
	}
	cfg.ConnConfig.RuntimeParams["search_path"] = "tracepilot,pg_catalog,public"
	db, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, errors.New("数据库连接配置无效")
	}
	var ok bool
	if err = db.QueryRow(ctx, `SELECT to_regclass('tracepilot.service_grants') IS NOT NULL AND
        to_regclass('tracepilot.documents') IS NOT NULL`).Scan(&ok); err != nil || !ok {
		db.Close()
		return nil, errors.New("请先启动团队版并完成数据库初始化，再使用知识库管理命令")
	}
	return db, nil
}

func markdown(path string) (string, error) {
	if !strings.EqualFold(filepath.Ext(path), ".md") {
		return "", errors.New("请用 -file 指定 .md 文件")
	}
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	const max = 2 << 20
	raw, err := io.ReadAll(io.LimitReader(f, max+1))
	if err != nil || len(raw) > max {
		return "", errors.New("读取 Markdown 失败或超过 2 MiB")
	}
	return strings.TrimPrefix(string(raw), "\ufeff"), nil
}

func run() error {
	mode := flag.String("mode", "list", "list / seed / import / expire / rebuild / search / mcp-search")
	file := flag.String("file", "", "已审核的 UTF-8 Markdown 文件")
	source := flag.String("source", "", "文档的稳定来源标识")
	version := flag.Int("version", 1, "正整数版本号，必须递增")
	title := flag.String("title", "", "文档标题")
	topic := flag.String("topic", "latency", "latency / connection_pool / rate_limit / release / other")
	kind := flag.String("type", "runbook", "runbook / postmortem，检索时另支持 all")
	expires := flag.String("expires", "", "到期时刻，使用 RFC 3339")
	query := flag.String("q", "网关 504，首字节等待超时 upstream_timeout", "查询文本")
	k := flag.Int("k", 3, "返回 1 至 5 个片段")
	remote := flag.Bool("remote-embed", false, "将已审核的手册或查询发送给配置的 1024 维向量服务，可能计费")
	flag.Parse()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	if *mode == "mcp" {
		return vectorstore.ServeMCP(ctx)
	}
	if flag.NArg() != 0 || !slices.Contains([]string{"list", "seed", "import", "expire", "rebuild", "search", "mcp-search"}, *mode) {
		return errors.New("请使用 -h 查看支持的参数")
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	var emb knowledge.Embedder
	var err error
	if *remote {
		emb, err = knowledge.NewHTTPEmbedder(os.Getenv("TRACEPILOT_EMBED_ENDPOINT"), os.Getenv("TRACEPILOT_EMBED_MODEL"), os.Getenv("TRACEPILOT_EMBED_KEY"))
		if err != nil {
			return err
		}
		fmt.Fprintln(os.Stderr, "已显式启用外部向量服务，检索与建库会向其发送文本。")
	}
	db, err := connect(ctx)
	if err != nil {
		return err
	}
	defer db.Close()
	store, err := vectorstore.New(ctx, db, emb)
	if err != nil {
		return err
	}
	sc := vectorstore.Scope{Workspace: phase2.Workspace, Service: phase2.Service, Member: phase2.Member}
	var result any = "ok"
	switch *mode {
	case "list":
		result, err = store.List(ctx, sc)
	case "seed":
		err = store.Seed(ctx, sc)
	case "import":
		if *source == "" || *title == "" {
			return errors.New("导入需要 -source 和 -title")
		}
		var body string
		body, err = markdown(*file)
		if err != nil {
			return err
		}
		d := knowledge.Document{Source: *source, Title: *title, Body: body, Version: *version, Status: "published", Topic: *topic, DocumentType: *kind}
		if *expires != "" {
			d.ExpiresAt, err = time.Parse(time.RFC3339, *expires)
			if err != nil {
				return errors.New("到期时刻请使用 RFC 3339")
			}
		}
		err = store.Import(ctx, sc, d)
	case "expire":
		if *source == "" {
			return errors.New("失效操作需要 -source")
		}
		err = store.Expire(ctx, sc, *source)
	case "rebuild":
		err = store.Rebuild(ctx, sc)
	case "search", "mcp-search":
		q := knowledge.Query{Text: *query, Topic: *topic, DocumentType: *kind, TopK: *k}
		if *mode == "search" {
			result, err = store.Search(ctx, sc, q)
		} else {
			exe, e := os.Executable()
			if e != nil {
				return e
			}
			result, err = store.SearchMCP(ctx, sc, q, exe, []string{"-mode", "mcp"})
		}
	}
	if err != nil {
		return err
	}
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	return enc.Encode(map[string]any{"backend": store.Backend(), "mode": *mode, "result": result})
}
