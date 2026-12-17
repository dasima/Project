package phase2

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"tracepilot/phase1"
	"tracepilot/phase3"
)

const owns = ` r.id=$1 AND r.lease_owner=$2 AND r.lease_epoch=$3 AND r.status='running' AND r.lease_until>clock_timestamp() AND `

// 即使发生网络停顿，过期进程也无法提交结果。表触发器会再做一次数据库时钟校验。
func (s *Store) fenced(ctx context.Context, l Lease, fn func(pgx.Tx) error) error {
	return s.tx(ctx, func(tx pgx.Tx) error {
		var ok int
		err := tx.QueryRow(ctx, "SELECT 1 FROM runs r WHERE "+owns+s.scope()+" FOR UPDATE", l.ID, l.Owner, l.Epoch).Scan(&ok)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrLease
		}
		if err != nil {
			return err
		}
		return fn(tx)
	})
}
func (s *Store) renew(ctx context.Context, l Lease, ttl time.Duration) error {
	tag, err := s.DB.Exec(ctx, `UPDATE runs r SET lease_until=clock_timestamp()+$4::bigint * interval '1 millisecond' WHERE `+owns+s.scope(), l.ID, l.Owner, l.Epoch, ttl.Milliseconds())
	if err == nil && tag.RowsAffected() != 1 {
		return ErrLease
	}
	return err
}

// 先提交 sent 再调用。若此刻崩溃，未知的模型调用必须人工复核。
func (s *Store) begin(ctx context.Context, l Lease, x Step) error {
	return s.fenced(ctx, l, func(tx pgx.Tx) error {
		_, err := tx.Exec(ctx, `INSERT INTO steps(workspace_id,run_id,step_no,lease_epoch,kind,name,status,call_id,input_json)
      VALUES($1,$2,$3,$4,$5,$6,'sent',$7,$8)`, s.ws, l.ID, x.Number, l.Epoch, x.Kind, x.Name, x.CallID, x.Input)
		if err != nil {
			return err
		}
		return s.event(ctx, tx, l.ID, "sent", map[string]any{"step_no": x.Number, "name": x.Name})
	})
}

func (s *Store) complete(ctx context.Context, l Lease, x Step) error {
	return s.fenced(ctx, l, func(tx pgx.Tx) error {
		var in, out *int
		var res phase1.ToolResult
		if x.Kind == "model" {
			var reply phase1.Reply
			if err := json.Unmarshal(x.Result, &reply); err != nil {
				return err
			}
			if u := reply.Usage; u != nil {
				in = &u.PromptTokens
				out = &u.CompletionTokens
			}
		} else if err := json.Unmarshal(x.Result, &res); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `UPDATE steps SET status='succeeded',finished_at=clock_timestamp(),result_json=$5,input_tokens=$6,output_tokens=$7,cost=$8,currency=$9 WHERE workspace_id=$1 AND run_id=$2 AND step_no=$3 AND lease_epoch=$4 AND status='sent'`, s.ws, l.ID, x.Number, l.Epoch, x.Result, in, out, x.Cost, x.Currency)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return ErrLease
		}
		var aliases []string
		for _, e := range res.Items {
			ref, source := e.TraceID, "logs"
			var at *time.Time
			if strings.HasPrefix(e.ID, "K") {
				source = "knowledge"
				ref, _, _ = strings.Cut(strings.TrimPrefix(e.Text, "["), "]")
			} else {
				if strings.HasPrefix(e.ID, "M") {
					source = "metrics"
				}
				if strings.HasPrefix(e.ID, "C") {
					source = "changes"
				}
				if strings.HasPrefix(e.ID, "T") {
					source = "traces"
				}
				t, err := time.Parse(time.RFC3339, e.At)
				if err != nil {
					return err
				}
				at = &t
			}
			tag, err = tx.Exec(ctx, `INSERT INTO evidence(workspace_id,run_id,step_no,lease_epoch,source,alias,source_ref,observed_at,excerpt)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(workspace_id,run_id,alias) DO UPDATE SET lease_epoch=EXCLUDED.lease_epoch
        WHERE evidence.excerpt=excluded.excerpt AND evidence.source_ref=excluded.source_ref AND evidence.observed_at IS NOT DISTINCT FROM excluded.observed_at`, s.ws, l.ID, x.Number, l.Epoch, source, e.ID, ref, at, e.Text)
			if err != nil {
				return err
			}
			if tag.RowsAffected() != 1 {
				return errors.New("证据编号指向了不同记录")
			}
			aliases = append(aliases, e.ID)
		}
		return s.event(ctx, tx, l.ID, "step", map[string]any{"step_no": x.Number, "name": x.Name, "aliases": aliases, "code": res.Code})
	})
}

