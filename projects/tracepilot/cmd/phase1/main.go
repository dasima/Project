// 在含 go.mod 的目录运行 go run ./cmd/phase1 -case serial -json
package main

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"time"

	"tracepilot/phase1"
)

//go:embed lesson.html
var page []byte

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "运行失败，", err)
		os.Exit(1)
	}
}

func run() error {
	id := flag.String("case", "parallel", "选择 parallel、serial、mismatch 或 badargs")
	live := flag.Bool("live", false, "向配置的模型发送本课的模拟问题和证据，可能计费")
	raw := flag.Bool("json", false, "输出各轮完整 JSON，含请求、响应和工具回填")
	html := flag.String("html", "", "将四个离线案例导出为独立 HTML，例如 lesson.html")
	serve := flag.Bool("serve", false, "只在本机展示四个离线案例，端口 8931")
	flag.Parse()
	if flag.NArg() != 0 {
		return errors.New("不接受位置参数，请用 -h 查看帮助")
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()

	if *html != "" || *serve {
		if *live || *raw || (*serve && *html != "") {
			return errors.New("教学页面只用模拟回放，请单独使用 -html 或 -serve")
		}
		rendered, err := lessonPage(ctx)
		if err != nil {
			return err
		}
		if *serve {
			stop() // 离线页面生成结束，恢复 Ctrl+C 对本地服务的默认退出行为。
			return servePage(rendered)
		}
		if !strings.HasSuffix(strings.ToLower(*html), ".html") {
			return errors.New("导出文件请使用 .html 扩展名")
		}
		// 防止误覆盖源码模板或已有文件。
		file, err := os.OpenFile(*html, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			return err
		}
		_, err = file.Write(rendered)
		closeErr := file.Close()
		return errors.Join(err, closeErr)
	}

	for _, sample := range phase1.Cases() {
		if sample.ID != *id {
			continue
		}
		var model phase1.Model = phase1.Replay{CaseID: sample.ID}
		if *live {
			if sample.ID == "badargs" {
				return errors.New("badargs 是固定的错误注入练习，仅限离线模式")
			}
			client, err := phase1.NewClient(os.Getenv("TRACEPILOT_ENDPOINT"), os.Getenv("TRACEPILOT_MODEL"), os.Getenv("TRACEPILOT_KEY"))
			if err != nil {
				return err
			}
			model = client
			fmt.Fprintln(os.Stderr, "真实模型模式，最多 5 次模型请求。数据来自本课的虚构案例。")
		}

		lesson, runErr := phase1.Run(ctx, model, sample.Fixture)
		lesson.ID, lesson.Title = sample.ID, sample.Title
		if *live {
			lesson.Title = "模型实测 · " + sample.ID
		}
		if *raw {
			enc := json.NewEncoder(os.Stdout)
			enc.SetIndent("", "  ")
			if err := enc.Encode(lesson); err != nil {
				return err
			}
		} else {
			printLesson(os.Stdout, lesson, *live)
		}
		return runErr
	}
	return errors.New("未知案例，请用 -h 查看列表")
}

func printLesson(w io.Writer, l phase1.Lesson, live bool) {
	if !live {
		fmt.Fprintln(w, "离线回放 · 模型回复为教学脚本，工具由 Go 实际执行，不联网。")
	}
	fmt.Fprintln(w, l.Title)
	fmt.Fprintln(w, l.Question)
	var tokens, unknown int
	for n, r := range l.Rounds {
		fmt.Fprintf(w, "\n第 %d 轮 · %d 条输入消息 · %s\n", n+1, len(r.Request.Messages), r.Reply.FinishReason)
		if r.Reply.Usage == nil {
			unknown++
		} else {
			tokens += r.Reply.Usage.TotalTokens
		}
		for j, call := range r.Reply.Message.ToolCalls {
			fmt.Fprintf(w, "  assistant  %q  %s(%s)\n", call.ID, call.Function.Name, call.Function.Arguments)
			if j < len(r.Results) {
				fmt.Fprintf(w, "  tool       %q  %s\n", r.Results[j].ToolCallID, r.Results[j].Content)
			}
		}
	}
	if l.Report.Status != "" {
		fmt.Fprintf(w, "\n[%s] %s\n引用 %v\n下一步 %s\n", l.Report.Status, l.Report.Summary, l.Report.Refs, l.Report.NextCheck)
	}
	if live {
		fmt.Fprintf(w, "已记录 %d tokens，另有 %d 个完成轮次未报告用量。失败请求也可能计费。\n", tokens, unknown)
	}
}

func lessonPage(ctx context.Context) ([]byte, error) {
	var lessons []phase1.Lesson
	for _, sample := range phase1.Cases() {
		l, err := phase1.Run(ctx, phase1.Replay{CaseID: sample.ID}, sample.Fixture)
		if err != nil {
			return nil, err
		}
		l.ID, l.Title = sample.ID, sample.Title
		lessons = append(lessons, l)
	}
	data, err := json.Marshal(lessons) // 默认转义 '<' 等字符，保留 script 元素边界。
	if err != nil {
		return nil, err
	}
	return bytes.Replace(page, []byte("__LESSON_DATA__"), data, 1), nil
}

func servePage(content []byte) error {
	const addr = "127.0.0.1:8931"
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.URL.Path != "/" || r.Host != addr {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; base-uri 'none'")
		w.Write(content)
	})
	fmt.Println("教学回放 http://" + addr + "/   按 Ctrl+C 退出")
	srv := http.Server{Addr: addr, Handler: handler, ReadHeaderTimeout: 5 * time.Second, WriteTimeout: 10 * time.Second}
	return srv.ListenAndServe()
}
