-- TracePilot 目标库 v1，PostgreSQL 16。用迁移角色在空库执行一次。
-- 只存脱敏文本、过滤后的结构化参数和允许披露的来源标识。密钥、整段原始日志、
-- 模型内部思维链不入库。接口及 Worker 在每次查询时校验登录身份、工作区和服务授权。
-- 复合外键防止跨域串写，不能代替行级读权限。正式部署时为 API 和 Worker 分设最小权限角色。
BEGIN;
CREATE SCHEMA tracepilot;
SET LOCAL search_path = tracepilot, pg_catalog;

-- 1. 身份、服务和会话。撤销访问时填写 revoked_at，历史记录可继续引用授权行。
CREATE TABLE workspaces (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL CHECK (btrim(name) <> ''),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE members (
    workspace_id uuid NOT NULL REFERENCES workspaces(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    subject text NOT NULL, -- 例如 OIDC issuer 与 sub 拼成的稳定外部身份
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, subject)
);
CREATE TABLE services (
    workspace_id uuid NOT NULL REFERENCES workspaces(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    name text NOT NULL,
    environment text NOT NULL,
    connector_ref text NOT NULL, -- 受信任配置的别名，只由服务端解析
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, environment, name)
);
CREATE TABLE service_grants (
    workspace_id uuid NOT NULL,
    service_id uuid NOT NULL,
    member_id uuid NOT NULL,
    revoked_at timestamptz,
    PRIMARY KEY (workspace_id, service_id, member_id),
    FOREIGN KEY (workspace_id, service_id) REFERENCES services,
    FOREIGN KEY (workspace_id, member_id) REFERENCES members
);
CREATE INDEX grants_member ON service_grants (workspace_id, member_id, service_id)
    WHERE revoked_at IS NULL;
CREATE TABLE sessions (
    workspace_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    service_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    summary text, -- 仅含已核实结论、未决问题与证据编号
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, id, service_id, owner_id),
    FOREIGN KEY (workspace_id, service_id, owner_id) REFERENCES service_grants
);
CREATE INDEX sessions_owner ON sessions (workspace_id, owner_id, created_at DESC);

-- 2. 一次提问对应一个任务。对规范化后的会话、服务、时间窗、问题和配置计算 SHA-256。
-- 同键同摘要返回原任务，同键不同摘要返回 409。删除任务后去重窗口也随之结束。
CREATE TABLE runs (
    workspace_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    session_id uuid NOT NULL,
    service_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 128),
    request_hash bytea NOT NULL CHECK (octet_length(request_hash) = 32),
    question text NOT NULL,
    selected_trace_alias text, -- 由服务端将脱敏别名解析为当前请求范围内的 trace
    window_start timestamptz NOT NULL,
    window_end timestamptz NOT NULL CHECK (window_end > window_start),
    model text NOT NULL,
    prompt_version text NOT NULL,
    config jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(config) = 'object'), -- 预算、工具和模型参数版本
    status text NOT NULL DEFAULT 'queued'
        CHECK (status IN ('queued','running','waiting_review','succeeded','failed','cancelled')),
    available_at timestamptz NOT NULL DEFAULT now(),
    lease_owner text,
    lease_until timestamptz,
    lease_epoch bigint NOT NULL DEFAULT 0 CHECK (lease_epoch >= 0),
    last_seq bigint NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    expires_at timestamptz NOT NULL DEFAULT now() + interval '30 days',
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, owner_id, idempotency_key),
    UNIQUE (workspace_id, id, owner_id),
    UNIQUE (workspace_id, id, service_id),
    FOREIGN KEY (workspace_id, session_id, service_id, owner_id)
        REFERENCES sessions (workspace_id, id, service_id, owner_id),
    CHECK ((status = 'running' AND lease_owner IS NOT NULL AND lease_until IS NOT NULL AND lease_epoch > 0)
        OR (status <> 'running' AND lease_owner IS NULL AND lease_until IS NULL)),
    CHECK ((status IN ('succeeded','failed','cancelled')) = (finished_at IS NOT NULL))
);
CREATE INDEX runs_due ON runs (available_at, created_at) WHERE status = 'queued';
CREATE INDEX runs_expired ON runs (lease_until) WHERE status = 'running';
CREATE INDEX runs_thread ON runs (workspace_id, session_id, created_at DESC);
CREATE INDEX runs_retire ON runs (expires_at) WHERE finished_at IS NOT NULL;

