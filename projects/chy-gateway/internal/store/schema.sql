-- chy 纯 API 服务 | PostgreSQL 16 | 首次迁移 001
-- 适用于空的 chy 命名空间。用迁移专用角色执行，失败整笔回滚。
-- 业务角色的建号、授权、租户过滤和结算事务由部署及应用层负责。
-- 金额单位为人民币微元，1 元 = 1,000,000 微元。全部时间为 timestamptz。
BEGIN;
CREATE SCHEMA chy;
REVOKE ALL ON SCHEMA chy FROM PUBLIC;
SET LOCAL search_path = chy, pg_catalog;
SET LOCAL TIME ZONE 'UTC';

-- 先用 numeric 乘加，再用整数除法向上取整，防止浮点误差和 BIGINT 中间值溢出。
-- 单价单位为微元 / 百万 token。参数应取自下方带非负约束的列。
CREATE FUNCTION quote_micro(input_tokens bigint, output_tokens bigint,
                            input_rate bigint, output_rate bigint)
RETURNS bigint LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
AS $$
  SELECT pg_catalog.div($1::numeric * $3 + $2::numeric * $4 + 999999, 1000000)::bigint;
$$;

-- 1. 身份、租户与项目。subject 是身份提供方中稳定唯一的身份标识，需包含签发方。
CREATE TABLE tenants (
    tenant_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL CHECK (btrim(name) <> ''),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE users (
    user_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    subject text NOT NULL UNIQUE CHECK (btrim(subject) <> ''),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE memberships (
    tenant_id uuid NOT NULL REFERENCES tenants,
    user_id uuid NOT NULL REFERENCES users,
    role text NOT NULL CHECK (role IN ('owner','admin','developer','billing','viewer')),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,user_id)
);
CREATE INDEX memberships_by_user ON memberships (user_id,tenant_id);
CREATE TABLE projects (
    project_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES tenants,
    name text NOT NULL CHECK (btrim(name) <> ''),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
    rpm_limit integer NOT NULL DEFAULT 60 CHECK (rpm_limit > 0),
    concurrent_limit integer NOT NULL DEFAULT 8 CHECK (concurrent_limit > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id,project_id)
);
CREATE INDEX projects_by_tenant ON projects (tenant_id,created_at DESC,project_id DESC);
CREATE TABLE api_keys (
    key_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL,
    project_id uuid NOT NULL,
    name text NOT NULL CHECK (btrim(name) <> ''),
    prefix text NOT NULL CHECK (btrim(prefix) <> ''),
    key_hash bytea NOT NULL UNIQUE CHECK (octet_length(key_hash) = 32),
    hash_version smallint NOT NULL DEFAULT 1 CHECK (hash_version > 0),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz,
    revoked_at timestamptz,
    UNIQUE (tenant_id,project_id,key_id),
    FOREIGN KEY (tenant_id,project_id) REFERENCES projects (tenant_id,project_id),
    CHECK ((status = 'revoked') = (revoked_at IS NOT NULL)),
    CHECK (expires_at IS NULL OR expires_at > created_at)
);
CREATE INDEX keys_by_project ON api_keys (project_id,created_at DESC,key_id DESC);
COMMENT ON COLUMN api_keys.key_hash IS 'HMAC-SHA-256 摘要。密钥明文仅在签发响应中出现一次，摘要用的服务密钥按 hash_version 在外部保管。';
CREATE TABLE admin_idempotency (
    tenant_id uuid NOT NULL,
    user_id uuid NOT NULL,
    operation text NOT NULL CHECK (btrim(operation) <> ''),
    idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[a-zA-Z0-9._:-]{8,128}$'),
    request_hash bytea NOT NULL CHECK (octet_length(request_hash) = 32),
    resource_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id,user_id,operation,idempotency_key),
    FOREIGN KEY (tenant_id,user_id) REFERENCES memberships
);
COMMENT ON TABLE admin_idempotency IS '与管理写操作同一事务。operation 应覆盖方法、资源作用域和操作名。只存资源 ID，读取结果时仍须复核权限。';

