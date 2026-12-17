// Package vectorstore 将已审核的 Markdown、分块和向量写入同一 PostgreSQL 事务。
// 可信的调用方负责身份验证及知识发布角色校验。这里每次操作复验服务授权。
package vectorstore

import (
	"context"
	_ "embed"
	"errors"
	"math"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"tracepilot/phase3/knowledge"
)

//go:embed 005_vectors.sql
var migration string

type Scope struct{ Workspace, Service, Member string }

type Store struct {
	db     *pgxpool.Pool
	model  knowledge.Embedder
	native bool
}

var (
	ErrDenied  = errors.New("没有有效的知识库服务授权")
	ErrVersion = errors.New("文档版本冲突、失效或已被替换")
	ErrIndex   = errors.New("知识库向量不完整或模型版本变化，请重建索引")
	uuid       = regexp.MustCompile(`^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)
)

func New(ctx context.Context, db *pgxpool.Pool, emb knowledge.Embedder) (*Store, error) {
	if db == nil {
		return nil, errors.New("需要已初始化的 PostgreSQL 核心库")
	}
	if emb == nil {
		emb = knowledge.HashEmbedder{}
	}
	if strings.TrimSpace(emb.Model()) == "" || len(emb.Model()) > 256 {
		return nil, ErrIndex
	}
	s := &Store{db: db, model: emb}
	err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(7548316)`); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, migration); err != nil {
			return err
		}
		return tx.QueryRow(ctx, `SELECT EXISTS(
            SELECT 1 FROM pg_catalog.pg_attribute
            WHERE attrelid='tracepilot.knowledge_vectors'::regclass
              AND attname='v1024' AND NOT attisdropped)`).Scan(&s.native)
	})
	if err != nil {
		return nil, err
	}
	return s, nil
}

func (s *Store) Model() string { return s.model.Model() }

func (s *Store) Backend() string {
	if s.native {
		return "pgvector"
	}
	return "postgres-array"
}

type querier interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}

// 对接角色系统时，成员由后端已认证身份映射而来。模型不能提供三个 UUID。
func authorize(ctx context.Context, db querier, scope Scope, lock bool) error {
	if !uuid.MatchString(scope.Workspace) || !uuid.MatchString(scope.Service) || !uuid.MatchString(scope.Member) {
		return ErrDenied
	}
	sql := `SELECT true FROM tracepilot.service_grants
        WHERE workspace_id=$1 AND service_id=$2 AND member_id=$3 AND revoked_at IS NULL`
	if lock {
		sql += " FOR SHARE"
	}
	var ok bool
	err := db.QueryRow(ctx, sql, scope.Workspace, scope.Service, scope.Member).Scan(&ok)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrDenied
	}
	return err
}

