-- 在全新、独立的测试库运行。先执行 001_core.sql，002_vectors.sql 可选。
-- 示例调用 psql -X -v ON_ERROR_STOP=1 -d tracepilot_test -f 003_smoke.sql
-- 用显式异常断言，避免依赖 plpgsql.check_asserts。所有测试记录最终回滚。
BEGIN;
SET LOCAL search_path = tracepilot, pg_catalog;
DO $test$
DECLARE
    w uuid := gen_random_uuid();
    other_w uuid := gen_random_uuid();
    m uuid := gen_random_uuid();
    svc uuid := gen_random_uuid();
    sid uuid := gen_random_uuid();
    a uuid := gen_random_uuid();
    b uuid := gen_random_uuid();
    ev_a uuid := gen_random_uuid();
    ev_b uuid := gen_random_uuid();
    digest bytea := decode(repeat('ab',32),'hex');
    picked tracepilot.runs%ROWTYPE;
    doc_id uuid := gen_random_uuid();
    chunk_id uuid := gen_random_uuid();
BEGIN
    IF EXISTS (SELECT FROM runs) THEN
        RAISE EXCEPTION '请改用没有业务任务的独立测试库';
    END IF;
    INSERT INTO workspaces(id,name) VALUES (w,'演练甲'),(other_w,'演练乙');
    INSERT INTO members(workspace_id,id,subject) VALUES (w,m,'local:tester');
    INSERT INTO services(workspace_id,id,name,environment,connector_ref)
        VALUES (w,svc,'checkout','test','local'),(other_w,svc,'checkout','test','local');
    BEGIN
        INSERT INTO service_grants(workspace_id,service_id,member_id) VALUES (other_w,svc,m);
        RAISE EXCEPTION '跨工作区授权未拦截';
    EXCEPTION WHEN foreign_key_violation THEN NULL;
    END;
    INSERT INTO service_grants(workspace_id,service_id,member_id) VALUES (w,svc,m);
    INSERT INTO sessions(workspace_id,id,service_id,owner_id) VALUES (w,sid,svc,m);
    INSERT INTO runs(workspace_id,id,session_id,service_id,owner_id,idempotency_key,request_hash,
                     question,window_start,window_end,model,prompt_version)
        VALUES (w,a,sid,svc,m,'request-a',digest,'为什么超时',now()-interval '1 hour',now(),'fixture','v1');
    BEGIN
        INSERT INTO runs(workspace_id,session_id,service_id,owner_id,idempotency_key,request_hash,
                         question,window_start,window_end,model,prompt_version)
            VALUES (w,sid,svc,m,'request-a',digest,'为什么超时',now()-interval '1 hour',now(),'fixture','v1');
        RAISE EXCEPTION '重复请求没有触发唯一约束';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;
    SELECT * INTO STRICT picked FROM claim_run('worker-1');
    IF picked.id <> a OR picked.lease_epoch <> 1 THEN RAISE EXCEPTION '首次领取错误'; END IF;
    INSERT INTO steps(workspace_id,run_id,step_no,lease_epoch,kind,name,status)
        VALUES (w,a,1,1,'tool','logs','succeeded');
    INSERT INTO evidence(workspace_id,run_id,id,step_no,lease_epoch,source,source_ref,excerpt)
        VALUES (w,a,ev_a,1,1,'logs','L1','调用超时');

    -- 只在本测试中人为拨动租约截止值，避免依赖 sleep。
    UPDATE runs SET lease_until = clock_timestamp() - interval '1 second' WHERE workspace_id=w AND id=a;
    BEGIN
        INSERT INTO steps(workspace_id,run_id,step_no,lease_epoch,kind,name,status)
            VALUES (w,a,2,1,'model','fixture','sent');
        RAISE EXCEPTION '过期租约写入未拦截';
    EXCEPTION WHEN SQLSTATE 'TP001' THEN NULL;
    END;
    SELECT * INTO STRICT picked FROM claim_run('worker-2');
    IF picked.id <> a OR picked.lease_epoch <> 2 THEN RAISE EXCEPTION '过期接管错误'; END IF;
    BEGIN
        UPDATE steps SET result_json = '{"late":true}' WHERE workspace_id=w AND run_id=a AND step_no=1;
        RAISE EXCEPTION '旧 epoch 回写未拦截';
    EXCEPTION WHEN SQLSTATE 'TP001' THEN NULL;
    END;
    IF close_run(w,a,'worker-1',1,'failed') THEN RAISE EXCEPTION '旧 Worker 结束了任务'; END IF;

    INSERT INTO runs(workspace_id,id,session_id,service_id,owner_id,idempotency_key,request_hash,
                     question,window_start,window_end,model,prompt_version)
        VALUES (w,b,sid,svc,m,'request-b',digest,'为什么超时',now()-interval '1 hour',now(),'fixture','v1');
    SELECT * INTO STRICT picked FROM claim_run('worker-3');
    IF picked.id <> b THEN RAISE EXCEPTION '有效租约任务被重复领取'; END IF;
    INSERT INTO steps(workspace_id,run_id,step_no,lease_epoch,kind,name,status)
        VALUES (w,b,1,1,'tool','traces','succeeded');
    INSERT INTO evidence(workspace_id,run_id,id,step_no,lease_epoch,source,source_ref,excerpt)
        VALUES (w,b,ev_b,1,1,'traces','T1','本次请求耗时过长');
    INSERT INTO reports(workspace_id,run_id,lease_epoch,summary,next_check,insufficient)
        VALUES (w,a,2,'初步判断调用超时','检查下游',false);
    BEGIN
        INSERT INTO report_refs(workspace_id,run_id,evidence_id,lease_epoch) VALUES (w,a,ev_b,2);
        RAISE EXCEPTION '错误引用其他任务证据未被拦截';
    EXCEPTION WHEN foreign_key_violation THEN NULL;
    END;
    INSERT INTO report_refs(workspace_id,run_id,evidence_id,lease_epoch) VALUES (w,a,ev_a,2);
    IF close_run(w,a,'worker-2',2,'succeeded') THEN RAISE EXCEPTION '仅单源证据却给出确定判断'; END IF;
    UPDATE reports SET insufficient=true, summary='证据不足' WHERE workspace_id=w AND run_id=a;
    IF NOT close_run(w,a,'worker-2',2,'succeeded') THEN RAISE EXCEPTION '保留判断的报告应可提交'; END IF;
    INSERT INTO feedback(workspace_id,run_id,owner_id,rating) VALUES (w,a,m,'useful');
    INSERT INTO documents(workspace_id,id,service_id,source_key,version,title,status)
        VALUES (w,doc_id,svc,'howto',1,'历史排查记录','published');
    INSERT INTO chunks(workspace_id,id,document_id,ordinal,body) VALUES (w,chunk_id,doc_id,0,'演练文本');
    IF to_regclass('tracepilot.chunk_embeddings') IS NOT NULL THEN
        EXECUTE 'INSERT INTO tracepilot.chunk_embeddings(workspace_id,chunk_id,model_version,embedding)
                 VALUES ($1,$2,''v1'',array_fill(0.1::real, ARRAY[1024])::public.vector(1024))'
          USING w,chunk_id;
        RAISE NOTICE '可选向量写入通过';
    END IF;
    RAISE NOTICE '通过工作区边界、请求去重、租约失效与接管、跨任务证据引用、报告提交和反馈检查';
END;
$test$;
ROLLBACK;
