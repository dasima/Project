package inference

import (
	"context"
	"crypto/hmac"
	"errors"
	"time"

	"chy/gateway/internal/provider"
	"chy/gateway/internal/request"
	"github.com/jackc/pgx/v5"
)

type call struct {
	identity
	route
	id, idem, protocol, beta string
	input                    request.Input
}

func (s *Server) requestHash(c call) []byte {
	return digest(s.HMACKey, append([]byte(c.protocol+"\x00"+c.beta+"\x00"), c.input.Canonical...))
}

// A circuit can open between the first attempt and a duplicate request.
// Preserve the original 409 and request ID without creating another hold.
func lookupDuplicate(ctx context.Context, db interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, c call, hash []byte) (string, fault) {
	var prev []byte
	var original string
	err := db.QueryRow(ctx, `SELECT request_id::text,request_hash FROM chy.requests
   WHERE tenant_id=$1 AND project_id=$2 AND idempotency_key=$3`, c.tenant, c.project, c.idem).Scan(&original, &prev)
	if err != nil {
		return c.id, busy
	}
	if hmac.Equal(hash, prev) {
		return original, fault{409, "duplicate_request", "请求已受理，请查询原请求。"}
	}
	return original, fault{409, "idempotency_conflict", "幂等键已绑定其他请求参数。"}
}

// Commit the idempotency claim and the conditional hold as one unit. A
// duplicate waits for the winner and reads its ID in the next statement.
func (s *Server) reserve(ctx context.Context, c call) (string, fault) {
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return c.id, busy
	}
	defer tx.Rollback(ctx)
	hash := s.requestHash(c)
	var amount int64
	err = tx.QueryRow(ctx, `INSERT INTO chy.requests(request_id,tenant_id,project_id,key_id,model_id,price_id,idempotency_key,
 request_hash,stream,reserved_micro,hold_until)
 VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,chy.quote_micro($10,$11,$12,$13),now()+interval '5 minutes')
 ON CONFLICT(project_id,idempotency_key) DO NOTHING RETURNING reserved_micro`,
		c.id, c.tenant, c.project, c.key, c.model, c.price, c.idem, hash, c.input.Stream, c.input.Estimate, c.input.MaxTokens, c.sellIn, c.sellOut).Scan(&amount)
	if errors.Is(err, pgx.ErrNoRows) {
		return lookupDuplicate(ctx, tx, c, hash)
	}
	if err != nil {
		return c.id, busy
	}
	tag, err := tx.Exec(ctx, `UPDATE chy.wallets SET held_micro=held_micro+$3,updated_at=clock_timestamp()
 WHERE tenant_id=$1 AND project_id=$2 AND available_micro>=$3`, c.tenant, c.project, amount)
	if err != nil {
		return c.id, busy
	}
	if tag.RowsAffected() != 1 {
		return c.id, noFunds
	}
	if tx.Commit(ctx) != nil {
		return c.id, busy
	}
	return c.id, fault{}
}

// One atomic statement fences the expiry sweeper. If commit is ambiguous we
// never dispatch. Expired untouched reservations are recovered by the worker.
func (s *Server) beginAttempt(ctx context.Context, c call) error {
	tag, err := s.DB.Exec(ctx, `WITH started AS (
 UPDATE chy.requests q SET status='running',started_at=clock_timestamp()
 WHERE q.request_id=$1 AND q.tenant_id=$2 AND q.project_id=$3 AND q.status='reserved'
 AND q.settlement_status='held' AND q.hold_until>now()
 AND EXISTS (SELECT 1 FROM chy.routes r JOIN chy.channels ch USING(channel_id)
 JOIN chy.models m USING(model_id) JOIN chy.project_models pm USING(model_id)
 JOIN chy.projects p USING(tenant_id,project_id) JOIN chy.tenants t USING(tenant_id)
 JOIN chy.api_keys k USING(tenant_id,project_id)
 WHERE r.route_id=$4 AND r.model_id=q.model_id AND r.enabled AND ch.enabled AND ch.resale_allowed
 AND ch.valid_until>now() AND $5=ANY(ch.allowed_regions) AND pm.enabled AND m.enabled
 AND pm.project_id=q.project_id AND pm.tenant_id=q.tenant_id AND k.key_id=q.key_id
 AND k.status='active' AND (k.expires_at IS NULL OR k.expires_at>now())
 AND p.status='active' AND t.status='active')
 RETURNING request_id,model_id)
 INSERT INTO chy.attempts(request_id,attempt_no,model_id,route_id) SELECT request_id,1,model_id,$4 FROM started`, c.id, c.tenant, c.project, c.route.id, c.region)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return errors.New("dispatch not authorized")
	}
	return nil
}