-- 3. 每次物理调用记一行。重试分配新 step_no，保留原调用结果。
-- 调用前单独提交 sent，网络调用在事务外。接管发现未确认的 sent 时，先核对上游记录。
-- 用量和费用未知时保持 NULL，零值只用于确认没有消耗的情况。
CREATE TABLE steps (
    workspace_id uuid NOT NULL,
    run_id uuid NOT NULL,
    step_no integer NOT NULL CHECK (step_no > 0),
    lease_epoch bigint NOT NULL,
    kind text NOT NULL CHECK (kind IN ('model','tool','retrieval')),
    name text NOT NULL, -- 模型、只读工具或召回器名称
    status text NOT NULL CHECK (status IN ('prepared','sent','succeeded','failed','unknown')),
    call_id text, -- 追踪外部请求，用于对账，不能假设供应商自动去重
    input_json jsonb NOT NULL DEFAULT '{}',
    result_json jsonb,
    error_code text,
    input_tokens integer CHECK (input_tokens >= 0),
    output_tokens integer CHECK (output_tokens >= 0),
    cost numeric(18,8) CHECK (cost >= 0),
    currency char(3),
    started_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    PRIMARY KEY (workspace_id, run_id, step_no),
    FOREIGN KEY (workspace_id, run_id) REFERENCES runs ON DELETE CASCADE,
    CHECK ((cost IS NULL) = (currency IS NULL)),
    CHECK (finished_at IS NULL OR finished_at >= started_at)
);
CREATE INDEX steps_reconcile ON steps (workspace_id, call_id) WHERE call_id IS NOT NULL;

-- 步骤、证据、报告、引用各自携带写入者的 epoch。先锁任务行，再用实际时钟验租约。
-- 应用同样要在领取、续租和结束任务的 UPDATE 中校验 lease_owner、epoch 和有效期。
CREATE FUNCTION guard_worker_write() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, tracepilot AS $$
DECLARE
    r tracepilot.runs%ROWTYPE;
BEGIN
    SELECT * INTO r FROM runs WHERE workspace_id = NEW.workspace_id AND id = NEW.run_id FOR UPDATE;
    IF NOT FOUND OR r.status <> 'running' OR r.lease_epoch IS DISTINCT FROM NEW.lease_epoch
        OR r.lease_until <= clock_timestamp() THEN
        RAISE EXCEPTION 'worker lease is stale or inactive' USING ERRCODE = 'TP001';
    END IF;
    IF TG_OP = 'UPDATE' AND (OLD.workspace_id, OLD.run_id) IS DISTINCT FROM (NEW.workspace_id, NEW.run_id) THEN
        RAISE EXCEPTION 'cannot reparent a worker result' USING ERRCODE = 'TP002';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER guard_steps BEFORE INSERT OR UPDATE ON steps
    FOR EACH ROW EXECUTE FUNCTION guard_worker_write();

CREATE TABLE evidence (
    workspace_id uuid NOT NULL,
    run_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    step_no integer NOT NULL,
    lease_epoch bigint NOT NULL,
    source text NOT NULL CHECK (source IN ('logs','metrics','traces','changes','knowledge')),
    alias text, -- 供模型引用的短编号，如 L1、T2，只在本任务内有效
    source_ref text NOT NULL, -- 脱敏 trace、查询指纹或固定版本的 chunk 标识
    observed_at timestamptz,
    excerpt text NOT NULL,
    PRIMARY KEY (workspace_id, run_id, id),
    UNIQUE (workspace_id, run_id, alias),
    FOREIGN KEY (workspace_id, run_id, step_no) REFERENCES steps ON DELETE CASCADE
);
CREATE INDEX evidence_by_step ON evidence (workspace_id, run_id, step_no);
CREATE TRIGGER guard_evidence BEFORE INSERT OR UPDATE ON evidence
    FOR EACH ROW EXECUTE FUNCTION guard_worker_write();

