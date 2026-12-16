// Package settle processes billing events without calling inference providers.
package settle

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const maxFailures = 8

var errStale = errors.New("settlement lease no longer valid")
var errInvariant = errors.New("settlement state inconsistent")

type lease struct {
	id, token, request string
	failures           int
}

// Run processes a single stream of short transactions per worker. A separate
// sweep deadline prevents a busy queue from starving old holds.
func Run(ctx context.Context, db *pgxpool.Pool) error {
	nextSweep := time.Now()
	for ctx.Err() == nil {
		var busy bool
		var err error
		if time.Now().After(nextSweep) {
			busy, err = sweep(ctx, db)
			nextSweep = time.Now().Add(time.Second)
		} else {
			busy, err = ProcessOne(ctx, db)
		}
		if ctx.Err() != nil {
			break
		}
		if busy && err == nil {
			continue
		}
		delay := 300 * time.Millisecond
		if err != nil {
			// Raw SQL and driver errors may include tenant data.
			slog.Warn("settlement operation failed, retry scheduled")
			delay = time.Second
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(delay):
		}
	}
	return nil
}

// ProcessOne consumes at most one event or inspects one expired hold. A true
// result indicates work was found, including events sent for manual review.
func ProcessOne(ctx context.Context, db *pgxpool.Pool) (bool, error) {
	work, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	event, err := claim(work, db)
	if errors.Is(err, pgx.ErrNoRows) {
		return sweep(work, db)
	}
	if err != nil {
		return false, err
	}
	err = apply(work, db, event)
	if err == nil || errors.Is(err, errStale) {
		return true, nil
	}
	// On shutdown leave the lease for another worker. A failed commit is
	// ambiguous, so even the retry path is fenced by token and live status.
	if ctx.Err() != nil {
		return true, err
	}
	retryCtx, stop := context.WithTimeout(ctx, 4*time.Second)
	defer stop()
	return true, errors.Join(err, retry(retryCtx, db, event))
}

// The single statement commits the lease before opening the money transaction.
// Reclaiming counts a lost worker as a failure, bounding crash loops as well.
func claim(ctx context.Context, db *pgxpool.Pool) (lease, error) {
	var e lease
	err := db.QueryRow(ctx, `WITH candidate AS (
  SELECT event_id FROM chy.outbox WHERE event_type='settle'
    AND ((status='ready' AND available_at<=now()) OR (status='leased' AND lease_until<=now()))
  ORDER BY CASE WHEN status='leased' THEN lease_until ELSE available_at END,event_id
  FOR UPDATE SKIP LOCKED LIMIT 1
 )
 UPDATE chy.outbox o SET status='leased',lease_token=gen_random_uuid(),lease_until=clock_timestamp()+interval '30 seconds',
   retry_count=o.retry_count+CASE WHEN o.status='leased' THEN 1 ELSE 0 END
 FROM candidate c WHERE o.event_id=c.event_id
 RETURNING o.event_id::text,o.lease_token::text,o.request_id::text,o.retry_count`).Scan(&e.id, &e.token, &e.request, &e.failures)
	return e, err
}

func retry(ctx context.Context, db *pgxpool.Pool, e lease) error {
	// Only an exhausted pending request enters review. Never overwrite a
	// concurrent release, manual correction or successful settlement.
	_, err := db.Exec(ctx, `WITH failed AS (
  UPDATE chy.outbox SET retry_count=retry_count+1,lease_token=NULL,lease_until=NULL,
   last_error_code='settlement_failed',
   available_at=clock_timestamp()+make_interval(secs=>(1 << least(retry_count,7))),
   status=CASE WHEN retry_count+1 >= $3 THEN 'dead' ELSE 'ready' END,
   processed_at=CASE WHEN retry_count+1 >= $3 THEN clock_timestamp() END
  WHERE event_id=$1 AND lease_token=$2 AND status='leased' AND lease_until>clock_timestamp()
  RETURNING request_id,status
 )
 UPDATE chy.requests r SET settlement_status='review',error_code='settlement_failed'
 FROM failed f WHERE f.status='dead' AND r.request_id=f.request_id AND r.settlement_status='pending'`, e.id, e.token, maxFailures)
	return err
}

type reservation struct {
	tenant, project, id, status, state string
	amount                             int64
}

const fields = `tenant_id::text,project_id::text,request_id::text,status,settlement_status,reserved_micro`

func (r *reservation) scan(row pgx.Row) error {
	return row.Scan(&r.tenant, &r.project, &r.id, &r.status, &r.state, &r.amount)
}

