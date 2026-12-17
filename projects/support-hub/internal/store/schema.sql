CREATE SCHEMA IF NOT EXISTS support_hub;

CREATE TABLE IF NOT EXISTS support_hub.state (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    revision bigint NOT NULL CHECK (revision > 0),
    data jsonb NOT NULL CHECK (jsonb_typeof(data)='object'),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE VIEW support_hub.knowledge AS
SELECT k->>'id' AS id, k->>'category' AS category, k->>'title' AS title,
       k->>'question' AS question, (k->>'version')::int AS version,
       k->>'status' AS status, k AS detail
FROM support_hub.state AS s
CROSS JOIN LATERAL jsonb_array_elements(NULLIF(s.data->'knowledge', 'null'::jsonb)) AS a(k);

CREATE OR REPLACE VIEW support_hub.turns AS
SELECT t->>'id' AS id, t->>'query' AS query, t->>'session' AS session_id,
       (t->>'createdAt')::timestamptz AS created_at, t->>'method' AS method,
       (t->>'ambiguous')::boolean AS ambiguous, t->'choices' AS choices, t AS detail
FROM support_hub.state AS s
CROSS JOIN LATERAL jsonb_array_elements(NULLIF(s.data->'turns', 'null'::jsonb)) AS a(t);

CREATE OR REPLACE VIEW support_hub.replies AS
SELECT r->>'id' AS id, t.id AS turn_id, r->>'knowledgeId' AS knowledge_id,
       (r->>'version')::int AS version, r->>'answer' AS answer,
       (r->>'createdAt')::timestamptz AS created_at, NULLIF((r->>'stars')::int,0) AS stars,
       (r->>'resolved')::boolean AS resolved, (r#>>'{score,total}')::int AS score,
       r AS detail
FROM support_hub.turns AS t
CROSS JOIN LATERAL jsonb_array_elements(NULLIF(t.detail->'replies', 'null'::jsonb)) AS a(r);

CREATE OR REPLACE VIEW support_hub.reviews AS
SELECT r->>'id' AS id, r->>'turnId' AS turn_id, r->>'replyId' AS reply_id,
       r->>'state' AS state, r->>'reason' AS reason, r->>'note' AS note,
       (r->>'createdAt')::timestamptz AS created_at, r AS detail
FROM support_hub.state AS s
CROSS JOIN LATERAL jsonb_array_elements(NULLIF(s.data->'reviews', 'null'::jsonb)) AS a(r);

CREATE OR REPLACE VIEW support_hub.rules AS
SELECT (s.data#>>'{rules,version}')::int AS version,
       (s.data#>>'{rules,threshold}')::int AS threshold,
       s.data->'rules' AS detail
FROM support_hub.state AS s WHERE jsonb_typeof(s.data->'rules')='object';