-- 2. 产品目录和授权。模型、价格和供应渠道是平台级配置，项目授权单独维护。
CREATE TABLE models (
    model_id text PRIMARY KEY CHECK (char_length(model_id) BETWEEN 1 AND 128),
    enabled boolean NOT NULL DEFAULT false,
    context_limit integer NOT NULL DEFAULT 8192 CHECK (context_limit > 0),
    max_output_tokens integer NOT NULL DEFAULT 2048 CHECK (max_output_tokens BETWEEN 1 AND context_limit)
);
CREATE TABLE prices (
    price_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    model_id text NOT NULL REFERENCES models,
    input_per_million_micro bigint NOT NULL CHECK (input_per_million_micro >= 0),
    output_per_million_micro bigint NOT NULL CHECK (output_per_million_micro >= 0),
    effective_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (model_id,effective_at),
    UNIQUE (model_id,price_id)
);
COMMENT ON TABLE prices IS '只追加版本。取 effective_at 不晚于请求开始时间的最新记录。无有效版本时拒绝调用。已发布价格通过新增版本回滚。';
CREATE TABLE project_models (
    tenant_id uuid NOT NULL,
    project_id uuid NOT NULL,
    model_id text NOT NULL REFERENCES models,
    enabled boolean NOT NULL DEFAULT false,
    PRIMARY KEY (tenant_id,project_id,model_id),
    FOREIGN KEY (tenant_id,project_id) REFERENCES projects (tenant_id,project_id)
);
CREATE TABLE channels (
    channel_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL UNIQUE CHECK (btrim(name) <> ''),
    endpoint_ref text NOT NULL CHECK (btrim(endpoint_ref) <> ''),
    secret_ref text NOT NULL CHECK (btrim(secret_ref) <> ''),
    contract_ref text,
    allowed_regions text[] NOT NULL DEFAULT '{}',
    resale_allowed boolean NOT NULL DEFAULT false,
    valid_until timestamptz,
    enabled boolean NOT NULL DEFAULT false,
    CHECK (NOT enabled OR (resale_allowed AND nullif(btrim(contract_ref),'') IS NOT NULL
           AND cardinality(allowed_regions) > 0 AND valid_until IS NOT NULL))
);
COMMENT ON TABLE channels IS '端点和凭证仅存配置引用。每次路由前再检查授权有效期、转售范围和真实终端地区，不认识的地区拒绝。';
CREATE TABLE routes (
    route_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    model_id text NOT NULL REFERENCES models,
    channel_id uuid NOT NULL REFERENCES channels,
    upstream_model text NOT NULL CHECK (btrim(upstream_model) <> ''),
    priority integer NOT NULL DEFAULT 100 CHECK (priority >= 0),
    enabled boolean NOT NULL DEFAULT false,
    buy_input_per_million_micro bigint NOT NULL CHECK (buy_input_per_million_micro >= 0),
    buy_output_per_million_micro bigint NOT NULL CHECK (buy_output_per_million_micro >= 0),
    UNIQUE (model_id,route_id)
);
CREATE INDEX routes_for_selection ON routes (model_id,priority,route_id) WHERE enabled;
COMMENT ON TABLE routes IS '模型、渠道或采购价变更时创建新路由版本，旧版本停用保留。只允许映射同一已获授权模型。';

-- 3. 账务主数据。每项目一个钱包。请求行兼作唯一的预留凭据。
CREATE TABLE wallets (
    project_id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL,
    balance_micro bigint NOT NULL DEFAULT 0 CHECK (balance_micro >= 0),
    held_micro bigint NOT NULL DEFAULT 0 CHECK (held_micro BETWEEN 0 AND balance_micro),
    available_micro bigint GENERATED ALWAYS AS (balance_micro - held_micro) STORED,
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id,project_id),
    FOREIGN KEY (tenant_id,project_id) REFERENCES projects (tenant_id,project_id)
);
CREATE TABLE requests (
    request_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL,
    project_id uuid NOT NULL,
    key_id uuid NOT NULL,
    model_id text NOT NULL,
    price_id uuid NOT NULL,
    idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[a-zA-Z0-9._:-]{8,128}$'),
    request_hash bytea NOT NULL CHECK (octet_length(request_hash) = 32),
    stream boolean NOT NULL DEFAULT false,
    status text NOT NULL DEFAULT 'reserved'
        CHECK (status IN ('reserved','running','succeeded','failed','cancelled','unknown')),
    settlement_status text NOT NULL DEFAULT 'held'
        CHECK (settlement_status IN ('held','pending','settled','released','review')),
    reserved_micro bigint NOT NULL CHECK (reserved_micro >= 0),
    charged_micro bigint CHECK (charged_micro BETWEEN 0 AND reserved_micro),
    hold_until timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    started_at timestamptz,
    first_token_at timestamptz,
    finished_at timestamptz,
    error_code text,
    UNIQUE (project_id,idempotency_key),
    UNIQUE (tenant_id,project_id,request_id),
    UNIQUE (request_id,model_id),
    FOREIGN KEY (tenant_id,project_id) REFERENCES wallets (tenant_id,project_id),
    FOREIGN KEY (tenant_id,project_id,key_id) REFERENCES api_keys (tenant_id,project_id,key_id),
    FOREIGN KEY (tenant_id,project_id,model_id) REFERENCES project_models,
    FOREIGN KEY (model_id,price_id) REFERENCES prices (model_id,price_id),
    CHECK (hold_until > created_at),
    CHECK ((settlement_status IN ('settled','released')) = (charged_micro IS NOT NULL)),
    CHECK (settlement_status <> 'released' OR charged_micro = 0),
    CHECK (status NOT IN ('reserved','running') OR settlement_status = 'held')
);
CREATE INDEX requests_by_project ON requests (project_id,created_at DESC,request_id DESC);
CREATE INDEX requests_open_holds ON requests (hold_until,request_id)
    WHERE settlement_status IN ('held','pending','review');
