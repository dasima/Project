package control

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
)

type ledgerEntry struct {
	ID       string    `json:"ledger_id"`
	Project  string    `json:"project_id"`
	Request  *string   `json:"request_id"`
	Kind     string    `json:"kind"`
	Delta    int64     `json:"delta_micro"`
	Currency string    `json:"currency"`
	Created  time.Time `json:"created_at"`
}

func (l ledgerEntry) anchor() (time.Time, string) { return l.Created, l.ID }

func (s *Server) listLedger(a *session) (int, any, error) {
	from, to, err := interval(a.r)
	if err != nil {
		return 0, nil, err
	}
	p, err := s.pagination(a)
	if err != nil {
		return 0, nil, err
	}
	rows, err := a.tx.Query(a.ctx, `SELECT ledger_id::text,project_id::text,request_id::text,kind,delta_micro,'CNY',created_at
   FROM chy.ledger WHERE tenant_id=$1 AND project_id=$2 AND created_at>=$3 AND created_at<$4
   AND ($5::timestamptz IS NULL OR (created_at,ledger_id)<($5,$6::uuid))
   ORDER BY created_at DESC,ledger_id DESC LIMIT $7`, a.tenant, a.project, from, to, p.before, p.id, p.size+1)
	if err != nil {
		return 0, nil, err
	}
	return page[ledgerEntry](s, p, rows)
}

func (s *Server) getUsage(a *session) (int, any, error) {
	from, to, err := interval(a.r)
	if err != nil {
		return 0, nil, err
	}
	var requests, settled, records, prompt, completion, charged int64
	// Sum in numeric before checking the JSON integer boundary; no join to
	// attempts, which would multiply counts when a provider has been retried.
	err = a.tx.QueryRow(a.ctx, `SELECT count(*),count(*) FILTER (WHERE r.settlement_status='settled'),
   count(u.request_id),
   least(coalesce(sum(u.input_tokens),0),$5::numeric)::bigint,
   least(coalesce(sum(u.output_tokens),0),$5::numeric)::bigint,
   least(coalesce(sum(r.charged_micro) FILTER (WHERE r.settlement_status='settled'),0),$5::numeric)::bigint
   FROM chy.requests r LEFT JOIN chy.usage_records u ON u.request_id=r.request_id AND r.settlement_status='settled'
   WHERE r.tenant_id=$1 AND r.project_id=$2 AND r.created_at>=$3 AND r.created_at<$4`,
		a.tenant, a.project, from, to, maxSafe+1).Scan(&requests, &settled, &records, &prompt, &completion, &charged)
	if err != nil {
		return 0, nil, err
	}
	if settled != records {
		return 0, nil, internal
	}
	if requests > maxSafe || prompt+completion > maxSafe || charged > maxSafe {
		return 0, nil, failure{400, "range_too_large", "统计结果超出安全整数范围，请缩短查询区间。"}
	}
	return 200, object{"project_id": a.project, "from": from, "to": to, "request_count": requests, "settled_count": settled,
		"usage":         object{"prompt_tokens": prompt, "completion_tokens": completion, "total_tokens": prompt + completion},
		"charged_micro": charged, "currency": "CNY"}, nil
}

type credit struct {
	Project  string `json:"project_id"`
	Ref      string `json:"external_ref"`
	Currency string `json:"currency"`
	Amount   int64  `json:"amount_micro"`
}

type receipt struct {
	credit
	ID      string    `json:"ledger_id"`
	Created time.Time `json:"created_at"`
}

func readCredit(r *http.Request) (credit, error) {
	var in credit
	if validateParams(r) != nil || bufferBody(r) != nil || parse(r, &in, "project_id", "external_ref", "currency", "amount_micro") != nil ||
		!uuidRE.MatchString(in.Project) || !validText(in.Ref, 128) || in.Currency != "CNY" || in.Amount <= 0 || in.Amount > maxSafe {
		return credit{}, invalid
	}
	in.Project = strings.ToLower(in.Project)
	return in, nil
}

func (s *Server) confirmCredit(w http.ResponseWriter, r *http.Request) {
	// Production listener also pins the verified client certificate's URI SAN.
	if !secretOK(bearer(r), s.cfg.FinanceToken) || (!s.cfg.Dev && (r.TLS == nil || len(r.TLS.VerifiedChains) == 0)) {
		fail(w, unauth)
		return
	}
	in, err := readCredit(r)
	if err != nil {
		fail(w, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	tx, err := s.cfg.DB.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.ReadCommitted})
	if err != nil {
		fail(w, unavailable)
		return
	}
	defer tx.Rollback(ctx)
	a := &session{ctx: ctx, tx: tx, user: "service:finance", project: in.Project, r: r}
	status, out, err := a.applyCredit(in)
	if err != nil {
		fail(w, err)
		return
	}
	if err = tx.Commit(ctx); err != nil {
		fail(w, err)
		return
	}
	send(w, status, out)
}

func (a *session) applyCredit(in credit) (int, receipt, error) {
	out := receipt{credit: in}
	err := a.tx.QueryRow(a.ctx, `SELECT tenant_id::text FROM chy.wallets WHERE project_id=$1`, a.project).Scan(&a.tenant)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, receipt{}, missing
	}
	if err != nil {
		return 0, receipt{}, err
	}
	err = a.tx.QueryRow(a.ctx, `INSERT INTO chy.ledger(tenant_id,project_id,kind,delta_micro,external_ref)
    VALUES($1,$2,'credit',$3,$4) ON CONFLICT(external_ref) DO NOTHING RETURNING ledger_id::text,created_at`,
		a.tenant, a.project, in.Amount, in.Ref).Scan(&out.ID, &out.Created)
	if errors.Is(err, pgx.ErrNoRows) {
		// The schema is single-currency; readCredit rejects non-CNY input.
		err = a.tx.QueryRow(a.ctx, `SELECT ledger_id::text,created_at FROM chy.ledger
   WHERE external_ref=$1 AND tenant_id=$2 AND project_id=$3 AND delta_micro=$4 AND kind='credit'`,
			in.Ref, a.tenant, a.project, in.Amount).Scan(&out.ID, &out.Created)
		if errors.Is(err, pgx.ErrNoRows) {
			return 0, receipt{}, conflict
		}
		return 200, out, err
	}
	if err != nil {
		return 0, receipt{}, err
	}
	tag, err := a.tx.Exec(a.ctx, `UPDATE chy.wallets SET balance_micro=balance_micro+$3,updated_at=now()
   WHERE tenant_id=$1 AND project_id=$2 AND balance_micro<=$4`, a.tenant, a.project, in.Amount, maxSafe-in.Amount)
	if err != nil {
		return 0, receipt{}, err
	}
	if tag.RowsAffected() != 1 {
		return 0, receipt{}, invalid
	}
	return 201, out, a.audit("ledger.credit", out.ID)
}
