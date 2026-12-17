-- 先初始化设计包 001_core.sql。由 New 在迁移事务和咨询锁内执行。
ALTER TABLE tracepilot.documents
    ADD COLUMN IF NOT EXISTS topic text NOT NULL DEFAULT 'other',
    ADD COLUMN IF NOT EXISTS markdown text NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS expires_at timestamptz;
ALTER TABLE tracepilot.chunks ADD COLUMN IF NOT EXISTS heading text NOT NULL DEFAULT '';

-- plain PostgreSQL 也保存归一化向量。升级后由生成列复用历史向量，无须重新请求外部模型。
CREATE TABLE IF NOT EXISTS tracepilot.knowledge_vectors (
    workspace_id uuid NOT NULL,
    chunk_id uuid NOT NULL,
    model_version text NOT NULL,
    embedding real[] NOT NULL CHECK (
        array_ndims(embedding)=1 AND cardinality(embedding)=1024
        AND array_position(embedding,NULL) IS NULL
    ),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id,chunk_id,model_version),
    FOREIGN KEY (workspace_id,chunk_id) REFERENCES tracepilot.chunks ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS knowledge_vectors_model ON tracepilot.knowledge_vectors(workspace_id,model_version);

-- 只使用管理员在 public 安装的 pgvector。数据库角色没有创建扩展权限时可以先用数组。
DO $$
BEGIN
    IF EXISTS(SELECT 1 FROM pg_catalog.pg_available_extensions WHERE name='vector')
       AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_extension WHERE extname='vector') THEN
        BEGIN
            CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;
        EXCEPTION WHEN insufficient_privilege THEN
            NULL;
        END;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_extension
               WHERE extname='vector' AND extnamespace='public'::regnamespace) THEN
        EXECUTE 'ALTER TABLE tracepilot.knowledge_vectors ADD COLUMN IF NOT EXISTS v1024
            public.vector(1024) GENERATED ALWAYS AS (embedding::public.vector(1024)) STORED';
        IF EXISTS (SELECT 1 FROM pg_catalog.pg_am WHERE amname='hnsw') THEN
            EXECUTE 'CREATE INDEX IF NOT EXISTS knowledge_vectors_cosine
                ON tracepilot.knowledge_vectors USING hnsw (v1024 public.vector_cosine_ops)';
        END IF;
    END IF;
END $$;
