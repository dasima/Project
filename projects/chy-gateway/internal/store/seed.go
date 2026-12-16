package store

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// These public fixtures belong exclusively to the isolated mock environment.
const (
	DevTenantID           = "10000000-0000-4000-8000-000000000001"
	DevUserID             = "10000000-0000-4000-8000-000000000002"
	DevProjectID          = "10000000-0000-4000-8000-000000000003"
	DevKeyID              = "10000000-0000-4000-8000-000000000004"
	DevSubject            = "local|owner"
	DevAPIKey             = "chy_local_only_demo_key"
	DevAdminToken         = "local-admin-token"
	DevFinanceToken       = "local-finance-token"
	DevHMACKey            = "local-only-not-for-production-32bytes"
	DevCreditMicro  int64 = 100_000_000
)

// Seed runs after the local mock catalog is installed. Existing balances,
// disabled identities and revoked keys must not be reset on a restart.
func Seed(ctx context.Context, db *pgxpool.Pool, hmacKey []byte) error {
	if len(hmacKey) < 32 {
		return errors.New("seed: invalid development HMAC key")
	}
	hash := hmac.New(sha256.New, hmacKey)
	hash.Write([]byte(DevAPIKey))
	digest := hash.Sum(nil)
	return catalogTx(ctx, db, func(tx pgx.Tx) error {
		var local bool
		err := tx.QueryRow(ctx, `SELECT EXISTS(
    SELECT 1 FROM chy.models m JOIN chy.routes r USING(model_id) JOIN chy.channels c USING(channel_id)
    WHERE m.model_id='chy-mock' AND m.enabled AND r.enabled AND c.enabled
    AND c.name='local-mock' AND c.endpoint_ref='mock' AND c.allowed_regions=ARRAY['DEMO']::text[]
    AND c.resale_allowed AND c.valid_until>now()
   ) AND NOT EXISTS(SELECT 1 FROM chy.channels WHERE enabled AND endpoint_ref<>'mock')`).Scan(&local)
		if err != nil {
			return err
		}
		if !local {
			return errors.New("seed: requires an isolated local mock catalog")
		}
		steps := []struct {
			sql  string
			args []any
		}{
			{`INSERT INTO chy.tenants(tenant_id,name) VALUES($1,'Local demo') ON CONFLICT(tenant_id) DO NOTHING`, []any{DevTenantID}},
			{`INSERT INTO chy.users(user_id,subject) VALUES($1,$2) ON CONFLICT(user_id) DO NOTHING`, []any{DevUserID, DevSubject}},
			{`INSERT INTO chy.memberships(tenant_id,user_id,role) VALUES($1,$2,'owner') ON CONFLICT DO NOTHING`, []any{DevTenantID, DevUserID}},
			{`INSERT INTO chy.projects(tenant_id,project_id,name) VALUES($1,$2,'Local demo') ON CONFLICT(project_id) DO NOTHING`, []any{DevTenantID, DevProjectID}},
			{`INSERT INTO chy.wallets(tenant_id,project_id) VALUES($1,$2) ON CONFLICT(project_id) DO NOTHING`, []any{DevTenantID, DevProjectID}},
			{`INSERT INTO chy.project_models(tenant_id,project_id,model_id,enabled)
      SELECT DISTINCT $1::uuid,$2::uuid,m.model_id,true FROM chy.models m
      JOIN chy.routes r USING(model_id) JOIN chy.channels c USING(channel_id)
      WHERE m.enabled AND r.enabled AND c.enabled AND c.name='local-mock'
      AND c.endpoint_ref='mock' AND c.allowed_regions=ARRAY['DEMO']::text[]
      AND c.resale_allowed AND c.valid_until>now()
      ON CONFLICT DO NOTHING`, []any{DevTenantID, DevProjectID}},
			{`INSERT INTO chy.api_keys(tenant_id,project_id,key_id,name,prefix,key_hash) VALUES($1,$2,$3,'local-demo',$4,$5)
      ON CONFLICT(key_id) DO NOTHING`, []any{DevTenantID, DevProjectID, DevKeyID, DevAPIKey[:12], digest}},
		}
		for _, step := range steps {
			if _, err = tx.Exec(ctx, step.sql, step.args...); err != nil {
				return err
			}
		}
		var matches bool
		err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM chy.users u
    JOIN chy.memberships m USING(user_id) JOIN chy.api_keys k USING(tenant_id)
    WHERE u.user_id=$1 AND u.subject=$2 AND m.tenant_id=$3 AND m.role='owner'
    AND k.project_id=$4 AND k.key_id=$5 AND k.key_hash=$6 AND k.hash_version=1)
    AND NOT EXISTS(SELECT 1 FROM chy.project_models pm WHERE pm.project_id=$4 AND pm.enabled
      AND NOT EXISTS(SELECT 1 FROM chy.routes r JOIN chy.channels c USING(channel_id)
        WHERE r.model_id=pm.model_id AND c.name='local-mock' AND c.endpoint_ref='mock'))`,
			DevUserID, DevSubject, DevTenantID, DevProjectID, DevKeyID, digest).Scan(&matches)
		if err != nil {
			return err
		}
		if !matches {
			return errors.New("seed: existing fixture identity or HMAC key differs")
		}
		const reference = "local-seed-" + DevProjectID
		tag, err := tx.Exec(ctx, `INSERT INTO chy.ledger(tenant_id,project_id,kind,delta_micro,external_ref)
   VALUES($1,$2,'credit',$3,$4) ON CONFLICT(external_ref) DO NOTHING`, DevTenantID, DevProjectID, DevCreditMicro, reference)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM chy.ledger
     WHERE tenant_id=$1 AND project_id=$2 AND kind='credit' AND delta_micro=$3 AND external_ref=$4)`,
				DevTenantID, DevProjectID, DevCreditMicro, reference).Scan(&matches)
			if err != nil {
				return err
			}
			if !matches {
				return errors.New("seed: conflicting demo credit reference")
			}
			return nil
		}
		tag, err = tx.Exec(ctx, `UPDATE chy.wallets SET balance_micro=balance_micro+$3,updated_at=now()
   WHERE tenant_id=$1 AND project_id=$2`, DevTenantID, DevProjectID, DevCreditMicro)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != 1 {
			return errors.New("seed: demo wallet missing")
		}
		_, err = tx.Exec(ctx, `INSERT INTO chy.audit_log(tenant_id,project_id,actor_ref,action,resource_ref,result)
    VALUES($1,$2,'service:local-seed','ledger.credit',$3,'success')`, DevTenantID, DevProjectID, reference)
		return err
	})
}
