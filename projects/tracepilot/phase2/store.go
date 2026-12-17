package phase2

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"tracepilot/design"
	"tracepilot/phase1"
)

// Open 为原练习库绑定默认用户。团队模式使用 Scoped 绑定已认证身份，不信任客户端传入的 owner。
type Store struct {
	DB                  *pgxpool.Pool
	ws, member, service string
	Team                bool
	// 只在当前请求的副本上安装，幂等重放不重复消费配额。
	Admit   func(context.Context, pgx.Tx) error
	Profile *Profile
}

func Scoped(db *pgxpool.Pool, workspace, member, service string) (*Store, error) {
	if !uuid.MatchString(workspace) || !uuid.MatchString(member) || !uuid.MatchString(service) {
		return nil, ErrInput
	}
	return &Store{DB: db, ws: workspace, member: member, service: service, Team: true}, nil
}
func (s *Store) Identity() (string, string, string) { return s.ws, s.member, s.service }

func Open(ctx context.Context, dsn string) (*Store, error) {
	if dsn == "" {
		return nil, errors.New("缺少独立的练习库连接，请用 start-lab.ps1 启动")
	}
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, ErrInput
	}
	if cfg.ConnConfig.Database != "tracepilot_lab" && !strings.HasPrefix(cfg.ConnConfig.Database, "tracepilot_test_") {
		return nil, errors.New("请使用独立的 tracepilot_lab 数据库")
	}
	cfg.ConnConfig.RuntimeParams["search_path"] = "tracepilot,pg_catalog"
	cfg.ConnConfig.RuntimeParams["application_name"] = "tracepilot-lab"
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, err
	}
	s := &Store{DB: pool, ws: Workspace, member: Member, service: Service}
	err = s.tx(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "select pg_advisory_xact_lock(7548316)"); err != nil {
			return err
		}
		var exists bool
		if err := tx.QueryRow(ctx, "SELECT to_regclass('tracepilot.runs') IS NOT NULL").Scan(&exists); err != nil {
			return err
		}
		if !exists {
			_, ddl, ok := strings.Cut(design.CoreSQL, "BEGIN;")
			if !ok {
				return ErrInput
			}
			if _, err := tx.Exec(ctx, strings.TrimSuffix(strings.TrimSpace(ddl), "COMMIT;")); err != nil {
				return err
			}
		}
		for _, q := range []string{
			"INSERT INTO workspaces(id,name) VALUES ('" + Workspace + "','demo') ON CONFLICT DO NOTHING",
			"INSERT INTO members VALUES ('" + Workspace + "','" + Member + "','local:lesson') ON CONFLICT DO NOTHING",
			"INSERT INTO services VALUES ('" + Workspace + "','" + Service + "','gateway','lesson','snapshot') ON CONFLICT DO NOTHING",
			"INSERT INTO service_grants(workspace_id,service_id,member_id) VALUES ('" + Workspace + "','" + Service + "','" + Member + "') ON CONFLICT DO NOTHING",
		} {
			if _, err := tx.Exec(ctx, q); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		pool.Close()
		return nil, err
	}
	return s, nil
}
func (s *Store) tx(ctx context.Context, f func(pgx.Tx) error) error {
	return pgx.BeginFunc(ctx, s.DB, f)
}

// 作用域仅来自 Scoped 校验过的 UUID，用户正文、问题和标识都单独绑定。
func (s *Store) scope() string {
	return ` r.workspace_id='` + s.ws + `' AND r.owner_id='` + s.member + `' AND r.service_id='` + s.service + `' AND ` + granted
}

const granted = ` EXISTS (SELECT 1 FROM service_grants g WHERE g.workspace_id=r.workspace_id AND g.service_id=r.service_id AND g.member_id=r.owner_id AND g.revoked_at IS NULL) `

