// 运行 go run ./cmd/lab -mode compare，无需数据库。工作台启动见 start-lab.ps1。
package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"time"

	"tracepilot/phase1"
	"tracepilot/phase2"
	"tracepilot/phase3"
	"tracepilot/phase3/knowledge"
	"tracepilot/phase3/mcp"
)

func main() {
	if err := run(); err != nil && !errors.Is(err, context.Canceled) {
		if errors.Is(err, phase2.ErrExit) {
			fmt.Println(err)
			return
		}
		fmt.Fprintln(os.Stderr, "运行失败", err)
		os.Exit(1)
	}
}
func run() error {
	mode := flag.String("mode", "compare", "compare / all / api / worker / mcp")
	scenario := flag.String("case", "serial", "serial / mismatch / empty / injection / conflict，工作台另有 lost / slow")
	transport := flag.String("rag", "all", "compare 模式下选择 all / off / direct / mcp")
	docsPath := flag.String("docs", "", "替换演示文档的本地 JSON 文件")
	asJSON := flag.Bool("json", false, "输出完整实验轨迹")
	live := flag.Bool("live", false, "仅限 compare 单模式，显式连接外部模型，可能产生费用")
	remoteEmbed := flag.Bool("remote-embed", false, "仅限 compare direct，使用配置的向量接口，可能产生费用")
	port := flag.Int("port", 8932, "本机工作台端口")
	ttl := flag.Duration("ttl", 6*time.Second, "Worker 租约，生产需按延迟调整")
	delay := flag.Duration("delay", 220*time.Millisecond, "每个离线步骤的演示延迟")
	exit := flag.Int("exit-after", 0, "独立 Worker 演练，在第 N 个步骤提交后退出")
	flag.Parse()
	if flag.NArg() != 0 || !slices.Contains([]string{"all", "api", "worker", "mcp", "compare"}, *mode) || *port < 1 || *port > 65535 || *ttl < 300*time.Millisecond || *delay < 0 || *exit < 0 || (*exit > 0 && *mode != "worker") {
		return phase2.ErrInput
	}
	if (*live && (*mode != "compare" || *transport == "all")) || (*remoteEmbed && (*mode != "compare" || *transport != "direct")) {
		return errors.New("实测只允许 compare 指定单个模式，远程向量仅支持 direct")
	}
	if *mode == "compare" && (!slices.Contains([]string{"off", "direct", "mcp", "all"}, *transport) || !slices.Contains([]string{"serial", "mismatch", "conflict", "empty", "injection"}, *scenario)) {
		return phase2.ErrInput
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt)
	defer cancel()
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	args := []string{"-mode", "mcp"}
	docs := knowledge.DefaultDocuments()
	if *docsPath != "" {
		full, err := filepath.Abs(*docsPath)
		if err != nil {
			return err
		}
		f, err := os.Open(full)
		if err != nil {
			return err
		}
		docs, err = knowledge.ReadDocuments(f)
		f.Close()
		if err != nil {
			return err
		}
		args = append(args, "-docs", full)
	}
	// 先隔离服务，再建索引，避免跨服务文档被提交给向量接口。
	docs = slices.DeleteFunc(docs, func(d knowledge.Document) bool {
		// 由索引先选当前发布版本，再判断到期。提前删除过期项会意外恢复旧文档。
		return d.Workspace != "demo" || d.Service != "gateway"
	})
	var emb knowledge.Embedder
	if *remoteEmbed {
		fmt.Fprintln(os.Stderr, "将获批的手册和查询提交给配置的向量服务。")
		emb, err = knowledge.NewHTTPEmbedder(os.Getenv("TRACEPILOT_EMBED_ENDPOINT"), os.Getenv("TRACEPILOT_EMBED_MODEL"), os.Getenv("TRACEPILOT_EMBED_KEY"))
		if err != nil {
			return err
		}
	}
	idx, err := knowledge.New(ctx, docs, emb)
	if err != nil {
		return err
	}
	retriever := phase3.Retriever{Index: idx, Exe: exe, Args: args}
	switch *mode {
	case "mcp":
		return mcp.Serve(ctx, os.Stdin, os.Stdout, phase3.Handler(idx, os.Getenv("TRACEPILOT_MCP_QUERY")))
	case "compare":
		var model phase1.Model = phase2.Replay{Scenario: *scenario}
		if *live {
			model, err = phase1.NewClient(os.Getenv("TRACEPILOT_ENDPOINT"), os.Getenv("TRACEPILOT_MODEL"), os.Getenv("TRACEPILOT_KEY"))
			if err != nil {
				return err
			}
			fmt.Fprintln(os.Stderr, "将虚构问题及所选工具查到的证据发送给配置的模型，最多 5 次请求。")
		}
		return compare(ctx, *transport, *scenario, model, retriever, *asJSON)
	}
	dsn := os.Getenv("TRACEPILOT_DATABASE_URL")
	if dsn == "" {
		if key, readErr := os.ReadFile("runtime/phase23-password.txt"); readErr == nil && len(key) == 64 {
			dsn = "postgres://tracepilot:" + string(key) + "@127.0.0.1:55483/tracepilot_lab?sslmode=disable"
		}
	}
	store, err := phase2.Open(ctx, dsn)
	if err != nil {
		return err
	}
	defer store.DB.Close()
	w := phase2.Worker{Store: store, Owner: rand.Text(), TTL: *ttl, Delay: *delay, ExitAfter: *exit, Retriever: retriever}
	if *mode == "worker" {
		return w.Loop(ctx)
	}
	addr := fmt.Sprintf("127.0.0.1:%d", *port)
	srv := http.Server{Addr: addr, Handler: store.Handler(addr), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, IdleTimeout: 60 * time.Second}
	defer srv.Close()
	fmt.Println("TracePilot 第二、三阶段   http://" + addr + "/   按 Ctrl+C 停止")
	done := make(chan error, 2)
	if *mode == "all" {
		go func() { done <- w.Loop(ctx) }()
	}
	go func() { done <- srv.ListenAndServe() }()
	select {
	case err := <-done:
		cancel()
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

func compare(ctx context.Context, mode, scenario string, model phase1.Model, ret phase3.Retriever, raw bool) error {
	modes := []string{mode}
	if mode == "all" {
		modes = []string{"off", "direct", "mcp"}
	}
	var runs []phase2.Run
	for _, m := range modes {
		budget, cancel := context.WithTimeout(ctx, time.Minute)
		r, err := phase2.Local(budget, phase2.Input{Case: scenario, Mode: m}, model, ret)
		cancel()
		if err != nil {
			return err
		}
		runs = append(runs, r)
		if raw {
			continue
		}
		fmt.Printf("\n%s · %s · %d 步 · %s %v\n", m, model.ModelName(), len(r.Steps), r.Report.Status, r.Report.Refs)
		fmt.Println(r.Report.Summary)
		fmt.Println(r.Report.NextCheck)
		for _, s := range r.Steps {
			if s.Kind == "retrieval" {
				var data phase3.Retrieval
				if err = json.Unmarshal(s.Result, &data); err != nil {
					return err
				}
				for i, h := range data.Hits {
					fmt.Printf("  %s  %s@v%d#%d  关键词 %d  向量 %d  RRF %.5f\n", data.Items[i].ID, h.Source, h.Version, h.Ordinal, h.KeywordRank, h.VectorRank, h.Score)
				}
			}
		}
	}
	if raw {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(runs)
	}
	return nil
}
