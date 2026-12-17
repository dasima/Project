package control

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type project struct {
	ID      string    `json:"project_id"`
	Tenant  string    `json:"tenant_id"`
	Name    string    `json:"name"`
	Status  string    `json:"status"`
	Created time.Time `json:"created_at"`
}

type keyMetadata struct {
	ID      string     `json:"key_id"`
	Project string     `json:"project_id"`
	Name    string     `json:"name"`
	Prefix  string     `json:"prefix"`
	Status  string     `json:"status"`
	Expires *time.Time `json:"expires_at"`
	Created time.Time  `json:"created_at"`
}

// Claim and write the resource in the same transaction. Under READ COMMITTED
// the second statement sees the winning transaction after an insert conflict.
func (a *session) claim(op string, params any) (id string, fresh bool, err error) {
	keys := a.r.Header.Values("Idempotency-Key")
	if len(keys) != 1 || !idemRE.MatchString(keys[0]) {
		return "", false, invalid
	}
	raw, err := json.Marshal(params)
	if err != nil {
		return "", false, invalid
	}
	hash := sha256.Sum256(raw)
	args := []any{a.tenant, a.user, op, keys[0]}
	err = a.tx.QueryRow(a.ctx, `INSERT INTO chy.admin_idempotency
   (tenant_id,user_id,operation,idempotency_key,request_hash,resource_id)
   VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING resource_id::text`,
		append(args, hash[:], uuid.NewString())...).Scan(&id)
	if !errors.Is(err, pgx.ErrNoRows) {
		return id, err == nil, err
	}
	var existing []byte
	err = a.tx.QueryRow(a.ctx, `SELECT resource_id::text,request_hash FROM chy.admin_idempotency
   WHERE tenant_id=$1 AND user_id=$2 AND operation=$3 AND idempotency_key=$4`, args...).Scan(&id, &existing)
	if err != nil {
		return "", false, err
	}
	if !hmac.Equal(existing, hash[:]) {
		return "", false, conflict
	}
	return id, false, nil
}

func (s *Server) createProject(a *session) (int, any, error) {
	var in struct {
		Name string `json:"name"`
	}
	if parse(a.r, &in, "name") != nil {
		return 0, nil, invalid
	}
	in.Name = strings.TrimSpace(in.Name)
	if !validText(in.Name, 64) {
		return 0, nil, invalid
	}
	id, fresh, err := a.claim("POST /admin/v1/projects", in)
	if err != nil {
		return 0, nil, err
	}
	a.project = id
	if !fresh {
		return s.getProject(a)
	}
	_, err = a.tx.Exec(a.ctx, `INSERT INTO chy.projects(tenant_id,project_id,name) VALUES($1,$2,$3)`, a.tenant, id, in.Name)
	if err != nil {
		return 0, nil, err
	}
	_, err = a.tx.Exec(a.ctx, `INSERT INTO chy.wallets(tenant_id,project_id) VALUES($1,$2)`, a.tenant, id)
	if err != nil {
		return 0, nil, err
	}
	if err = a.audit("project.create", id); err != nil {
		return 0, nil, err
	}
	_, p, err := s.getProject(a)
	return 201, p, err
}

const projectFields = `project_id::text,tenant_id::text,name,status,created_at`

func (s *Server) getProject(a *session) (int, any, error) {
	var p project
	err := a.tx.QueryRow(a.ctx, `SELECT `+projectFields+` FROM chy.projects WHERE tenant_id=$1 AND project_id=$2`, a.tenant, a.project).
		Scan(&p.ID, &p.Tenant, &p.Name, &p.Status, &p.Created)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil, missing
	}
	return 200, p, err
}

type cursorRow interface{ anchor() (time.Time, string) }

func (p project) anchor() (time.Time, string)     { return p.Created, p.ID }
func (k keyMetadata) anchor() (time.Time, string) { return k.Created, k.ID }

func page[T cursorRow](s *Server, p pagination, rows pgx.Rows) (int, any, error) {
	entries, err := pgx.CollectRows(rows, pgx.RowToStructByPos[T])
	if err != nil {
		return 0, nil, err
	}
	var cursor any
	if len(entries) > p.size {
		entries = entries[:p.size]
		ts, id := entries[p.size-1].anchor()
		cursor = s.nextCursor(p, ts, id)
	}
	if entries == nil {
		entries = []T{}
	}
	return 200, object{"data": entries, "next_cursor": cursor}, nil
}

