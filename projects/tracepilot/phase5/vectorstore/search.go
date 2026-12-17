package vectorstore

import (
	"context"
	"errors"
	"math"
	"strings"

	"github.com/jackc/pgx/v5"
	"tracepilot/phase3/knowledge"
)

const scopeFilter = visible + ` AND ($4::text='' OR d.topic=$4)
    AND ($5::text IN ('','all') OR d.document_type=$5) `

// Search 的身份、查询时间由后端决定，不信任模型传入的过滤范围与历史时刻。
// SQL 只扫描授权片段。在 pgvector 模式下，向量留在数据库，传回余弦分。
func (s *Store) Search(ctx context.Context, sc Scope, q knowledge.Query) ([]knowledge.Hit, error) {
	if !fits(q.Workspace, q.Service, sc) {
		return nil, ErrDenied
	}
	if err := authorize(ctx, s.db, sc, false); err != nil {
		return nil, err
	}
	if q.TopK < 1 || q.TopK > 5 || strings.TrimSpace(q.Text) == "" || len(q.Text) > 16<<10 {
		return nil, errors.New("查询长度或 top_k 无效")
	}
	args := []any{sc.Workspace, sc.Service, sc.Member, q.Topic, q.DocumentType}
	var candidates bool
	if err := s.db.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM tracepilot.documents d WHERE `+scopeFilter+`)`, args...).Scan(&candidates); err != nil {
		return nil, err
	}
	if !candidates {
		return []knowledge.Hit{}, nil
	}
	vector, err := knowledge.EmbedQuery(ctx, q, s.model, 1024)
	if err != nil {
		return nil, err
	}
	if len(vector) == 0 {
		return []knowledge.Hit{}, nil
	}

	args = append(args, s.model.Model())
	score := `v.embedding`
	if s.native {
		score = `1-(v.v1024 OPERATOR(public.<=>) ($7::real[]::public.vector(1024)))`
		args = append(args, toReal(vector))
	}
	rows, err := s.db.Query(ctx, `SELECT d.source_key,d.version,d.title,d.topic,d.document_type,
       c.ordinal,c.heading,c.body,v.model_version,`+score+`
       FROM tracepilot.documents d
       LEFT JOIN tracepilot.chunks c ON (c.workspace_id,c.document_id)=(d.workspace_id,d.id)
       LEFT JOIN tracepilot.knowledge_vectors v ON (v.workspace_id,v.chunk_id)=(c.workspace_id,c.id)
          AND v.model_version=$6
       WHERE `+scopeFilter, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	chunks := []knowledge.EmbeddedChunk{}
	for rows.Next() {
		var c knowledge.EmbeddedChunk
		var raw []float32
		var val any = &raw
		if s.native {
			val = &c.Hit.VectorScore
		}
		h := &c.Hit
		vals := rows.RawValues()
		if vals[5] == nil || vals[8] == nil || vals[9] == nil {
			return nil, ErrIndex
		}
		if err = rows.Scan(&h.Source, &h.Version, &h.Title, &h.Topic, &h.DocumentType, &h.Ordinal, &h.Heading, &h.Text, &h.Model, val); err != nil {
			return nil, err
		}
		if !s.native {
			if len(raw) != 1024 {
				return nil, ErrIndex
			}
			var norm float64
			c.Vector = make([]float64, len(raw))
			for i, v := range raw {
				c.Vector[i] = float64(v)
				norm += float64(v) * float64(v)
			}
			if norm == 0 || math.IsNaN(norm) || math.IsInf(norm, 0) {
				return nil, ErrIndex
			}
			norm = math.Sqrt(norm)
			for i := range raw {
				c.Vector[i] /= norm
			}
		}
		chunks = append(chunks, c)
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	hits, err := knowledge.Fuse(ctx, q, s.model, vector, chunks)
	if err != nil {
		return nil, err
	}
	if err = s.CheckHits(ctx, sc, hits); err != nil {
		return nil, err
	}
	return hits, nil
}

// CheckHits 交付报告前重新核验工作区、成员、文档版本、分块和原文。
// 不依赖进程缓存。撤权、换版和失效后，旧引用不能再次提交。
func (s *Store) CheckHits(ctx context.Context, sc Scope, hits []knowledge.Hit) error {
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if err := authorize(ctx, tx, sc, true); err != nil {
			return err
		}
		for _, h := range hits {
			var ok bool
			err := tx.QueryRow(ctx, `SELECT true FROM tracepilot.documents d
               JOIN tracepilot.chunks c ON (c.workspace_id,c.document_id)=(d.workspace_id,d.id)
               WHERE `+visible+` AND d.source_key=$4 AND d.version=$5 AND c.ordinal=$6
                 AND c.body=$7 AND d.title=$8 AND c.heading=$9 FOR SHARE OF d,c`,
				sc.Workspace, sc.Service, sc.Member, h.Source, h.Version, h.Ordinal, h.Text, h.Title, h.Heading).Scan(&ok)
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrVersion
			}
			if err != nil {
				return err
			}
		}
		return nil
	})
}
