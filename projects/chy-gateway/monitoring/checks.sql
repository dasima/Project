-- 仅用于授权运维角色。PostgreSQL 16，事务内只读，默认 15 秒超时。
-- 账务核对使用完整历史流水。已归档的系统应先合并归档分区或纳入经核准的期初数。
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '15s';
SET LOCAL search_path = pg_catalog, chy;

-- A. 钱包余额 = 已入账净额，预留 = 所有未决预留之和。正常为 0 行。
WITH entries AS (
  SELECT project_id, sum(delta_micro) AS posted FROM ledger GROUP BY project_id
), unsettled AS (
  SELECT project_id, sum(reserved_micro) AS holds FROM requests
   WHERE settlement_status IN ('held','pending','review') GROUP BY project_id
)
SELECT w.project_id, w.balance_micro, coalesce(e.posted,0) AS expected_balance,
       w.held_micro, coalesce(u.holds,0) AS expected_held
  FROM wallets w LEFT JOIN entries e USING (project_id)
  LEFT JOIN unsettled u USING (project_id)
 WHERE w.balance_micro <> coalesce(e.posted,0) OR w.held_micro <> coalesce(u.holds,0);

-- B. 逐请求验证实扣、全额冲正与结算状态。已冲正的请求仍保留原始实扣。
WITH movements AS (
  SELECT request_id,
         -sum(delta_micro) FILTER (WHERE kind='charge') AS charge,
          sum(delta_micro) FILTER (WHERE kind='refund') AS refund
    FROM ledger WHERE request_id IS NOT NULL GROUP BY request_id
)
SELECT r.request_id, r.settlement_status, r.charged_micro, m.charge, m.refund
  FROM requests r LEFT JOIN movements m USING (request_id)
 WHERE coalesce(r.charged_micro,0) <> coalesce(m.charge,0)
    OR (m.refund IS NOT NULL AND m.refund IS DISTINCT FROM m.charge)
    OR (r.settlement_status='settled' AND NOT EXISTS
        (SELECT 1 FROM usage_records u WHERE u.request_id=r.request_id));

-- C. 超时只表示需要核查。切勿按时间直接解冻或重新发起推理。
SELECT request_id,project_id,status,settlement_status,reserved_micro,hold_until
  FROM requests WHERE settlement_status IN ('held','pending','review') AND hold_until<now()
 ORDER BY hold_until LIMIT 100;

-- D. 任务积压与租约过期。dead 须人工检查错误码，领取使用新 lease_token。
SELECT status,count(*) AS event_count,min(created_at) AS oldest_created_at,
       count(*) FILTER (WHERE status='leased' AND lease_until<now()) AS expired_leases
  FROM outbox WHERE status<>'done' GROUP BY status;

-- E. 待核采购成本，一个用户请求可能有多次尝试。查供应商账单后再处理。
SELECT request_id,attempt_no,route_id,provider_request_id,status,started_at
  FROM attempts WHERE cost_micro IS NULL AND started_at<now()-interval '10 minutes'
 ORDER BY started_at LIMIT 100;

-- F. 已过期或未来七天到期的渠道。
SELECT channel_id,name,valid_until FROM channels
 WHERE enabled AND valid_until<now()+interval '7 days' ORDER BY valid_until;
COMMIT;
