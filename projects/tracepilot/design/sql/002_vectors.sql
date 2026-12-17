-- 可选迁移。先执行 001_core.sql，确认 PostgreSQL 已安装 pgvector >= 0.5.0。
-- 示例把扩展放在 public，已有扩展位于其他 schema 时请相应替换下文 public。
-- 采用 1024 维非零向量和余弦距离。模型换维度时建新列或新表，回填并切换后再移除旧版。
BEGIN;
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;
SET LOCAL search_path = tracepilot, pg_catalog, public;
CREATE TABLE chunk_embeddings (
    workspace_id uuid NOT NULL,
    chunk_id uuid NOT NULL,
    model_version text NOT NULL,
    embedding public.vector(1024) NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, chunk_id, model_version),
    FOREIGN KEY (workspace_id, chunk_id) REFERENCES chunks ON DELETE CASCADE,
    CHECK (public.vector_norm(embedding) > 0)
);
CREATE INDEX embeddings_model ON chunk_embeddings (workspace_id, model_version);
-- 小规模优先按权限选出候选集做精确检索。回放测出瓶颈后再运行下一句，需支持 HNSW。
-- CREATE INDEX embeddings_cosine ON tracepilot.chunk_embeddings USING hnsw (embedding public.vector_cosine_ops);
-- 近似检索后的过滤可能使结果不足 K 条。需按模型和服务测 Recall@K，必要时回退精确检索。
-- 示例参数依次为工作区、成员、服务、模型版本、查询向量和 K。服务端限制 K 并拒绝零向量。
-- WITH allowed AS MATERIALIZED (
--     SELECT c.id, c.body, d.source_key, d.version, v.embedding
--     FROM tracepilot.documents d
--     JOIN tracepilot.service_grants g ON (g.workspace_id,g.service_id) = (d.workspace_id,d.service_id)
--     JOIN tracepilot.chunks c ON (c.workspace_id,c.document_id) = (d.workspace_id,d.id)
--     JOIN tracepilot.chunk_embeddings v ON (v.workspace_id,v.chunk_id) = (c.workspace_id,c.id)
--     WHERE d.workspace_id = $1 AND g.member_id = $2 AND d.service_id = $3
--       AND g.revoked_at IS NULL AND d.status = 'published' AND v.model_version = $4
-- )
-- SELECT id, body, source_key, version, embedding OPERATOR(public.<=>) $5::public.vector(1024) AS distance
-- FROM allowed ORDER BY distance, id LIMIT $6;
-- MATERIALIZED 用于此处精确检索样例，若启用 HNSW，需改为直接按向量列排序并核验执行计划。
COMMIT;