func (s *Store) write(ctx context.Context, scope Scope, commit func(pgx.Tx) error) error {
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		// 不持锁等待 Embedding。短事务按服务串行提交，防止两个版本交错发布。
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1,5))`, scope.Workspace+"/"+scope.Service); err != nil {
			return err
		}
		if err := authorize(ctx, tx, scope, true); err != nil {
			return err
		}
		return commit(tx)
	})
}

const visible = ` d.workspace_id=$1 AND d.service_id=$2
    AND d.status='published' AND (d.expires_at IS NULL OR d.expires_at>statement_timestamp())
    AND EXISTS(SELECT 1 FROM tracepilot.service_grants g
      WHERE g.workspace_id=d.workspace_id AND g.service_id=d.service_id AND g.member_id=$3 AND g.revoked_at IS NULL) `

func (s *Store) List(ctx context.Context, sc Scope) ([]knowledge.Document, error) {
	if err := authorize(ctx, s.db, sc, false); err != nil {
		return nil, err
	}
	rows, err := s.db.Query(ctx, `SELECT source_key,version,title,topic,document_type,status,markdown,expires_at
       FROM tracepilot.documents d WHERE `+visible+` ORDER BY source_key`, sc.Workspace, sc.Service, sc.Member)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	docs := []knowledge.Document{}
	for rows.Next() {
		d := knowledge.Document{Workspace: sc.Workspace, Service: sc.Service}
		var expires *time.Time
		if err := rows.Scan(&d.Source, &d.Version, &d.Title, &d.Topic, &d.DocumentType, &d.Status, &d.Body, &expires); err != nil {
			return nil, err
		}
		if expires != nil {
			d.ExpiresAt = expires.UTC()
		}
		docs = append(docs, d)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := authorize(ctx, s.db, sc, false); err != nil {
		return nil, err
	}
	return docs, nil
}

func fits(w, service string, sc Scope) bool {
	return (w == "" || w == sc.Workspace) && (service == "" || service == sc.Service)
}

// Import 只接受经审核、状态为 published 的 Markdown。首次版本为正数，更新必须递增。
func (s *Store) Import(ctx context.Context, sc Scope, d knowledge.Document) error {
	if !fits(d.Workspace, d.Service, sc) {
		return ErrDenied
	}
	if err := authorize(ctx, s.db, sc, false); err != nil {
		return err
	}
	d.Workspace, d.Service = sc.Workspace, sc.Service
	d.Body = strings.TrimPrefix(d.Body, "\ufeff")
	if !utf8.ValidString(d.Body) || !utf8.ValidString(d.Title) || strings.ContainsRune(d.Body+d.Title, 0) || d.Version > math.MaxInt32 {
		return errors.New("Markdown 或版本号无效")
	}
	if !d.ExpiresAt.IsZero() {
		d.ExpiresAt = d.ExpiresAt.UTC().Truncate(time.Microsecond)
	}
	if err := newer(ctx, s.db, sc, d); err != nil {
		return err
	}
	parts, err := knowledge.EmbedDocument(ctx, d, s.model)
	if err != nil {
		return err
	}
	return s.write(ctx, sc, func(tx pgx.Tx) error {
		if err := newer(ctx, tx, sc, d); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE tracepilot.documents SET status='archived' WHERE
            workspace_id=$1 AND service_id=$2 AND source_key=$3 AND status='published'`, sc.Workspace, sc.Service, d.Source); err != nil {
			return err
		}
		var expires any
		if !d.ExpiresAt.IsZero() {
			expires = d.ExpiresAt
		}
		var id string
		err := tx.QueryRow(ctx, `INSERT INTO tracepilot.documents
            (workspace_id,service_id,source_key,version,title,topic,document_type,status,markdown,expires_at)
            VALUES($1,$2,$3,$4,$5,$6,$7,'published',$8,$9) RETURNING id::text`,
			sc.Workspace, sc.Service, d.Source, d.Version, d.Title, d.Topic, d.DocumentType, d.Body, expires).Scan(&id)
		if err != nil {
			return err
		}
		return s.putChunks(ctx, tx, sc, id, parts)
	})
}

func newer(ctx context.Context, db querier, sc Scope, d knowledge.Document) error {
	var valid bool
	var exp any
	if !d.ExpiresAt.IsZero() {
		exp = d.ExpiresAt
	}
	err := db.QueryRow(ctx, `SELECT coalesce(max(version),0)<$4 AND ($5::timestamptz IS NULL OR $5::timestamptz>clock_timestamp())
        FROM tracepilot.documents WHERE workspace_id=$1 AND service_id=$2 AND source_key=$3`,
		sc.Workspace, sc.Service, d.Source, d.Version, exp).Scan(&valid)
	if err != nil {
		return err
	}
	if !valid {
		return ErrVersion
	}
	return nil
}

func (s *Store) putChunks(ctx context.Context, tx pgx.Tx, sc Scope, id string, parts []knowledge.EmbeddedChunk) error {
	batch := &pgx.Batch{}
	for _, p := range parts {
		if len(p.Vector) != 1024 {
			return errors.New("第五阶段要求 1024 维嵌入")
		}
		batch.Queue(`WITH added AS (
            INSERT INTO tracepilot.chunks(workspace_id,document_id,ordinal,heading,body)
            VALUES($1,$2,$3,$4,$5) RETURNING workspace_id,id)
            INSERT INTO tracepilot.knowledge_vectors(workspace_id,chunk_id,model_version,embedding)
            SELECT workspace_id,id,$6,$7::real[] FROM added`,
			sc.Workspace, id, p.Hit.Ordinal, p.Hit.Heading, p.Hit.Text, s.model.Model(), toReal(p.Vector))
	}
	return tx.SendBatch(ctx, batch).Close()
}

