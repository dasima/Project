"""Independently check a successful demo report against the current local Compose database."""
import argparse
import json
from pathlib import Path
import subprocess
import uuid

ROOT = Path(__file__).resolve().parents[1]
SQL = """
BEGIN READ ONLY;
WITH records AS (
 SELECT r.request_id, r.model_id,r.settlement_status,r.charged_micro,
        u.input_tokens, u.output_tokens,
        (SELECT sum(cost_micro) FROM chy.attempts a WHERE a.request_id=r.request_id) AS cost_micro,
        (SELECT count(*) FROM chy.attempts a WHERE a.request_id=r.request_id) AS tries,
        (SELECT count(*) FROM chy.ledger l WHERE l.request_id=r.request_id AND kind='charge') AS debits,
        (SELECT sum(-delta_micro) FROM chy.ledger l WHERE l.request_id=r.request_id AND kind='charge') AS debit_micro
 FROM chy.requests r JOIN chy.usage_records u USING(request_id)
 WHERE r.project_id='10000000-0000-4000-8000-000000000003' AND r.request_id IN ({ids})
)
SELECT coalesce(json_agg(records),'[]'::json) FROM records;
COMMIT;
"""


def check(report, records):
    if report.get("mode") != "mock" or not report.get("ok"):
        raise ValueError("expected a successful mock report")
    expected = {r["request_id"]: r for r in report["requests"]}
    if len(expected) != len(report["requests"]) or len(records) != len(expected):
        raise ValueError("request count mismatch")
    for row in records:
        probe = expected.pop(row["request_id"])
        if (row["model_id"] != probe["model"] or row["tries"] != 1 or
                row["settlement_status"] != "settled" or
                row["debits"] != int(probe["charged_micro"] > 0) or
                (row["debit_micro"] or 0) != probe["charged_micro"] or
                any(row[k] != probe[k] for k in ("charged_micro", "input_tokens", "output_tokens", "cost_micro"))):
            raise ValueError("ledger mismatch " + row["request_id"])
    revenue = sum(r["charged_micro"] for r in records)
    cost = sum(r["cost_micro"] for r in records)
    if (revenue != report["wallet"]["delta_micro"] or revenue != report["summary"]["revenue_micro"]
            or cost != report["summary"]["cost_micro"]):
        raise ValueError("totals mismatch")
    return {"verified": len(records), "debits": sum(r["debits"] for r in records),
            "sales_micro": revenue, "purchase_micro": cost, "gross_micro": revenue-cost}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report", type=Path)
    args = parser.parse_args()
    report = json.loads(args.report.read_text(encoding="utf-8-sig"))
    if report.get("mode") != "mock" or not 1 <= len(report["requests"]) <= 100:
        raise SystemExit("Only local mock reports with 1 to 100 requests are supported.")
    ids = ",".join("'" + str(uuid.UUID(r["request_id"])) + "'" for r in report["requests"])
    result = subprocess.run(["docker", "compose", "exec", "-T", "postgres", "psql", "-XAtq",
                             "-U", "chy", "-d", "chy", "-v", "ON_ERROR_STOP=1"],
                            cwd=ROOT, text=True, capture_output=True, timeout=30, input=SQL.format(ids=ids))
    if result.returncode:
        raise SystemExit("Cannot read the demo database. Check the Compose project name and running services.")
    print(json.dumps(check(report, json.loads(result.stdout))))
