package team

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
	"strings"
	"time"
	"tracepilot/phase5/vectorstore"
)

func Main(defaultMode string) {
	if err := start(defaultMode); err != nil && !errors.Is(err, context.Canceled) && !errors.Is(err, http.ErrServerClosed) {
		fmt.Fprintln(os.Stderr, "TracePilot", err)
		os.Exit(1)
	}
}
func start(defaultMode string) error {
	mode := flag.String("mode", defaultMode, "all / api / worker / knowledge-mcp / init")
	addr := flag.String("addr", "127.0.0.1:8936", "HTTP 监听地址")
	demo := flag.Bool("demo", false, "显式允许本机演示账号快捷登录")
	flag.Parse()
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt)
	defer cancel()
	if *mode == "knowledge-mcp" {
		return vectorstore.ServeMCP(ctx)
	}
	if *mode != "worker" && *mode != "api" && *mode != "all" && *mode != "init" {
		return errors.New("模式无效")
	}
	tlsCert, key := os.Getenv("TP_TLS_CERT"), os.Getenv("TP_TLS_KEY")
	if !strings.HasPrefix(*addr, "127.0.0.1:") && (*demo || tlsCert == "" || key == "") {
		return errors.New("共享模式需关闭快捷登录并设置 HTTPS 证书")
	}
	if *demo && (os.Getenv("TP_ENABLE_LIVE") == "1" || os.Getenv("TP_ENABLE_EMBED") == "1") {
		return errors.New("演示登录模式仅允许离线模型")
	}
	dsn := os.Getenv("TP_TEAM_DATABASE_URL")
	if dsn == "" {
		pw, err := os.ReadFile("runtime/team-password.txt")
		if err != nil {
			return errors.New("请先运行 start-team.ps1 初始化团队版专用数据库")
		}
		dsn = "postgres://tracepilot:" + strings.TrimSpace(string(pw)) + "@127.0.0.1:55484/tracepilot_team?sslmode=disable"
	}
	passwords := map[string]string{}
	if data, err := os.ReadFile("runtime/team-accounts.json"); err == nil {
		if json.Unmarshal(data, &passwords) != nil {
			return errors.New("账号初始化文件格式错误")
		}
	}
	for _, role := range []string{"admin", "developer", "reviewer"} {
		if pw := os.Getenv("TP_" + strings.ToUpper(role) + "_PASSWORD"); pw != "" {
			passwords[role] = pw
		}
	}
	a, err := Open(ctx, dsn, passwords, *demo)
	if err != nil {
		return fmt.Errorf("初始化团队库失败 %w", err)
	}
	defer a.DB.Close()
	if *mode == "init" {
		fmt.Println("已完成团队库初始化", a.Engine.KB.Backend())
		return nil
	}
	if *mode == "worker" {
		return a.Worker(rand.Text()).Loop(ctx)
	}
	done := make(chan error, 4)
	if *mode == "all" {
		for range 2 {
			go func() { done <- a.Worker(rand.Text()).Loop(ctx) }()
		}
	}
	srv := &http.Server{Addr: *addr, Handler: a.Handler(*addr), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 20 * time.Second, IdleTimeout: 60 * time.Second}
	defer srv.Close()
	go func() {
		if tlsCert != "" {
			fmt.Println("https://" + *addr)
			done <- srv.ListenAndServeTLS(tlsCert, key)
		} else {
			fmt.Println("http://" + *addr)
			done <- srv.ListenAndServe()
		}
	}()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case err := <-done:
		cancel()
		return err
	}
}