COMMENT ON COLUMN requests.hold_until IS '到期触发核查。仅在确认未发生可计费用量后释放，禁止按时间直接扣款或解冻。';

-- 4. 请求只对应一份用户计费用量。上游各次尝试另记实际成本。
CREATE TABLE attempts (
    request_id uuid NOT NULL,
    attempt_no smallint NOT NULL CHECK (attempt_no > 0),
    model_id text NOT NULL,
    route_id uuid NOT NULL,
    provider_request_id text,
    status text NOT NULL DEFAULT 'running'
        CHECK (status IN ('running','succeeded','failed','cancelled','unknown')),
    started_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    input_tokens bigint CHECK (input_tokens >= 0),
    output_tokens bigint CHECK (output_tokens >= 0),
    cost_micro bigint CHECK (cost_micro >= 0),
    error_code text,
    PRIMARY KEY (request_id,attempt_no),
    FOREIGN KEY (request_id,model_id) REFERENCES requests (request_id,model_id),
    FOREIGN KEY (model_id,route_id) REFERENCES routes (model_id,route_id)
);
CREATE INDEX attempts_provider_lookup ON attempts (route_id,provider_request_id)
    WHERE provider_request_id IS NOT NULL;
CREATE INDEX attempts_unreconciled ON attempts (started_at,request_id) WHERE cost_micro IS NULL;
CREATE TABLE usage_records (
    request_id uuid PRIMARY KEY,
    attempt_no smallint NOT NULL,
    input_tokens bigint NOT NULL CHECK (input_tokens >= 0),
    output_tokens bigint NOT NULL CHECK (output_tokens >= 0),
    source text NOT NULL DEFAULT 'provider' CHECK (source IN ('provider','reconciled')),
    recorded_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (request_id,attempt_no) REFERENCES attempts
);
COMMENT ON TABLE usage_records IS '保存已确认的唯一计费尝试。内部读取必须先按租户和项目限定 requests 后再关联 attempts、usage_records。';
CREATE TABLE ledger (
    ledger_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL,
    project_id uuid NOT NULL,
    request_id uuid,
    kind text NOT NULL CHECK (kind IN ('credit','charge','refund')),
    delta_micro bigint NOT NULL,
    external_ref text UNIQUE CHECK (external_ref IS NULL OR btrim(external_ref) <> ''),
    created_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (tenant_id,project_id) REFERENCES wallets (tenant_id,project_id),
    FOREIGN KEY (tenant_id,project_id,request_id) REFERENCES requests (tenant_id,project_id,request_id),
    CHECK ((kind = 'credit' AND delta_micro > 0 AND external_ref IS NOT NULL AND request_id IS NULL)
        OR (kind = 'charge' AND delta_micro < 0 AND external_ref IS NULL AND request_id IS NOT NULL)
        OR (kind = 'refund' AND delta_micro > 0 AND request_id IS NOT NULL AND external_ref IS NOT NULL))
);
CREATE UNIQUE INDEX ledger_once_per_request ON ledger (request_id,kind)
    WHERE kind IN ('charge','refund');
CREATE INDEX ledger_by_project ON ledger (project_id,created_at DESC,ledger_id DESC);
COMMENT ON TABLE ledger IS '追加式资金流水。credit 为已核验入账，charge 为实扣，refund 为单笔全额冲正。预留和解冻不改变总余额，无零元流水。';