type outcome struct {
	status, state, result string
	problem               fault
}

func classify(err error, u provider.Usage, count bool) outcome {
	if err == nil && (u.Known || count) {
		return outcome{"succeeded", "pending", "success", fault{}}
	}
	o := outcome{"unknown", "review", "unknown", busy}
	var he *provider.HTTPError
	switch {
	case errors.Is(err, context.Canceled):
		o.status = "cancelled"
		o.result = "cancelled"
	case errors.Is(err, context.DeadlineExceeded):
		o.problem = timeout
	case errors.Is(err, provider.ErrInvalidRequest), errors.Is(err, provider.ErrUnavailable),
		errors.As(err, &he) && he.Status >= 400 && he.Status < 500 && he.Status != 408:
		o.status = "failed"
		o.state = "released"
		o.result = "rejected"
		if errors.Is(err, provider.ErrInvalidRequest) || (he != nil && (he.Status == 400 || he.Status == 422)) {
			o.problem = bad
		}
	}
	if u.Known {
		o.state = "pending"
	}
	return o
}

// Use a separate deadline so client disconnects cannot cancel the accounting
// transaction. No prompt, output, or provider error body is persisted.
func (s *Server) finish(c call, u provider.Usage, o outcome, first *time.Time, reference string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	tx, err := s.DB.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var amount int64
	err = tx.QueryRow(ctx, `UPDATE chy.requests SET status=$4,settlement_status=$5,
 charged_micro=CASE WHEN $5='released' THEN 0::bigint END,first_token_at=$6,finished_at=clock_timestamp(),error_code=nullif($7,'')
 WHERE request_id=$1 AND tenant_id=$2 AND project_id=$3 AND status='running' AND settlement_status='held'
 RETURNING reserved_micro`, c.id, c.tenant, c.project, o.status, o.state, first, o.problem.code).Scan(&amount)
	if err != nil {
		return err
	}
	var in, out *int64
	if u.Known {
		in = &u.Input
		out = &u.Output
	}
	tag, err := tx.Exec(ctx, `UPDATE chy.attempts SET status=$2,finished_at=clock_timestamp(),input_tokens=$3,output_tokens=$4,
 cost_micro=CASE WHEN $5 THEN 0 ELSE chy.quote_micro($3,$4,$6,$7) END,error_code=nullif($8,''),provider_request_id=nullif($9,'')
 WHERE request_id=$1 AND attempt_no=1 AND status='running'`, c.id, o.status, in, out, o.state == "released", c.buyIn, c.buyOut, o.problem.code, reference)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return errors.New("attempt missing")
	}
	switch o.state {
	case "pending":
		if _, err = tx.Exec(ctx, `INSERT INTO chy.usage_records(request_id,attempt_no,input_tokens,output_tokens) VALUES($1,1,$2,$3)`, c.id, u.Input, u.Output); err != nil {
			return err
		}
		if _, err = tx.Exec(ctx, `INSERT INTO chy.outbox(request_id,event_type) VALUES ($1,'settle')`, c.id); err != nil {
			return err
		}
	case "released":
		tag, err = tx.Exec(ctx, `UPDATE chy.wallets SET held_micro=held_micro-$3,updated_at=clock_timestamp()
    WHERE tenant_id=$1 AND project_id=$2 AND held_micro>=$3`, c.tenant, c.project, amount)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return errors.New("hold missing")
		}
	}
	return tx.Commit(ctx)
}