CREATE TABLE reports (
    workspace_id uuid NOT NULL,
    run_id uuid NOT NULL,
    lease_epoch bigint NOT NULL,
    summary text NOT NULL,
    alternatives text[] NOT NULL DEFAULT '{}',
    next_check text NOT NULL,
    insufficient boolean NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, run_id),
    FOREIGN KEY (workspace_id, run_id) REFERENCES runs ON DELETE CASCADE
);
CREATE TRIGGER guard_reports BEFORE INSERT OR UPDATE ON reports
    FOR EACH ROW EXECUTE FUNCTION guard_worker_write();
CREATE TABLE report_refs (
    workspace_id uuid NOT NULL,
    run_id uuid NOT NULL,
    evidence_id uuid NOT NULL,
    lease_epoch bigint NOT NULL,
    PRIMARY KEY (workspace_id, run_id, evidence_id),
    FOREIGN KEY (workspace_id, run_id) REFERENCES reports ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, run_id, evidence_id) REFERENCES evidence ON DELETE CASCADE
);
CREATE TRIGGER guard_refs BEFORE INSERT OR UPDATE ON report_refs
    FOR EACH ROW EXECUTE FUNCTION guard_worker_write();

-- SSE 只存可公开的事件摘要。事务内先将 runs.last_seq 加一并 RETURNING last_seq，
-- 再写 events。Worker 更新时必须附租约条件。GET 时按任务和 seq > Last-Event-ID 递增查询。
CREATE TABLE events (
    workspace_id uuid NOT NULL,
    run_id uuid NOT NULL,
    seq bigint NOT NULL CHECK (seq > 0),
    event_type text NOT NULL,
    payload jsonb NOT NULL DEFAULT '{}',
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, run_id, seq),
    FOREIGN KEY (workspace_id, run_id) REFERENCES runs ON DELETE CASCADE
);
CREATE TABLE feedback (
    workspace_id uuid NOT NULL,
    run_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    rating text NOT NULL CHECK (rating IN ('useful','unhelpful','misleading')),
    note text,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, run_id),
    FOREIGN KEY (workspace_id, run_id) REFERENCES reports ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, run_id, owner_id) REFERENCES runs (workspace_id, id, owner_id) ON DELETE CASCADE
);

-- 4. 知识只在发布后可检索。以服务和来源标识绑定版本，切版时在同一事务先归档旧版。
CREATE TABLE documents (
    workspace_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    service_id uuid NOT NULL,
    source_key text NOT NULL,
    version integer NOT NULL CHECK (version > 0),
    title text NOT NULL,
    document_type text NOT NULL DEFAULT 'runbook' CHECK (document_type IN ('runbook','postmortem')),
    status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','archived')),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, service_id, source_key, version),
    FOREIGN KEY (workspace_id, service_id) REFERENCES services
);
CREATE UNIQUE INDEX documents_current ON documents (workspace_id, service_id, source_key)
    WHERE status = 'published';
CREATE TABLE chunks (
    workspace_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    document_id uuid NOT NULL,
    ordinal integer NOT NULL CHECK (ordinal >= 0),
    body text NOT NULL,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, document_id, ordinal),
    FOREIGN KEY (workspace_id, document_id) REFERENCES documents ON DELETE CASCADE
);

-- 5. 评测输入与参考答案分列。模型永远只看 input_json。批次保留配置快照和评测版本。
CREATE TABLE eval_cases (
    workspace_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    service_id uuid NOT NULL,
    case_key text NOT NULL,
    version integer NOT NULL CHECK (version > 0),
    split text NOT NULL CHECK (split IN ('dev','holdout')),
    input_json jsonb NOT NULL,
    expected_json jsonb NOT NULL,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, id, service_id),
    UNIQUE (workspace_id, service_id, case_key, version),
    FOREIGN KEY (workspace_id, service_id) REFERENCES services
);
CREATE TABLE eval_batches (
    workspace_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    owner_id uuid NOT NULL,
    config jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, owner_id) REFERENCES members
);
CREATE TABLE eval_results (
    workspace_id uuid NOT NULL,
    batch_id uuid NOT NULL,
    case_id uuid NOT NULL,
    service_id uuid NOT NULL,
    run_id uuid,
    passed boolean, -- NULL 表示待复核或执行失败，单独用 error_code 标记执行失败
    error_code text,
    metrics jsonb NOT NULL DEFAULT '{}',
    review_note text,
    PRIMARY KEY (workspace_id, batch_id, case_id),
    FOREIGN KEY (workspace_id, batch_id) REFERENCES eval_batches ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, case_id, service_id) REFERENCES eval_cases (workspace_id, id, service_id),
    FOREIGN KEY (workspace_id, run_id, service_id) REFERENCES runs (workspace_id, id, service_id)
        ON DELETE SET NULL (run_id)
);
CREATE INDEX eval_run ON eval_results (workspace_id, run_id) WHERE run_id IS NOT NULL;