-- 5. 事务发件箱与审计。仅保存事件摘要或资源 ID，禁止记录提示词、生成内容、原始凭证。
CREATE TABLE outbox (
    event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    request_id uuid NOT NULL REFERENCES requests,
    event_type text NOT NULL CHECK (btrim(event_type) <> ''),
    status text NOT NULL DEFAULT 'ready' CHECK (status IN ('ready','leased','done','dead')),
    retry_count integer NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
    available_at timestamptz NOT NULL DEFAULT now(),
    lease_until timestamptz,
    lease_token uuid,
    last_error_code text,
    created_at timestamptz NOT NULL DEFAULT now(),
    processed_at timestamptz,
    UNIQUE (request_id,event_type),
    CHECK ((status = 'leased' AND lease_until IS NOT NULL AND lease_token IS NOT NULL)
        OR (status <> 'leased' AND lease_until IS NULL AND lease_token IS NULL))
);
CREATE INDEX outbox_ready ON outbox (available_at,event_id) WHERE status = 'ready';
CREATE INDEX outbox_recover ON outbox (lease_until,event_id) WHERE status = 'leased';
CREATE TABLE audit_log (
    audit_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid REFERENCES tenants,
    project_id uuid,
    actor_ref text NOT NULL CHECK (btrim(actor_ref) <> ''),
    action text NOT NULL CHECK (btrim(action) <> ''),
    resource_ref text NOT NULL CHECK (btrim(resource_ref) <> ''),
    result text NOT NULL CHECK (result IN ('success','denied','failure')),
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (project_id IS NULL OR tenant_id IS NOT NULL),
    FOREIGN KEY (tenant_id,project_id) REFERENCES projects (tenant_id,project_id)
);
CREATE INDEX audit_by_tenant ON audit_log (tenant_id,created_at DESC,audit_id DESC);
CREATE INDEX audit_by_time ON audit_log USING brin (created_at);

-- 运行角色不应拥有表。为只追加表提供直接写入的第二道保护。
CREATE FUNCTION reject_rewrite() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'append-only table: %', TG_TABLE_NAME USING ERRCODE = '55000';
END;
$$;
CREATE TRIGGER immutable_ledger BEFORE UPDATE OR DELETE ON ledger
    FOR EACH ROW EXECUTE FUNCTION reject_rewrite();
CREATE TRIGGER immutable_prices BEFORE UPDATE OR DELETE ON prices
    FOR EACH ROW EXECUTE FUNCTION reject_rewrite();
CREATE TRIGGER immutable_audit BEFORE UPDATE OR DELETE ON audit_log
    FOR EACH ROW EXECUTE FUNCTION reject_rewrite();
REVOKE ALL ON ALL TABLES IN SCHEMA chy FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA chy FROM PUBLIC;
COMMIT;

-- 事务协议（应用实现，不能仅靠上述 DDL 代替）：
-- 1. 授权后先插 requests，唯一键抢占成功才执行条件 UPDATE wallets 增加 held_micro。
--    必须带 tenant_id、project_id 和 available_micro >= 预留额，影响行数不为 1 则回滚。
--    重复键比较 request_hash，权限校验不通过不得读历史记录。提交后才能访问上游。
-- 2. 流式调用不长期占用事务。完成时写 attempts、usage_records、requests 和 outbox。
--    已受理但缺失用量的请求进 review，尝试成本保持 NULL，待核实后补录。
-- 3. Worker 用 FOR UPDATE SKIP LOCKED 领取任务并提交租约，超时任务重租时更换 lease_token。
--    结算短事务先锁事件并校验租约，再依次锁 requests、wallets。复核未结算与单价版本。
--    从 held_micro 减去全部预留，从 balance_micro 减去实扣，正额实扣插一条负向 charge。
--    写 settlement_status 和 charged_micro，标记事件 done 并清空租约，同事务提交。
--    费用超过预留时转 review，禁止静默截断或超扣。零费用结算不写 charge。
-- 4. 入账确认后同事务插 credit 并增加总余额。external_ref 冲突需逐项核对原项目、金额及类型，
--    相同则返回原结果，任一冲突则拒绝。冲正先锁原请求并复核原 charge，金额必须完全相反。
-- 5. 每次钱包变更同时写 updated_at。定期核对余额与流水净和、冻结额与未结预留总和。
--    应用查询始终按鉴权上下文限定租户与项目，复合外键保证写入归属，不承担读取授权。
