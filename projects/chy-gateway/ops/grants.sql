-- PostgreSQL 16+. Run as the owner of the chy objects after migrate.
-- The DBA creates five separate, non-owner service roles before this step.
-- No passwords, inherited privileges or role memberships are managed here.
BEGIN;
REVOKE ALL ON SCHEMA chy FROM PUBLIC, chy_api, chy_admin, chy_finance, chy_worker, chy_sync;
REVOKE ALL ON ALL TABLES IN SCHEMA chy FROM PUBLIC, chy_api, chy_admin, chy_finance, chy_worker, chy_sync;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA chy FROM PUBLIC, chy_api, chy_admin, chy_finance, chy_worker, chy_sync;
GRANT USAGE ON SCHEMA chy TO chy_api, chy_admin, chy_finance, chy_worker, chy_sync;
GRANT EXECUTE ON FUNCTION chy.quote_micro(bigint,bigint,bigint,bigint) TO chy_api, chy_worker;

-- Inference can reserve funds but cannot credit or debit the balance.
GRANT SELECT (tenant_id,status) ON chy.tenants TO chy_api;
GRANT SELECT ON chy.projects, chy.api_keys, chy.models, chy.prices, chy.project_models,
  chy.channels, chy.routes, chy.wallets, chy.requests, chy.attempts, chy.usage_records TO chy_api;
GRANT UPDATE (held_micro,updated_at) ON chy.wallets TO chy_api;
GRANT INSERT ON chy.requests, chy.attempts, chy.usage_records, chy.outbox TO chy_api;
GRANT UPDATE (status,settlement_status,charged_micro,started_at,first_token_at,finished_at,error_code,hold_until)
  ON chy.requests TO chy_api;
GRANT UPDATE (provider_request_id,status,finished_at,input_tokens,output_tokens,cost_micro,error_code)
  ON chy.attempts TO chy_api;

-- Console can issue a key but cannot read its digest or modify wallet funds.
GRANT SELECT (tenant_id,status) ON chy.tenants TO chy_admin;
GRANT SELECT (user_id,subject,status) ON chy.users TO chy_admin;
GRANT SELECT (tenant_id,user_id,role,status) ON chy.memberships TO chy_admin;
GRANT SELECT (tenant_id,project_id,name,status,created_at), INSERT (tenant_id,project_id,name)
  ON chy.projects TO chy_admin;
-- PostgreSQL requires UPDATE on at least one column for SELECT ... FOR SHARE.
GRANT UPDATE (name) ON chy.projects TO chy_admin;
GRANT INSERT (tenant_id,project_id) ON chy.wallets TO chy_admin;
GRANT SELECT (tenant_id,project_id,key_id,name,prefix,status,expires_at,created_at),
  INSERT (tenant_id,project_id,key_id,name,prefix,key_hash,hash_version,expires_at),
  UPDATE (status,revoked_at) ON chy.api_keys TO chy_admin;
GRANT SELECT, INSERT ON chy.admin_idempotency TO chy_admin;
GRANT SELECT (tenant_id,project_id,request_id,created_at,settlement_status,charged_micro) ON chy.requests TO chy_admin;
GRANT SELECT (request_id,input_tokens,output_tokens) ON chy.usage_records TO chy_admin;
GRANT SELECT (tenant_id,project_id,request_id,ledger_id,kind,delta_micro,created_at) ON chy.ledger TO chy_admin;

-- Private credit confirmation has no key, identity or route privileges.
GRANT SELECT (tenant_id,project_id,balance_micro), UPDATE (balance_micro,updated_at)
  ON chy.wallets TO chy_finance;
GRANT SELECT (ledger_id,tenant_id,project_id,kind,delta_micro,external_ref,created_at),
  INSERT (tenant_id,project_id,kind,delta_micro,external_ref) ON chy.ledger TO chy_finance;
GRANT INSERT (tenant_id,project_id,actor_ref,action,resource_ref,result) ON chy.audit_log TO chy_admin, chy_finance;

-- Worker locks an event, then its request and wallet. Only positive charges
-- generate a negative ledger entry, with no access to external credit references.
GRANT SELECT, UPDATE (status,retry_count,available_at,lease_until,lease_token,last_error_code,processed_at)
  ON chy.outbox TO chy_worker;
GRANT SELECT (tenant_id,project_id,request_id,model_id,price_id,status,settlement_status,reserved_micro,
  charged_micro,hold_until,finished_at,error_code),
  UPDATE (status,settlement_status,charged_micro,finished_at,error_code) ON chy.requests TO chy_worker;
GRANT SELECT (request_id,status), UPDATE (status,finished_at,error_code) ON chy.attempts TO chy_worker;
GRANT SELECT (request_id,input_tokens,output_tokens) ON chy.usage_records TO chy_worker;
GRANT SELECT (model_id,price_id,input_per_million_micro,output_per_million_micro) ON chy.prices TO chy_worker;
GRANT SELECT (tenant_id,project_id,balance_micro,held_micro), UPDATE (balance_micro,held_micro,updated_at)
  ON chy.wallets TO chy_worker;
GRANT INSERT (tenant_id,project_id,request_id,kind,delta_micro) ON chy.ledger TO chy_worker;

-- Sync manages an explicit project/model allowlist. It cannot create tenants,
-- grant user roles, inspect wallets, change historical prices or remove rows.
GRANT SELECT (tenant_id,status) ON chy.tenants TO chy_sync;
GRANT SELECT (tenant_id,project_id,status) ON chy.projects TO chy_sync;
GRANT SELECT, INSERT, UPDATE (context_limit,max_output_tokens,enabled) ON chy.models TO chy_sync;
GRANT SELECT, INSERT ON chy.prices TO chy_sync;
GRANT SELECT, INSERT, UPDATE (enabled) ON chy.project_models, chy.routes TO chy_sync;
GRANT SELECT, INSERT, UPDATE (contract_ref,allowed_regions,resale_allowed,valid_until,enabled)
  ON chy.channels TO chy_sync;
COMMIT;
