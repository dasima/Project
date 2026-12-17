package benchmark

import (
	"context"
	"errors"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type store struct {
	db                  *pgxpool.Pool
	ws, service, member string
}

func Migrate(ctx context.Context, db *pgxpool.Pool) error {
	_, err := db.Exec(ctx, `SELECT pg_advisory_xact_lock(7548318);
 CREATE INDEX IF NOT EXISTS eval_recent ON tracepilot.eval_batches(workspace_id,created_at DESC);
 CREATE INDEX IF NOT EXISTS eval_service_batch ON tracepilot.eval_results(workspace_id,service_id,batch_id);
 CREATE TABLE IF NOT EXISTS tracepilot.eval_review_log (
    workspace_id uuid NOT NULL, batch_id uuid NOT NULL, case_id uuid NOT NULL,
    variant text NOT NULL CHECK (variant IN ('A','B','C')), reviewer uuid NOT NULL,
    decision text NOT NULL CHECK (decision IN ('accept','reject')), note text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY(workspace_id,batch_id,case_id) REFERENCES tracepilot.eval_results ON DELETE CASCADE,
    FOREIGN KEY(workspace_id,reviewer) REFERENCES tracepilot.members
 )`)
	return err
}

const granted = `EXISTS(SELECT 1 FROM tracepilot.service_grants g WHERE g.workspace_id=$1 AND g.service_id=$2 AND g.member_id=$3 AND g.revoked_at IS NULL)`

func (s store) check(ctx context.Context, tx pgx.Tx) error {
	var ok bool
	return tx.QueryRow(ctx, `SELECT true FROM tracepilot.service_grants WHERE workspace_id=$1 AND service_id=$2 AND member_id=$3 AND revoked_at IS NULL FOR SHARE`, s.ws, s.service, s.member).Scan(&ok)
}

func (s store) save(ctx context.Context, b *Batch) error {
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if err := s.check(ctx, tx); err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `INSERT INTO tracepilot.eval_batches(workspace_id,owner_id,config)
    VALUES($1,$2,$3) RETURNING id::text,created_at`, s.ws, s.member, raw(b.Meta)).Scan(&b.ID, &b.Created); err != nil {
			return err
		}
		byKey := map[string]map[string]Result{}
		for _, r := range b.Results {
			if byKey[r.Key] == nil {
				byKey[r.Key] = map[string]Result{}
			}
			byKey[r.Key][r.Variant] = r
		}
		for _, c := range Cases() {
			group := byKey[c.Input.Key]
			if len(group) == 0 {
				continue
			}
			var caseID string
			// 已有版本只允许复用原样本。输入或标注变化必须升级 DatasetVersion。
			err := tx.QueryRow(ctx, `INSERT INTO tracepilot.eval_cases AS old(workspace_id,service_id,case_key,version,split,input_json,expected_json)
        VALUES ($1,$2,$3,$4,$5,$6,$7)
        ON CONFLICT(workspace_id,service_id,case_key,version) DO UPDATE SET split=excluded.split
        WHERE old.input_json=excluded.input_json AND old.expected_json=excluded.expected_json AND old.split=excluded.split RETURNING id::text`,
				s.ws, s.service, c.Input.Key, DatasetVersion, c.Input.Split, raw(c.Input), raw(c.Gold)).Scan(&caseID)
			if err != nil {
				return err
			}
			all := true
			var errors []string
			for _, v := range b.Meta.Variant {
				r := group[string(v)]
				all = all && r.Passed
				if r.Error != "" {
					errors = append(errors, r.Variant+"/"+r.Error)
				}
			}
			if _, err = tx.Exec(ctx, `INSERT INTO tracepilot.eval_results(workspace_id,service_id,batch_id,case_id,passed,metrics,error_code) VALUES($1,$2,$3,$4,$5,$6,NULLIF($7,''))`, s.ws, s.service, b.ID, caseID, all, raw(group), strings.Join(errors, ",")); err != nil {
				return err
			}
		}
		return nil
	})
}

type BatchInfo struct {
	ID      string    `json:"id"`
	Created time.Time `json:"created"`
	Meta    Meta      `json:"config"`
}

func (s store) list(ctx context.Context) ([]BatchInfo, error) {
	rows, err := s.db.Query(ctx, `SELECT b.id::text,b.created_at,b.config FROM tracepilot.eval_batches b
 WHERE b.workspace_id=$1 AND EXISTS(SELECT 1 FROM tracepilot.eval_results r
 WHERE r.workspace_id=b.workspace_id AND r.batch_id=b.id AND r.service_id=$2)
 AND `+granted+` AND b.config->>'rubric' IS NOT NULL ORDER BY b.created_at DESC LIMIT 60`, s.ws, s.service, s.member)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[BatchInfo])
}
func (s store) load(ctx context.Context, id string) (Batch, error) {
	var b Batch
	rows, err := s.db.Query(ctx, `SELECT b.id::text,b.created_at,b.config,r.metrics FROM tracepilot.eval_batches b
 JOIN tracepilot.eval_results r ON (b.workspace_id,b.id)=(r.workspace_id,r.batch_id)
 JOIN tracepilot.eval_cases c ON (c.workspace_id,c.service_id,c.id)=(r.workspace_id,r.service_id,r.case_id)
 WHERE b.workspace_id=$1 AND r.service_id=$2 AND `+granted+` AND b.id::text=$4 AND b.config->>'rubric' IS NOT NULL ORDER BY c.case_key`, s.ws, s.service, s.member, id)
	if err != nil {
		return b, err
	}
	defer rows.Close()
	for rows.Next() {
		var group map[string]Result
		if err := rows.Scan(&b.ID, &b.Created, &b.Meta, &group); err != nil {
			return b, err
		}
		for _, v := range b.Meta.Variant {
			r, ok := group[string(v)]
			if !ok {
				return b, errors.New("评测记录不完整")
			}
			b.Results = append(b.Results, r)
		}
	}
	if err = rows.Err(); err != nil {
		return b, err
	}
	if b.ID == "" {
		return b, pgx.ErrNoRows
	}
	b.Aggregate()
	return b, nil
}
func (s store) review(ctx context.Context, id string, v Review) error {
	v.Note = strings.TrimSpace(v.Note)
	if (v.Decision != "accept" && v.Decision != "reject") || v.Note == "" || len([]rune(v.Note)) > 300 || strings.ContainsRune(v.Note, 0) || len(v.Variant) != 1 || !strings.Contains("ABC", v.Variant) {
		return ErrInvalid
	}
	v.Reviewer = s.member
	v.At = time.Now().UTC()
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if err := s.check(ctx, tx); err != nil {
			return err
		}
		var cid string
		err := tx.QueryRow(ctx, `UPDATE tracepilot.eval_results r
   SET metrics=jsonb_set(r.metrics,ARRAY[$5::text,'review'],$6::jsonb),review_note=$7
   FROM tracepilot.eval_cases c WHERE r.workspace_id=$1 AND r.service_id=$2 AND r.batch_id::text=$3
   AND (r.workspace_id,r.service_id,r.case_id)=(c.workspace_id,c.service_id,c.id) AND c.case_key=$4
   AND r.metrics->$5::text->'report' IS NOT NULL RETURNING r.case_id::text`, s.ws, s.service, id, v.Key, v.Variant, raw(v), v.Note).Scan(&cid)
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `INSERT INTO tracepilot.eval_review_log(workspace_id,batch_id,case_id,variant,reviewer,decision,note,created_at)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, s.ws, id, cid, v.Variant, s.member, v.Decision, v.Note, v.At)
		return err
	})
}
