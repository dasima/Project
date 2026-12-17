package access

import (
	"context"
	"errors"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"tracepilot/phase6/auth"
)

var Denied = errors.New("账号未获此服务或操作的授权")

type Service struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Connector string `json:"connector"`
}

func Services(ctx context.Context, db *pgxpool.Pool, u auth.User) ([]Service, error) {
	rows, err := db.Query(ctx, `select s.id::text,s.name,s.connector_ref from services s join service_grants g on g.workspace_id=s.workspace_id and g.service_id=s.id where s.workspace_id=$1 and g.member_id=$2 and g.revoked_at is null order by s.name desc`, u.Workspace, u.ID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[Service])
}
func Check(ctx context.Context, db *pgxpool.Pool, u auth.User, id string) (Service, error) {
	services, err := Services(ctx, db, u)
	if err != nil {
		return Service{}, err
	}
	for _, s := range services {
		if s.ID == id || s.Name == id {
			return s, nil
		}
	}
	return Service{}, Denied
}

type Change struct {
	Member  string `json:"member_id"`
	Service string `json:"service_id"`
	Allow   bool   `json:"allow"`
	Active  int    `json:"max_active"`
	Daily   int    `json:"daily"`
}

func ChangeAccess(ctx context.Context, db *pgxpool.Pool, u auth.User, c Change) error {
	if !u.Admin() || c.Member == u.ID && c.Service != "" && !c.Allow {
		return Denied
	}
	return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		var action string
		if c.Service != "" {
			action = "grant"
			if !c.Allow {
				action = "revoke"
			}
			_, err := tx.Exec(ctx, `insert into service_grants values ($1,$2,$3,case when $4 then null else now() end)
        on conflict (workspace_id,service_id,member_id) do update set revoked_at=excluded.revoked_at`, u.Workspace, c.Service, c.Member, c.Allow)
			if err != nil {
				return err
			}
			if !c.Allow {
				_, err = tx.Exec(ctx, `with retired as (update runs set status='cancelled',lease_owner=null,lease_until=null,finished_at=now(),last_seq=last_seq+1
              where workspace_id=$1 and service_id=$2 and owner_id=$3 and status in ('queued','running','waiting_review')
              returning workspace_id,id,last_seq)
              insert into events(workspace_id,run_id,seq,event_type) select workspace_id,id,last_seq,'cancelled' from retired`, u.Workspace, c.Service, c.Member)
				if err != nil {
					return err
				}
			}
		} else {
			action = "quota"
			tag, err := tx.Exec(ctx, `update accounts set max_active=$3,daily=$4 where workspace_id=$1 and member_id=$2`, u.Workspace, c.Member, c.Active, c.Daily)
			if err != nil || tag.RowsAffected() != 1 {
				return Denied
			}
		}
		_, err := tx.Exec(ctx, "insert into audit_log(workspace_id,actor,action,subject) values($1,$2,$3,$4)", u.Workspace, u.ID, action, c.Member+"/"+c.Service)
		return err
	})
}
