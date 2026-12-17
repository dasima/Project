package vectorstore

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"reflect"
	"sync/atomic"
	"time"

	"tracepilot/phase3/knowledge"
	"tracepilot/phase3/mcp"
)

// 子进程只持有一次性、仅限回环地址的查询能力。数据库与模型凭据只留在父进程。
// 父进程先按可信作用域检索，MCP 子进程只能领取这一份已过滤结果。
type ticket struct {
	Address string `json:"address"`
	Secret  string `json:"secret"`
}

type arguments struct {
	Topic        string `json:"topic"`
	DocumentType string `json:"document_type"`
	TopK         int    `json:"top_k"`
}

func (s *Store) SearchMCP(ctx context.Context, sc Scope, q knowledge.Query, exe string, args []string) ([]knowledge.Hit, error) {
	if q.DocumentType == "" {
		q.DocumentType = "all"
	}
	want := arguments{q.Topic, q.DocumentType, q.TopK}
	params, err := json.Marshal(want)
	if err != nil || mcp.Validate(params) != nil {
		return nil, errors.New("MCP 要求合法的 topic、document_type 和 top_k")
	}
	hits, err := s.Search(ctx, sc, q)
	if err != nil {
		return nil, err
	}
	payload, err := json.Marshal(hits)
	if err != nil || len(payload) > 96<<10 {
		return nil, errors.New("MCP 返回内容超限")
	}
	socket, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	t := ticket{socket.Addr().String(), rand.Text()}
	token, _ := json.Marshal(t)
	var used atomic.Bool
	server := &http.Server{ReadTimeout: 3 * time.Second, WriteTimeout: 3 * time.Second, MaxHeaderBytes: 4096,
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != "POST" || r.URL.Path != "/take" || r.Host != t.Address ||
				subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+t.Secret)) != 1 {
				http.NotFound(w, r)
				return
			}
			body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 4096))
			var a arguments
			if err != nil || mcp.Validate(body) != nil || json.Unmarshal(body, &a) != nil || a != want || !used.CompareAndSwap(false, true) {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Cache-Control", "no-store")
			_, _ = w.Write(payload)
		})}
	defer socket.Close()
	defer server.Close()
	go func() { _ = server.Serve(socket) }()
	raw, err := mcp.CallWithQuery(ctx, exe, args, params, string(token))
	if err != nil {
		return nil, err
	}
	var got []knowledge.Hit
	if !used.Load() || json.Unmarshal(raw, &got) != nil || !reflect.DeepEqual(hits, got) {
		return nil, errors.New("MCP 回填与授权结果不一致")
	}
	if err := s.CheckHits(ctx, sc, got); err != nil {
		return nil, err
	}
	return got, nil
}

// ServeMCP 应在主程序解析模式后、加载数据库和模型配置前调用。
func ServeMCP(ctx context.Context) error {
	var t ticket
	if json.Unmarshal([]byte(os.Getenv("TRACEPILOT_MCP_QUERY")), &t) != nil || len(t.Secret) < 24 {
		return errors.New("MCP 需要授权票据")
	}
	addr, err := netip.ParseAddrPort(t.Address)
	if err != nil || addr.Addr().String() != "127.0.0.1" || addr.Port() == 0 {
		return errors.New("MCP 票据地址无效")
	}
	client := http.Client{Timeout: 4 * time.Second, Transport: &http.Transport{DisableKeepAlives: true},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return mcp.Serve(ctx, os.Stdin, os.Stdout, func(ctx context.Context, args json.RawMessage) (json.RawMessage, error) {
		if err := mcp.Validate(args); err != nil {
			return nil, err
		}
		req, err := http.NewRequestWithContext(ctx, "POST", "http://"+addr.String()+"/take", bytes.NewReader(args))
		if err != nil {
			return nil, err
		}
		req.Header.Set("Authorization", "Bearer "+t.Secret)
		res, err := client.Do(req)
		if err != nil {
			return nil, err
		}
		defer res.Body.Close()
		raw, err := io.ReadAll(io.LimitReader(res.Body, (96<<10)+1))
		if err != nil || res.StatusCode != 200 || len(raw) > 96<<10 || !json.Valid(raw) {
			return nil, errors.New("MCP 票据无效或过期")
		}
		return raw, nil
	})
}