func (s *Server) listProjects(a *session) (int, any, error) {
	p, err := s.pagination(a)
	if err != nil {
		return 0, nil, err
	}
	rows, err := a.tx.Query(a.ctx, `SELECT `+projectFields+` FROM chy.projects WHERE tenant_id=$1
  AND ($2::timestamptz IS NULL OR (created_at,project_id)<($2,$3::uuid))
  ORDER BY created_at DESC,project_id DESC LIMIT $4`, a.tenant, p.before, p.id, p.size+1)
	if err != nil {
		return 0, nil, err
	}
	return page[project](s, p, rows)
}

func (s *Server) listKeys(a *session) (int, any, error) {
	p, err := s.pagination(a)
	if err != nil {
		return 0, nil, err
	}
	rows, err := a.tx.Query(a.ctx, `SELECT key_id::text,project_id::text,name,prefix,status,expires_at,created_at
   FROM chy.api_keys WHERE tenant_id=$1 AND project_id=$2
   AND ($3::timestamptz IS NULL OR (created_at,key_id)<($3,$4::uuid))
   ORDER BY created_at DESC,key_id DESC LIMIT $5`, a.tenant, a.project, p.before, p.id, p.size+1)
	if err != nil {
		return 0, nil, err
	}
	return page[keyMetadata](s, p, rows)
}

func (s *Server) issueKey(a *session) (int, any, error) {
	var in struct {
		Name    string     `json:"name"`
		Expires *time.Time `json:"expires_at"`
	}
	if parse(a.r, &in, "name", "expires_at") != nil {
		return 0, nil, invalid
	}
	in.Name = strings.TrimSpace(in.Name)
	if !validText(in.Name, 64) {
		return 0, nil, invalid
	}
	if in.Expires != nil {
		normalized := in.Expires.UTC()
		in.Expires = &normalized
	}
	id, fresh, err := a.claim("POST /admin/v1/projects/"+a.project+"/keys", in)
	if err != nil {
		return 0, nil, err
	}
	if !fresh {
		return 0, nil, issued
	}
	// Apply the default lifetime only once, after claiming the normalized request.
	now := time.Now().UTC()
	if in.Expires == nil {
		expires := now.Add(90 * 24 * time.Hour)
		in.Expires = &expires
	}
	if !in.Expires.Truncate(time.Microsecond).After(now) {
		return 0, nil, invalid
	}
	var random [32]byte
	if _, err = rand.Read(random[:]); err != nil {
		return 0, nil, err
	}
	secret := "chy_" + base64.RawURLEncoding.EncodeToString(random[:])
	k := keyMetadata{ID: id, Project: a.project, Name: in.Name, Prefix: secret[:12]}
	err = a.tx.QueryRow(a.ctx, `INSERT INTO chy.api_keys
   (key_id,tenant_id,project_id,name,prefix,key_hash,hash_version,expires_at)
   VALUES ($1,$2,$3,$4,$5,$6,1,$7) RETURNING status,expires_at,created_at`,
		k.ID, a.tenant, a.project, k.Name, k.Prefix, digest(s.cfg.HMACKey, secret), in.Expires).Scan(&k.Status, &k.Expires, &k.Created)
	if err != nil {
		return 0, nil, err
	}
	if err = a.audit("key.issue", id); err != nil {
		return 0, nil, err
	}
	return 201, struct {
		keyMetadata
		Secret string `json:"secret"`
	}{k, secret}, nil
}

func (s *Server) revokeKey(a *session) (int, any, error) {
	id := strings.ToLower(a.r.PathValue("key_id"))
	tag, err := a.tx.Exec(a.ctx, `UPDATE chy.api_keys SET status='revoked',revoked_at=now()
   WHERE tenant_id=$1 AND project_id=$2 AND key_id=$3 AND status='active'`, a.tenant, a.project, id)
	if err != nil {
		return 0, nil, err
	}
	if tag.RowsAffected() == 1 {
		return 204, nil, a.audit("key.revoke", id)
	}
	var revoked bool
	err = a.tx.QueryRow(a.ctx, `SELECT EXISTS(SELECT 1 FROM chy.api_keys
  WHERE tenant_id=$1 AND project_id=$2 AND key_id=$3 AND status='revoked')`, a.tenant, a.project, id).Scan(&revoked)
	if err != nil {
		return 0, nil, err
	}
	if !revoked {
		return 0, nil, missing
	}
	return 204, nil, nil
}
