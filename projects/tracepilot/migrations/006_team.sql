-- 在独立团队库中增量安装。保留原系统设计的复合外键。
CREATE TABLE IF NOT EXISTS accounts(
 workspace_id uuid NOT NULL, member_id uuid NOT NULL, username text NOT NULL UNIQUE,
 role text NOT NULL CHECK(role IN ('admin','developer','reviewer')), hash bytea NOT NULL,
 max_active integer NOT NULL DEFAULT 3 CHECK(max_active BETWEEN 1 AND 20),
 daily integer NOT NULL DEFAULT 200 CHECK(daily BETWEEN 1 AND 5000),
 PRIMARY KEY(workspace_id,member_id), FOREIGN KEY(workspace_id,member_id) REFERENCES members
);
CREATE TABLE IF NOT EXISTS logins(
 digest bytea PRIMARY KEY, workspace_id uuid NOT NULL, member_id uuid NOT NULL,
 expires_at timestamptz NOT NULL DEFAULT now()+interval '8 hours',
 FOREIGN KEY(workspace_id,member_id) REFERENCES accounts ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS logins_expire ON logins(expires_at);
CREATE TABLE IF NOT EXISTS audit_log(
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, workspace_id uuid NOT NULL, actor uuid NOT NULL,
 action text NOT NULL, subject text NOT NULL, at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(workspace_id,actor) REFERENCES members
);
ALTER TABLE feedback ADD COLUMN IF NOT EXISTS review text CHECK(review IN ('accepted','rejected'));
ALTER TABLE feedback ADD COLUMN IF NOT EXISTS reviewed_by uuid;
ALTER TABLE feedback ADD COLUMN IF NOT EXISTS reviewed_at timestamptz;
CREATE INDEX IF NOT EXISTS member_work ON runs(workspace_id,owner_id,created_at);