var uuid = regexp.MustCompile(`^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)

func visible(err error) error {
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrMissing
	}
	return err
}
func (s *Store) Session(ctx context.Context) (string, error) {
	var id string
	err := s.DB.QueryRow(ctx, `INSERT INTO sessions(workspace_id,service_id,owner_id) SELECT workspace_id,service_id,member_id FROM service_grants WHERE workspace_id=$1 AND service_id=$2 AND member_id=$3 AND revoked_at IS NULL RETURNING id::text`, s.ws, s.service, s.member).Scan(&id)
	return id, visible(err)
}

// event 和状态变更使用同一个事务。序号只在提交后可见。
func (s *Store) event(ctx context.Context, tx pgx.Tx, id, kind string, payload any) error {
	_, err := tx.Exec(ctx, `WITH x AS (UPDATE runs SET last_seq=last_seq+1 WHERE workspace_id=$1 AND id=$2 RETURNING last_seq)
 INSERT INTO events(workspace_id,run_id,seq,event_type,payload) SELECT $1,$2,last_seq,$3,$4 FROM x`, s.ws, id, kind, encode(payload))
	return err
}

func (s *Store) Submit(ctx context.Context, i Input, key string) (string, bool, error) {
	if !uuid.MatchString(i.SessionID) || strings.TrimSpace(key) == "" || len(key) > 128 || strings.ContainsRune(key, 0) || s.normalize(&i) != nil {
		return "", false, ErrInput
	}
	var id string
	var created bool
	err := s.tx(ctx, func(tx pgx.Tx) error {
		var memory string
		err := tx.QueryRow(ctx, `SELECT coalesce(summary,'') FROM sessions r WHERE r.id=$1 AND `+s.scope(), i.SessionID).Scan(&memory)
		if err != nil {
			return visible(err)
		}
		if i.Mode == "off" {
			memory = ""
		}
		config := map[string]any{"case": i.Case, "mode": i.Mode, "memory": memory, "max_models": MaxModels, "max_tools": MaxTools, "input_limit": InputLimit}
		model, version := ModelName, Version
		if s.Profile != nil {
			config["profile"] = s.Profile
			model, version = s.Profile.Model, s.Profile.Version
		}
		err = tx.QueryRow(ctx, `INSERT INTO runs(workspace_id,session_id,service_id,owner_id,idempotency_key,request_hash,question,selected_trace_alias,window_start,window_end,model,prompt_version,config)
 VALUES ($1,$2,$3,$4,$5,$6,$7,NULLIF($8,''),$9,$10,$11,$12,$13)
 ON CONFLICT (workspace_id,owner_id,idempotency_key) DO NOTHING RETURNING id::text`,
			s.ws, i.SessionID, s.service, s.member, key, i.Digest(), i.Question, i.Selected, i.Start, i.End, model, version, encode(config)).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			var digest []byte
			if err := tx.QueryRow(ctx, `SELECT id::text,request_hash FROM runs r WHERE idempotency_key=$1 AND `+s.scope(), key).Scan(&id, &digest); err != nil {
				return visible(err)
			}
			if !bytes.Equal(digest, i.Digest()) {
				return ErrConflict
			}
			return nil
		}
		if err != nil {
			return err
		}
		if s.Admit != nil {
			if err := s.Admit(ctx, tx); err != nil {
				return err
			}
		}
		created = true
		return s.event(ctx, tx, id, "queued", map[string]string{"mode": i.Mode})
	})
	return id, created, err
}

func (s *Store) Get(ctx context.Context, id string) (r Run, err error) {
	if !uuid.MatchString(id) {
		return r, ErrMissing
	}
	// 同一个快照读取任务、调用、证据与最终报告，防止 UI 拼出分属两个时刻的状态。
	err = pgx.BeginTxFunc(ctx, s.DB, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		var report, profile []byte
		err := tx.QueryRow(ctx, `SELECT r.id::text,r.session_id::text,r.question,r.window_start,r.window_end,coalesce(r.selected_trace_alias,''),
    r.config->>'case',r.config->>'mode',r.config->>'memory',r.status,r.last_seq,r.lease_epoch,r.model,r.prompt_version,r.config->'report',r.config->'profile',coalesce(r.config->>'error','')
    FROM runs r WHERE id=$1 AND `+s.scope(), id).Scan(&r.ID, &r.SessionID, &r.Question, &r.Start, &r.End, &r.Selected, &r.Case, &r.Mode, &r.Memory, &r.Status, &r.Seq, &r.Epoch, &r.Model, &r.Version, &report, &profile, &r.Error)
		if err != nil {
			return visible(err)
		}
		if profile != nil {
			if err = json.Unmarshal(profile, &r.Profile); err != nil {
				return err
			}
		}
		if report != nil {
			if err = json.Unmarshal(report, &r.Report); err != nil {
				return err
			}
		}
		rows, err := tx.Query(ctx, `SELECT step_no,kind,name,status,call_id,lease_epoch,input_json,result_json,started_at,finished_at,cost::float8,currency FROM steps WHERE workspace_id=$1 AND run_id=$2 ORDER BY step_no`, s.ws, id)
		if err != nil {
			return err
		}
		r.Steps, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (Step, error) {
			var x Step
			err := row.Scan(&x.Number, &x.Kind, &x.Name, &x.Status, &x.CallID, &x.Epoch, &x.Input, &x.Result, &x.Started, &x.Finished, &x.Cost, &x.Currency)
			return x, err
		})
		if err != nil {
			return err
		}
		rows, err = tx.Query(ctx, `SELECT alias,coalesce(observed_at::text,''),CASE WHEN source='knowledge' THEN '' ELSE source_ref END,excerpt FROM evidence WHERE workspace_id=$1 AND run_id=$2 ORDER BY step_no,alias`, s.ws, id)
		if err != nil {
			return err
		}
		r.Evidence, err = pgx.CollectRows(rows, pgx.RowToStructByPos[phase1.Item])
		return err
	})
	return r, err
}

func (s *Store) Events(ctx context.Context, id string, after int64) ([]Event, string, error) {
	if !uuid.MatchString(id) {
		return nil, "", ErrMissing
	}
	// 一条 SQL 同时拿到终态与最新事件，避免读到终态却漏掉最后的事件。
	var status string
	var seq int64
	var batch []byte
	err := s.DB.QueryRow(ctx, `SELECT status,last_seq,coalesce((SELECT jsonb_agg(jsonb_build_object('seq',e.seq,'type',e.event_type,'data',e.payload) ORDER BY e.seq)
 FROM events e WHERE e.workspace_id=r.workspace_id AND e.run_id=r.id AND e.seq>$2),'[]'::jsonb) FROM runs r WHERE r.id=$1 AND `+s.scope(), id, after).Scan(&status, &seq, &batch)
	if err != nil {
		return nil, "", visible(err)
	}
	if after < 0 || after > seq {
		return nil, "", ErrConflict
	}
	var out []Event
	err = json.Unmarshal(batch, &out)
	return out, status, err
}

func (s *Store) Decide(ctx context.Context, id, decision, reason string, seq int64) error {
	if !uuid.MatchString(id) {
		return ErrMissing
	}
	if decision != "cancel" && decision != "resume" && decision != "abort" {
		return ErrInput
	}
	review := decision != "cancel"
	if review && (seq <= 0 || strings.TrimSpace(reason) == "" || len(reason) > 360) {
		return ErrInput
	}
	return s.tx(ctx, func(tx pgx.Tx) error {
		var status string
		var current int64
		err := tx.QueryRow(ctx, `SELECT status,last_seq FROM runs r WHERE r.id=$1 AND `+s.scope()+` FOR UPDATE`, id).Scan(&status, &current)
		if err != nil {
			return visible(err)
		}
		if review && (status != "waiting_review" || current != seq) {
			return ErrConflict
		}
		if (Run{Status: status}).Done() {
			return nil
		}
		next := "cancelled"
		if decision == "resume" {
			next = "queued"
		}
		if status == "running" {
			// 用户取消时保留 sent 审计痕迹。外部请求可能仍然产生费用。
			_, err = tx.Exec(ctx, `UPDATE steps s SET status='unknown',lease_epoch=r.lease_epoch,finished_at=clock_timestamp(),error_code='CANCELLED_IN_FLIGHT'
        FROM runs r WHERE r.workspace_id=s.workspace_id AND r.id=s.run_id AND r.id=$1 AND r.workspace_id=$2 AND s.status='sent' AND r.lease_until>clock_timestamp()`, id, s.ws)
			if err != nil {
				return err
			}
		}
		_, err = tx.Exec(ctx, `UPDATE runs SET status=$2,lease_owner=NULL,lease_until=NULL,available_at=clock_timestamp(),
        finished_at=CASE WHEN $2='cancelled' THEN clock_timestamp() END,config=config-'error' WHERE id=$1 AND workspace_id=$3`, id, next, s.ws)
		if err != nil {
			return err
		}
		// 复核原因留在任务审计记录里，SSE 只发状态和决定。
		if review {
			_, err = tx.Exec(ctx, `UPDATE runs SET config=jsonb_set(config,'{reviews}',coalesce(config->'reviews','[]'::jsonb)||jsonb_build_array(jsonb_build_object('seq',$2::bigint,'reason',$3::text,'decision',$4::text))) WHERE id=$1 AND workspace_id=$5`, id, current, reason, decision, s.ws)
			if err != nil {
				return err
			}
		}
		return s.event(ctx, tx, id, next, map[string]string{"decision": decision})
	})
}

func (s *Store) Feedback(ctx context.Context, id, rating, note string) error {
	if !uuid.MatchString(id) {
		return ErrMissing
	}
	if (rating != "useful" && rating != "unhelpful" && rating != "misleading") || len(note) > 600 {
		return ErrInput
	}
	_, err := s.Get(ctx, id)
	if err != nil {
		return err
	}
	update := "rating=EXCLUDED.rating,note=EXCLUDED.note,updated_at=clock_timestamp()"
	if s.Team {
		update += ",review=NULL,reviewed_by=NULL,reviewed_at=NULL"
	}
	tag, err := s.DB.Exec(ctx, `INSERT INTO feedback(workspace_id,run_id,owner_id,rating,note)
 SELECT workspace_id,id,owner_id,$2,$3 FROM runs r WHERE id=$1 AND status='succeeded' AND `+s.scope()+` ON CONFLICT (workspace_id,run_id) DO UPDATE SET `+update, id, rating, note)
	if err == nil && tag.RowsAffected() == 0 {
		return ErrConflict
	}
	return err
}

func (s *Store) Claim(ctx context.Context, owner string, ttl time.Duration) (Lease, error) {
	l := Lease{Owner: owner}
	err := s.tx(ctx, func(tx pgx.Tx) error {
		// 仅部署于独立练习库，claim_run 的 SKIP LOCKED 支持多个独立进程。
		filter := s.scope()
		if s.Team {
			filter = granted
		}
		err := tx.QueryRow(ctx, `SELECT r.id::text,r.lease_epoch,r.workspace_id::text,r.owner_id::text,r.service_id::text FROM claim_run($1,$2::bigint * interval '1 millisecond') r WHERE `+filter, owner, ttl.Milliseconds()).Scan(&l.ID, &l.Epoch, &l.Workspace, &l.Member, &l.Service)
		if err != nil {
			return err
		}
		bound, err := Scoped(s.DB, l.Workspace, l.Member, l.Service)
		if err != nil {
			return err
		}
		return bound.event(ctx, tx, l.ID, "running", map[string]int64{"lease_epoch": l.Epoch})
	})
	return l, err
}
