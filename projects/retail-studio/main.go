package main

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const localPassword = "qx-local-2026"

func env(name, fallback string) string {
	if value := os.Getenv(name); value != "" {
		return value
	}
	return fallback
}

func defaultDB() string {
	// Support starting from the module directory or the workspace root.
	path := filepath.Join("runtime", "retail-studio", "retail.sqlite")
	if current, err := os.Getwd(); err == nil && filepath.Base(current) == "retail-studio" {
		if filepath.Base(filepath.Dir(current)) == "projects" {
			return filepath.Join("..", "..", path)
		}
		return filepath.Join("..", path)
	}
	return path
}

func run(ctx context.Context) error {
	host := env("RETAIL_HOST", "127.0.0.1")
	port, err := strconv.Atoi(env("RETAIL_PORT", "4317"))
	if err != nil || port < 0 || port > 65535 {
		return fmt.Errorf("RETAIL_PORT 必须为有效端口")
	}
	publicURL := strings.TrimRight(os.Getenv("RETAIL_PUBLIC_URL"), "/")
	password := os.Getenv("RETAIL_ADMIN_PASSWORD")
	remote := host != "127.0.0.1" && host != "localhost" && host != "::1"
	if remote || publicURL != "" {
		origin, err := url.Parse(publicURL)
		if err != nil || origin.Host == "" || (origin.Scheme != "http" && origin.Scheme != "https") ||
			origin.User != nil || origin.Path != "" || origin.RawQuery != "" || origin.Fragment != "" || len(password) < 12 {
			return fmt.Errorf("对外运行需设置 RETAIL_PUBLIC_URL（HTTP 或 HTTPS 源地址）和至少 12 位的 RETAIL_ADMIN_PASSWORD")
		}
	}
	if password == "" {
		password = localPassword
	}
	demo := !remote && publicURL == ""
	if value, found := os.LookupEnv("RETAIL_DEMO_PAYMENT"); found {
		demo = value == "1"
	}
	listener, err := net.Listen("tcp", net.JoinHostPort(host, strconv.Itoa(port)))
	if err != nil {
		return err
	}
	defer listener.Close()
	db, err := openStore(ctx, env("RETAIL_DB", defaultDB()))
	if err != nil {
		return err
	}
	defer db.close()
	if err := db.expire(ctx); err != nil {
		return err
	}
	a := &app{store: db, operatorHash: hash([]byte(password)), publicURL: publicURL, demoPayment: demo,
		attempts: make(map[string]loginAttempt)}
	server := &http.Server{Handler: a.routes(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 20 * time.Second,
		WriteTimeout: 30 * time.Second, IdleTimeout: 60 * time.Second}
	background, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		a.expireOrders(background)
	}()
	defer func() { cancel(); <-done }()
	stopped := make(chan error, 1)
	go func() { stopped <- server.Serve(listener) }()
	address := publicURL
	if address == "" {
		address = "http://" + listener.Addr().String()
	}
	fmt.Printf("栖选商城已启动 %s\n", address)
	select {
	case <-ctx.Done():
		drain, stop := context.WithTimeout(context.Background(), 8*time.Second)
		defer stop()
		if err := server.Shutdown(drain); err != nil {
			server.Close()
			return err
		}
		return nil
	case err := <-stopped:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	}
}

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	if err := run(ctx); err != nil {
		log.Fatal(err)
	}
}
