package team

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"github.com/jackc/pgx/v5"
	"io"
	"net/http"
	"slices"
	"strings"
	"time"
	"tracepilot/phase2"
	"tracepilot/phase5/simulator"
	"tracepilot/phase6/access"
	"tracepilot/phase6/auth"
	"tracepilot/phase6/governance"
)

type Submission struct {
	Case     string    `json:"case"`
	Mode     string    `json:"mode"`
	Source   string    `json:"source"`
	Live     bool      `json:"live"`
	Question string    `json:"question"`
	Start    time.Time `json:"window_start"`
	End      time.Time `json:"window_end"`
}

// 同键重试时，时间窗与会话必须沿用原任务的值。并发的首次请求使用数据库唯一键。
func (a *App) submit(w http.ResponseWriter, r *http.Request, s *phase2.Store, u auth.User, svc access.Service) {
	var x Submission
	if !body(w, r, &x) {
		return
	}
	ctx := r.Context()
	key := strings.TrimSpace(r.Header.Get("Idempotency-Key"))
	if x.Source == "" {
		x.Source = "snapshot"
	}
	if x.Mode == "" {
		x.Mode = "direct"
	}
	if x.Case == "" {
		x.Case = "timeout"
	}
	if !slices.Contains([]string{"timeout", "pool", "rate", "release", "empty"}, x.Case) || !slices.Contains([]string{"off", "direct", "mcp"}, x.Mode) || !slices.Contains([]string{"monitor", "snapshot"}, x.Source) || key == "" || len(key) > 128 || len(x.Question) > 1500 || x.Start.IsZero() != x.End.IsZero() {
		finish(w, nil, phase2.ErrInput)
		return
	}
	if x.Live && a.Demo {
		bad(w, 403, "演示免密登录时禁止付费模型")
		return
	}
	question := governance.Clean(strings.TrimSpace(x.Question))
	if question == "" {
		question = "请核查 " + svc.Name + " 的异常请求，优先查看日志、指标与失败跨度。"
	}
	i := phase2.Input{Case: x.Case, Mode: x.Mode, Question: question, Start: x.Start, End: x.End}
	var err error
	s.Profile, err = a.Engine.Profile(x.Live, x.Source)
	if err != nil {
		finish(w, nil, err)
		return
	}
	s.Admit = governance.Admit(u)
	// 针对同一请求的模拟故障也只触发一次。会话锁在专用连接上，查询阶段不持有事务。
	// 预留独立数据库连接给读取、提交和 Worker，避免多个同键请求占满池。
	select {
	case a.submitSlots <- struct{}{}:
		defer func() { <-a.submitSlots }()
	case <-ctx.Done():
		return
	}
	conn, err := a.DB.Acquire(ctx)
	if err != nil {
		finish(w, nil, err)
		return
	}
	defer conn.Release()
	if _, err = conn.Exec(ctx, "select pg_advisory_lock(hashtextextended($1,0))", u.ID+key); err != nil {
		finish(w, nil, err)
		return
	}
	defer func() {
		reset, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if _, e := conn.Exec(reset, "select pg_advisory_unlock(hashtextextended($1,0))", u.ID+key); e != nil {
			_ = conn.Conn().Close(reset)
		}
	}()
	var previous, service string
	err = conn.QueryRow(ctx, `select id::text,service_id::text from runs where workspace_id=$1 and owner_id=$2 and idempotency_key=$3`, u.Workspace, u.ID, key).Scan(&previous, &service)
	if err == nil {
		if service != svc.ID {
			finish(w, nil, phase2.ErrConflict)
			return
		}
		old, e := s.Get(ctx, previous)
		if e != nil {
			finish(w, nil, e)
			return
		}
		if old.Profile == nil || old.Profile.Live != x.Live || old.Profile.Source != x.Source {
			finish(w, nil, phase2.ErrConflict)
			return
		}
		if i.Start.IsZero() {
			i.Start = old.Start
			i.End = old.End
		}
		i.SessionID = old.SessionID
	} else if errors.Is(err, pgx.ErrNoRows) {
		if i.Start.IsZero() {
			if x.Source == "monitor" {
				b, _ := json.Marshal(fields{"service": svc.Name, "case": x.Case})
				req, err := http.NewRequestWithContext(ctx, "POST", a.Simulator+"/simulate", bytes.NewReader(b))
				if err != nil {
					bad(w, 502, "模拟器地址无效")
					return
				}
				req.Header.Set("Content-Type", "application/json")
				c := http.Client{Timeout: 25 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
				resp, err := c.Do(req)
				if err != nil {
					bad(w, 503, "故障模拟器不可用，请检查监控环境或切换快照")
					return
				}
				defer resp.Body.Close()
				var win simulator.Window
				if resp.StatusCode != 200 || json.NewDecoder(io.LimitReader(resp.Body, 4096)).Decode(&win) != nil || win.Service != svc.Name || win.Case != x.Case || win.Start.IsZero() {
					bad(w, 502, "模拟器未完成取证，核对 Loki、Jaeger 与 Prometheus")
					return
				}
				i.Start, i.End = win.Start, win.End
			} else {
				i.Start = time.Date(2026, 12, 16, 6, 0, 0, 0, time.UTC)
				i.End = i.Start.Add(10 * time.Minute)
			}
		}
		if !i.End.After(i.Start) || i.End.Sub(i.Start) > 30*time.Minute {
			finish(w, nil, phase2.ErrInput)
			return
		}
		i.SessionID, err = s.Session(ctx)
		if err != nil {
			finish(w, nil, err)
			return
		}
	} else {
		finish(w, nil, err)
		return
	}
	id, fresh, err := s.Submit(ctx, i, key)
	if err != nil {
		finish(w, nil, err)
		return
	}
	code := 200
	if fresh {
		code = 202
	}
	send(w, code, fields{"run_id": id})
}