-- 清理任务分批删除 finished_at 非空且 expires_at 已过的 runs，自动清理调用快照与反馈。
-- 另按工作区策略清理会话摘要、评测数据及归档文档。30 天只是演练默认值。
-- 一个短事务只完成一次领取，领取后立即提交。调用方须传入新进程唯一标识。
CREATE FUNCTION claim_run(p_worker text, p_ttl interval DEFAULT interval '30 seconds')
RETURNS SETOF tracepilot.runs LANGUAGE sql SET search_path = pg_catalog, tracepilot AS $$
    WITH item AS (
        SELECT r.workspace_id, r.id
        FROM runs r
        JOIN service_grants g ON (g.workspace_id,g.service_id,g.member_id) =
                                 (r.workspace_id,r.service_id,r.owner_id)
        WHERE g.revoked_at IS NULL AND p_ttl > interval '0'
          AND ((r.status = 'queued' AND r.available_at <= statement_timestamp())
            OR (r.status = 'running' AND r.lease_until <= statement_timestamp()))
        ORDER BY r.available_at, r.created_at, r.id
        LIMIT 1 FOR UPDATE OF r SKIP LOCKED
    )
    UPDATE runs r SET status = 'running', lease_owner = p_worker,
        lease_until = clock_timestamp() + p_ttl, lease_epoch = r.lease_epoch + 1
    FROM item WHERE (r.workspace_id,r.id) = (item.workspace_id,item.id)
    RETURNING r.*;
$$;
-- 结束、退避、人工复核统一使用带条件的写入。调用方若返回 false 要回滚该次事务所有结果。
-- 调用 close_run(...,'succeeded') 前先在同一事务保存报告和引用。语义一致性仍需人工复核。
CREATE FUNCTION close_run(p_ws uuid, p_run uuid, p_worker text, p_epoch bigint, p_state text,
                          p_delay interval DEFAULT interval '0')
RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog, tracepilot AS $$
BEGIN
    IF p_state NOT IN ('queued','waiting_review','succeeded','failed','cancelled') OR p_delay < interval '0' THEN
        RAISE EXCEPTION 'invalid finish state or delay';
    END IF;
    PERFORM 1 FROM runs WHERE workspace_id = p_ws AND id = p_run FOR UPDATE;
    IF p_state = 'succeeded' AND NOT EXISTS (
        SELECT 1 FROM reports r WHERE r.workspace_id = p_ws AND r.run_id = p_run
        AND (r.insufficient OR 2 <= (
            SELECT count(DISTINCT e.source) FROM report_refs f
            JOIN evidence e ON (e.workspace_id,e.run_id,e.id) = (f.workspace_id,f.run_id,f.evidence_id)
            WHERE f.workspace_id = p_ws AND f.run_id = p_run AND e.source <> 'knowledge'
        ))
    ) THEN
        RETURN false;
    END IF;
    UPDATE runs SET status = p_state, lease_owner = NULL, lease_until = NULL,
        available_at = clock_timestamp() + p_delay,
        finished_at = CASE WHEN p_state IN ('succeeded','failed','cancelled') THEN clock_timestamp() END
    WHERE workspace_id = p_ws AND id = p_run AND status = 'running'
      AND lease_owner = p_worker AND lease_epoch = p_epoch AND lease_until > clock_timestamp();
    RETURN FOUND;
END;
$$;
COMMIT;
