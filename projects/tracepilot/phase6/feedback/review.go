package feedback

import (
	"context"
	"errors"
	"github.com/jackc/pgx/v5/pgxpool"
	"tracepilot/phase6/access"
	"tracepilot/phase6/auth"
)

type Input struct {
	ID     string `json:"run_id"`
	Rating string `json:"rating"`
	Note   string `json:"note"`
	Review string `json:"review"`
}

func Review(ctx context.Context, db *pgxpool.Pool, u auth.User, svc string, v Input) error {
	if !u.Admin() || v.Review != "accepted" && v.Review != "rejected" {
		return access.Denied
	}
	tag, err := db.Exec(ctx, `update feedback f set review=$4,reviewed_by=$5,reviewed_at=now() from runs r where (f.workspace_id,f.run_id)=(r.workspace_id,r.id) and f.workspace_id=$1 and r.service_id=$2 and r.id=$3 and f.review is null`, u.Workspace, svc, v.ID, v.Review, u.ID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() != 1 {
		return errors.New("反馈已处理或不可见")
	}
	return nil
}
