package governance

import (
	"context"
	"errors"
	"github.com/jackc/pgx/v5"
	"regexp"
	"strings"
	"tracepilot/phase6/auth"
)

var ErrQuota = errors.New("当前并发数或当日任务配额已达上限")
var patterns = []*regexp.Regexp{
	regexp.MustCompile(`(?i)\b(?:authorization|api[_-]?key|access[_-]?token|password|secret|cookie|token|bearer)\b["' ]*[:= ]+["' ]*(?:bearer\s+)?[^\s,;"}]+`),
	regexp.MustCompile(`\bsk-[A-Za-z0-9_-]{8,}`),
	regexp.MustCompile(`[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}`),
	regexp.MustCompile(`\b1[3-9]\d{9}\b`),
}

func Clean(s string) string {
	for _, p := range patterns {
		s = p.ReplaceAllString(s, "[已脱敏]")
	}
	return strings.ReplaceAll(s, "\x00", "")
}

// 在创建任务的事务里锁同一成员的额度行。只在首次插入时执行；冲突重放不再次扣减。
func Admit(u auth.User) func(context.Context, pgx.Tx) error {
	return func(ctx context.Context, tx pgx.Tx) error {
		var active, daily, capActive, capDaily int
		if err := tx.QueryRow(ctx, "select max_active,daily from accounts where workspace_id=$1 and member_id=$2 for update", u.Workspace, u.ID).Scan(&capActive, &capDaily); err != nil {
			return err
		}
		err := tx.QueryRow(ctx, `select count(*) filter(where status in ('running','queued')),count(*) filter(where created_at>=date_trunc('day',now(),'Asia/Shanghai')) from runs where workspace_id=$1 and owner_id=$2`, u.Workspace, u.ID).Scan(&active, &daily)
		if err != nil {
			return err
		}
		if active > capActive || daily > capDaily {
			return ErrQuota
		}
		return nil
	}
}