func (s *Store) closeState(ctx context.Context, tx pgx.Tx, l Lease, status, reason string) error {
	var ok bool
	err := tx.QueryRow(ctx, "SELECT close_run($1,$2,$3,$4,$5)", s.ws, l.ID, l.Owner, l.Epoch, status).Scan(&ok)
	if err != nil {
		return err
	}
	if !ok {
		return ErrLease
	}
	if reason != "" {
		if _, err = tx.Exec(ctx, `UPDATE runs SET config=config||jsonb_build_object('error',$2::text) WHERE id=$1 AND workspace_id=$3`, l.ID, reason, s.ws); err != nil {
			return err
		}
	}
	return s.event(ctx, tx, l.ID, status, map[string]string{"reason": reason})
}

func (s *Store) finish(ctx context.Context, l Lease, r Run) error {
	return s.fenced(ctx, l, func(tx pgx.Tx) error {
		if r.Report == nil {
			return s.closeState(ctx, tx, l, "failed", r.Error)
		}
		report := r.Report
		_, err := tx.Exec(ctx, `INSERT INTO reports(workspace_id,run_id,lease_epoch,summary,alternatives,next_check,insufficient) VALUES ($1,$2,$3,$4,$5,$6,$7)`, s.ws, l.ID, l.Epoch, report.Summary, report.Alternatives, report.NextCheck, report.Status == "insufficient")
		if err != nil {
			return err
		}
		for _, ref := range report.Refs {
			tag, err := tx.Exec(ctx, `INSERT INTO report_refs(workspace_id,run_id,evidence_id,lease_epoch)
        SELECT workspace_id,run_id,id,$3 FROM evidence WHERE workspace_id=$1 AND run_id=$2 AND alias=$4`, s.ws, l.ID, l.Epoch, ref)
			if err != nil {
				return err
			}
			if tag.RowsAffected() != 1 {
				return errors.New("未找到报告引用")
			}
		}
		// 保存有序的报告快照供详情展示，关系表负责外键与终态约束。
		_, err = tx.Exec(ctx, `UPDATE runs SET config=config||jsonb_build_object('report',$3::jsonb) WHERE workspace_id=$1 AND id=$2`, s.ws, l.ID, encode(report))
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `UPDATE sessions SET summary=$3 WHERE workspace_id=$1 AND id=$2`, s.ws, r.SessionID, summary(r))
		if err != nil {
			return err
		}
		return s.closeState(ctx, tx, l, "succeeded", "")
	})
}

// recoverSent 分开处理未知的计费调用与可重试的本地只读查询。
func (s *Store) recoverSent(ctx context.Context, l Lease, x Step) error {
	return s.fenced(ctx, l, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `UPDATE steps SET status='unknown',lease_epoch=$4,finished_at=clock_timestamp(),error_code='UNCONFIRMED'
        WHERE workspace_id=$1 AND run_id=$2 AND step_no=$3 AND status='sent'`, s.ws, l.ID, x.Number, l.Epoch)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return ErrLease
		}
		if x.Kind == "model" {
			return s.closeState(ctx, tx, l, "waiting_review", "模型请求已发出，结果未知。核对后再决定是否重试。")
		}
		return s.event(ctx, tx, l.ID, "retry", map[string]int{"previous_step": x.Number})
	})
}

// Engine 在相同的步骤、恢复与租约实现上接入外部工具和模型。
type Engine interface {
	Policy(context.Context, *Store, Run) (Policy, error)
	Execute(context.Context, *Store, Run, Action) (json.RawMessage, error)
}
type Worker struct {
	Engine    Engine
	Store     *Store
	Retriever phase3.Retriever
	Owner     string
	TTL       time.Duration
	Delay     time.Duration
	// 演练开关。在指定步骤提交后退出，让另一进程等租约到期再接管。
	ExitAfter int
}

var ErrExit = errors.New("已按演练配置在步骤提交后退出")