func toReal(v []float64) []float32 {
	out := make([]float32, len(v))
	for i, x := range v {
		out[i] = float32(x)
	}
	return out
}

// Expire 不删除历史行或降低最高版本号。相同来源只能用新版本重新发布。
func (s *Store) Expire(ctx context.Context, sc Scope, source string) error {
	return s.write(ctx, sc, func(tx pgx.Tx) error {
		result, err := tx.Exec(ctx, `UPDATE tracepilot.documents d SET status='archived',expires_at=clock_timestamp()
            WHERE `+visible+` AND d.source_key=$4`, sc.Workspace, sc.Service, sc.Member, source)
		if err != nil {
			return err
		}
		if result.RowsAffected() == 0 {
			return ErrVersion
		}
		return nil
	})
}

// Rebuild 先准备完整的新索引，再在一个短事务内替换。并发换版或到期时整批回滚。
func (s *Store) Rebuild(ctx context.Context, sc Scope) error {
	docs, err := s.List(ctx, sc)
	if err != nil {
		return err
	}
	all := make([][]knowledge.EmbeddedChunk, len(docs))
	for i, d := range docs {
		if err = authorize(ctx, s.db, sc, false); err != nil {
			return err
		}
		all[i], err = knowledge.EmbedDocument(ctx, d, s.model)
		if err != nil {
			return err
		}
	}
	return s.write(ctx, sc, func(tx pgx.Tx) error {
		var count int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM tracepilot.documents d WHERE `+visible, sc.Workspace, sc.Service, sc.Member).Scan(&count); err != nil {
			return err
		}
		if count != len(docs) {
			return ErrVersion
		}
		for i, d := range docs {
			var id string
			err := tx.QueryRow(ctx, `SELECT d.id::text FROM tracepilot.documents d WHERE `+visible+`
                AND d.source_key=$4 AND d.version=$5 FOR UPDATE`, sc.Workspace, sc.Service, sc.Member, d.Source, d.Version).Scan(&id)
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrVersion
			}
			if err != nil {
				return err
			}
			if _, err = tx.Exec(ctx, `DELETE FROM tracepilot.chunks WHERE workspace_id=$1 AND document_id=$2`, sc.Workspace, id); err != nil {
				return err
			}
			if err = s.putChunks(ctx, tx, sc, id, all[i]); err != nil {
				return err
			}
		}
		return nil
	})
}

// Seed 仅用于虚构网关示例。重启时跳过存在的来源，包括曾被手动失效的文档。
func (s *Store) Seed(ctx context.Context, sc Scope) error {
	if err := authorize(ctx, s.db, sc, false); err != nil {
		return err
	}
	var serviceName string
	if err := s.db.QueryRow(ctx, "select name from tracepilot.services where workspace_id=$1 and id=$2", sc.Workspace, sc.Service).Scan(&serviceName); err != nil {
		return err
	}
	for _, d := range knowledge.DefaultDocuments() {
		if d.Workspace != "demo" || d.Service != serviceName || d.Status != "published" || (!d.ExpiresAt.IsZero() && !time.Now().Before(d.ExpiresAt)) {
			continue
		}
		d.Workspace, d.Service = sc.Workspace, sc.Service
		var exists bool
		if err := s.db.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM tracepilot.documents WHERE workspace_id=$1 AND service_id=$2 AND source_key=$3)`, sc.Workspace, sc.Service, d.Source).Scan(&exists); err != nil {
			return err
		}
		if !exists {
			if err := s.Import(ctx, sc, d); err != nil && !errors.Is(err, ErrVersion) {
				return err
			}
		}
	}
	return nil
}