func apply(ctx context.Context, db *pgxpool.Pool, e lease) error {
	tx, err := db.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	var locked bool
	err = tx.QueryRow(ctx, `SELECT true FROM chy.outbox
  WHERE event_id=$1 AND lease_token=$2 AND request_id=$3 AND event_type='settle'
  AND status='leased' AND lease_until>clock_timestamp() FOR UPDATE`, e.id, e.token, e.request).Scan(&locked)
	if errors.Is(err, pgx.ErrNoRows) {
		return errStale
	}
	if err != nil {
		return err
	}
	var r reservation
	if err = r.scan(tx.QueryRow(ctx, `SELECT `+fields+` FROM chy.requests WHERE request_id=$1 FOR UPDATE`, e.request)); err != nil {
		return err
	}
	var reason string
	switch r.state {
	case "settled", "released": // previous completion, ACK only
	case "review":
		reason = "already_in_review"
	case "pending":
		var amount *int64
		if e.failures >= maxFailures {
			reason = "lost_worker_limit"
		} else {
			// Use the immutable price pinned by the original request. Check the
			// unrounded numerator first, so even a very large quote cannot overflow.
			err = tx.QueryRow(ctx, `SELECT CASE WHEN
    u.input_tokens::numeric*p.input_per_million_micro + u.output_tokens::numeric*p.output_per_million_micro
       <= r.reserved_micro::numeric*1000000
    THEN chy.quote_micro(u.input_tokens,u.output_tokens,p.input_per_million_micro,p.output_per_million_micro) END
    FROM chy.requests r JOIN chy.prices p ON (r.model_id,r.price_id)=(p.model_id,p.price_id)
    JOIN chy.usage_records u ON u.request_id=r.request_id
    WHERE r.request_id=$1 AND r.tenant_id=$2 AND r.project_id=$3`, r.id, r.tenant, r.project).Scan(&amount)
			switch {
			case errors.Is(err, pgx.ErrNoRows):
				reason = "missing_usage_or_price"
			case err != nil:
				return err
			case amount == nil:
				reason = "quote_exceeds_hold"
			}
		}
		if reason != "" {
			if err = review(ctx, tx, r, reason); err != nil {
				return err
			}
		} else if err = post(ctx, tx, r, *amount, "settled"); err != nil {
			return err
		}
	default:
		// No provider call or release is safe while the request is still open.
		return errInvariant
	}
	state := "done"
	if reason != "" {
		state = "dead"
	}
	tag, err := tx.Exec(ctx, `UPDATE chy.outbox SET status=$3,processed_at=clock_timestamp(),lease_token=NULL,
   lease_until=NULL,last_error_code=nullif($4,'') WHERE event_id=$1 AND lease_token=$2
   AND status='leased' AND lease_until>clock_timestamp()`, e.id, e.token, state, reason)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return errStale
	}
	return tx.Commit(ctx)
}

// post runs under a request row lock. A guarded UPDATE locks the wallet;
// the request, ledger, wallet and acknowledgement commit or roll back together.
func post(ctx context.Context, tx pgx.Tx, r reservation, amount int64, target string) error {
	if amount < 0 || amount > r.amount {
		return errInvariant
	}
	tag, err := tx.Exec(ctx, `UPDATE chy.wallets SET held_micro=held_micro-$3,balance_micro=balance_micro-$4,
  updated_at=clock_timestamp() WHERE tenant_id=$1 AND project_id=$2 AND held_micro>=$3 AND balance_micro>=$4`, r.tenant, r.project, r.amount, amount)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return errInvariant
	}
	if amount > 0 {
		_, err = tx.Exec(ctx, `INSERT INTO chy.ledger(tenant_id,project_id,request_id,kind,delta_micro)
   VALUES($1,$2,$3,'charge',$4)`, r.tenant, r.project, r.id, -amount)
		if err != nil {
			return err
		}
	}
	tag, err = tx.Exec(ctx, `UPDATE chy.requests SET settlement_status=$3,charged_micro=$4,
   status=CASE WHEN $3='released' THEN 'failed' ELSE status END,
   error_code=CASE WHEN $3='released' THEN 'expired_before_dispatch' ELSE error_code END,
   finished_at=coalesce(finished_at,clock_timestamp())
   WHERE request_id=$1 AND settlement_status=$2 AND charged_micro IS NULL`, r.id, r.state, target, amount)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return errInvariant
	}
	return nil
}

func review(ctx context.Context, tx pgx.Tx, r reservation, code string) error {
	tag, err := tx.Exec(ctx, `UPDATE chy.requests SET settlement_status='review',error_code=$3,
   status=CASE WHEN status IN ('reserved','running') THEN 'unknown' ELSE status END,
   finished_at=coalesce(finished_at,clock_timestamp())
   WHERE request_id=$1 AND settlement_status=$2 AND charged_micro IS NULL`, r.id, r.state, code)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return errInvariant
	}
	return nil
}

// An expiry is not evidence of zero cost. Only a still-reserved request
// without an attempt can be safely released, under the same lock as dispatch.
func sweep(parent context.Context, db *pgxpool.Pool) (bool, error) {
	ctx, cancel := context.WithTimeout(parent, 8*time.Second)
	defer cancel()
	tx, err := db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		return false, err
	}
	defer tx.Rollback(ctx)
	var r reservation
	err = r.scan(tx.QueryRow(ctx, `SELECT `+fields+` FROM chy.requests WHERE settlement_status='held' AND hold_until<=now()
  ORDER BY hold_until,request_id FOR UPDATE SKIP LOCKED LIMIT 1`))
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	var attempted bool
	err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM chy.attempts WHERE request_id=$1)`, r.id).Scan(&attempted)
	if err != nil {
		return true, err
	}
	if !attempted && r.status == "reserved" {
		err = post(ctx, tx, r, 0, "released")
	} else {
		err = review(ctx, tx, r, "hold_expired")
		if err == nil && attempted {
			_, err = tx.Exec(ctx, `UPDATE chy.attempts SET status='unknown',finished_at=clock_timestamp(),error_code='hold_expired'
     WHERE request_id=$1 AND status='running'`, r.id)
		}
	}
	if err != nil {
		return true, err
	}
	return true, tx.Commit(ctx)
}