func (w Worker) Loop(ctx context.Context) error {
	if w.TTL < 300*time.Millisecond || w.Owner == "" {
		return ErrInput
	}
	for ctx.Err() == nil {
		l, err := w.Store.Claim(ctx, w.Owner, w.TTL)
		if errors.Is(err, pgx.ErrNoRows) {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(150 * time.Millisecond):
				continue
			}
		}
		if err != nil {
			return err
		}
		err = w.Process(ctx, l)
		if err != nil && !errors.Is(err, ErrLease) && !errors.Is(err, context.Canceled) {
			return err
		}
	}
	return ctx.Err()
}
func (w Worker) Process(parent context.Context, l Lease) error {
	if w.Store.Team {
		bound, err := Scoped(w.Store.DB, l.Workspace, l.Member, l.Service)
		if err != nil {
			return err
		}
		w.Store = bound
	}
	ctx, cancel := context.WithCancel(parent)
	stopped := make(chan struct{})
	defer func() { cancel(); <-stopped }()
	go func() {
		defer close(stopped)
		ticker := time.NewTicker(min(w.TTL/3, time.Second))
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if w.Store.renew(ctx, l, w.TTL) != nil {
					cancel()
					return
				}
			}
		}
	}()
	return w.execute(ctx, l)
}
func (w Worker) execute(ctx context.Context, l Lease) error {
	s := w.Store
	r, err := s.Get(ctx, l.ID)
	if err != nil {
		return err
	}
	if r.Epoch != l.Epoch || r.Status != "running" {
		return ErrLease
	}
	fail := func(reason string) error { r.Error = reason; return s.finish(ctx, l, r) }
	var policy Policy
	if w.Engine != nil {
		policy, err = w.Engine.Policy(ctx, s, r)
		if err != nil {
			return fail("任务的模型、提示词或数据源配置已变化")
		}
	} else if r.Version != Version || r.Model != ModelName {
		return fail("该任务版本与当前 Worker 不一致")
	}
	remaining := 60 * time.Second
	for j, x := range r.Steps {
		if x.Status == "sent" {
			if err = s.recoverSent(ctx, l, x); err != nil || x.Kind == "model" {
				return err
			}
			r.Steps[j].Status = "unknown"
		}
		if x.Finished != nil {
			remaining -= min(x.Finished.Sub(x.Started), 20*time.Second)
		}
	}
	budget, stop := context.WithTimeout(ctx, remaining)
	defer stop()
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if budget.Err() != nil {
			return fail("任务执行时间耗尽")
		}
		action, err := NextWith(r, policy)
		if err != nil {
			return fail(err.Error())
		}
		if action.Final != nil {
			r.Report = action.Final
			return s.finish(ctx, l, r)
		}
		x := action.Step(r)
		if err = s.begin(ctx, l, x); err != nil {
			return err
		}
		delay := w.Delay
		if r.Case == "slow" && x.Number == 1 {
			delay = 8 * time.Second
		}
		select {
		case <-budget.Done():
		case <-time.After(delay):
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if r.Case == "lost" && x.Number == 1 {
			// 模拟已发送但未收到响应。显式 resume 后 step_no 增长，不重复注入。
			return s.recoverSent(ctx, l, x)
		}
		if w.Engine != nil {
			x.Result, err = w.Engine.Execute(budget, s, r, action)
		} else {
			x.Result, err = action.Execute(budget, r, Replay{r.Case}, w.Retriever)
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil || budget.Err() != nil {
			if e := s.recoverSent(ctx, l, x); e != nil || x.Kind == "model" {
				return e
			}
			return fail(fmt.Sprintf("步骤 %d 的只读工具未完成，请检查检索配置或时间预算", x.Number))
		}
		if x.Kind == "model" && r.Profile != nil && r.Profile.Live {
			var reply phase1.Reply
			price := r.Profile.Pricing
			if json.Unmarshal(x.Result, &reply) == nil && reply.Usage != nil && price.Input > 0 && price.Output > 0 {
				charge := (float64(reply.Usage.PromptTokens)*price.Input + float64(reply.Usage.CompletionTokens)*price.Output) / 1e6
				x.Cost = &charge
				x.Currency = &price.Currency
			}
		}
		x.Status = "succeeded"
		if err = s.complete(ctx, l, x); err != nil {
			return err
		}
		if w.ExitAfter == x.Number {
			return ErrExit
		}
		r.Steps = append(r.Steps, x)
	}
}
