#!/usr/bin/env python3
"""Run only against the loopback mock installation from compose.yaml."""
import argparse
import datetime as dt
import http.client
import json
import os
from pathlib import Path
import sys
import time
import uuid
from urllib.parse import urlencode

DEMO = "10000000-0000-4000-8000-000000000003"
API_KEY = "chy_local_only_demo_key"
ADMIN = "local-admin-token"
FINANCE = "local-finance-token"
MODEL = "chy-mock"
LOCAL_CONFIG = Path(__file__).resolve().parents[1] / "config" / "accounts.local.json"
PORTS = {"api": 8080, "admin": 8081, "finance": 8082, "prometheus": 9090,
         "api_metrics": 19090, "admin_metrics": 19091, "finance_metrics": 19092,
         "worker_metrics": 19093}


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def expected_models():
    config = json.loads(LOCAL_CONFIG.read_bytes())
    require(all(a["provider"] == "mock" for a in config["accounts"]), "Expected only mock accounts")
    models = {m["model_id"] for m in config["models"]}
    routed = {r["model_id"] for a in config["accounts"] if a["enabled"] for r in a["routes"]}
    require(MODEL in models and models == routed and len(models) == len(config["models"]),
            "Unexpected mock route configuration")
    return models


def call(service, path, token=None, *, body=None, method=None, idem=None,
         expected=(200,), native=False, text=False):
    port = int(os.environ.get("CHY_" + service.upper() + "_PORT", PORTS[service]))
    require(0 < port <= 65535, "Invalid local port")
    # No HTTP proxies, redirect handling, external endpoints or user credentials.
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
    headers = {}
    if native:
        headers.update({"x-api-key": token, "anthropic-version": "2023-06-01"})
    elif token:
        headers["Authorization"] = "Bearer " + token
    if idem:
        headers["Idempotency-Key"] = idem
    raw = None
    if body is not None:
        raw = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    method = method or ("POST" if raw is not None else "GET")
    try:
        conn.request(method, path, raw, headers)
        response = conn.getresponse()
        request_id = response.getheader("X-Request-Id", "")
        data = response.read(4 * 1024 * 1024 + 1)
        require(len(data) <= 4 * 1024 * 1024, "Local response is too large")
        require(response.status in expected,
                f"{service} {method} {path.split('?')[0]} HTTP {response.status} request_id={request_id}")
        if text:
            if body is not None and body.get("stream"):
                require("text/event-stream" in response.getheader("Content-Type", ""), "Missing SSE type")
            return data.decode("utf-8"), request_id
        return json.loads(data) if data else None, request_id
    finally:
        conn.close()


def wait_for(fn, message, seconds=45):
    end = time.monotonic() + seconds
    last = ""
    while time.monotonic() < end:
        try:
            if fn():
                return
        except (OSError, http.client.HTTPException, RuntimeError) as exc:
            last = str(exc)
        time.sleep(0.5)
    raise RuntimeError(message + (" (" + last + ")" if last else ""))


def control_checks():
    projects = "/admin/v1/projects"
    args = dict(body={"name": "Smoke finance"}, idem="chy-smoke-project-v1")
    entry, _ = call("admin", projects, ADMIN, expected=(200, 201), **args)
    replay, _ = call("admin", projects, ADMIN, **args)
    project = entry["project_id"]
    require(project == replay["project_id"] and project != DEMO, "Project replay failed")
    root = projects + "/" + project
    require(call("admin", root, ADMIN)[0]["project_id"] == project, "Project read failed")
    require(call("admin", projects, ADMIN)[0]["data"], "Empty project list")
    keys = root + "/keys"
    key, _ = call("admin", keys, ADMIN, body={"name": "smoke"}, idem=str(uuid.uuid4()), expected=(201,))
    try:
        listed = call("admin", keys, ADMIN)[0]["data"]
        require(any(x["key_id"] == key["key_id"] for x in listed), "Missing temporary key")
        require(all("secret" not in x for x in listed), "Key list disclosed secret")
    finally:
        call("admin", keys + "/" + key["key_id"], ADMIN, method="DELETE", expected=(204,))
    credit = {"project_id": project, "external_ref": "chy-smoke-v1-" + project,
              "currency": "CNY", "amount_micro": 1000}
    receipt, _ = call("finance", "/internal/v1/credits", FINANCE, body=credit, expected=(200, 201))
    again, _ = call("finance", "/internal/v1/credits", FINANCE, body=credit)
    require(receipt["ledger_id"] == again["ledger_id"], "Credit replay created another entry")
    print("OK  project, disposable key, credit replay")


def generate():
    common = {"model": MODEL, "messages": [{"role": "user", "content": "hello"}]}
    count, _ = call("api", "/v1/messages/count_tokens", API_KEY, native=True, body=common)
    require(count["input_tokens"] == 1, "Unexpected mock token count")
    ids = []
    for native in (False, True):
        path = "/v1/messages" if native else "/v1/chat/completions"
        for stream in (False, True):
            body = dict(common, stream=stream, max_tokens=32)
            idem = str(uuid.uuid4())
            result, rid = call("api", path, API_KEY, native=native, body=body, idem=idem, text=stream)
            require(uuid.UUID(rid).version == 4, "Missing gateway request ID")
            ids.append(rid)
            if stream:
                data = [line[5:].strip() for line in result.splitlines() if line.startswith("data:")]
                require(data and "event: error" not in result, "SSE failed")
                if native:
                    require(json.loads(data[-1])["type"] == "message_stop", "Native SSE not complete")
                    require(any(json.loads(x).get("delta", {}).get("text") == "OK" for x in data),
                            "Missing native stream content")
                else:
                    require(data[-1] == "[DONE]" and json.loads(data[-2])["usage"]["total_tokens"] == 2,
                            "Chat SSE missing usage or completion")
            else:
                reply = result["content"][0]["text"] if native else result["choices"][0]["message"]["content"]
                require(reply == "OK", "Unexpected mock output")
                if not native:
                    conflict, _ = call("api", path, API_KEY, body=body, idem=idem, expected=(409,))
                    require(conflict["error"]["request_id"] == rid, "Replay did not identify original request")
    require(len(set(ids)) == 4, "Request identifiers must be unique")
    print("OK  Chat and Messages, JSON and SSE, count_tokens, duplicate request")
    return ids


def check_billing(ids, opening):
    def settled():
        for rid in ids:
            info, _ = call("api", "/v1/requests/" + rid, API_KEY)
            if info["settlement_status"] != "settled":
                return False
            require(info["status"] == "succeeded" and info["charged_micro"] == 40,
                    "Unexpected settlement for " + rid)
        return True

    wait_for(settled, "Settlement did not complete", 30)
    balance, _ = call("api", "/v1/balance", API_KEY)
    require(balance["balance_micro"] == opening - 40 * len(ids) and balance["held_micro"] == 0,
            "Unexpected wallet delta or unresolved hold. Use the demo project exclusively during the test.")
    now = dt.datetime.now(dt.timezone.utc)
    window = urlencode({"from": (now - dt.timedelta(minutes=15)).isoformat(),
                        "to": (now + dt.timedelta(minutes=5)).isoformat()})
    root = "/admin/v1/projects/" + DEMO
    usage, _ = call("admin", root + "/usage?" + window, ADMIN)
    require(usage["settled_count"] >= len(ids), "Missing usage summary")
    ledger, _ = call("admin", root + "/ledger?limit=100&" + window, ADMIN)
    charges = [x["request_id"] for x in ledger["data"] if x["kind"] == "charge" and x["delta_micro"] == -40]
    require(all(charges.count(rid) == 1 for rid in ids), "Expected a single charge per generation")
    print("OK  four settlements, 160 micro-CNY charged, no outstanding holds")


def check_prometheus():
    def scraped():
        query = urlencode({"query": 'up{chy_service=~"chy-.+"}'})
        result, _ = call("prometheus", "/api/v1/query?" + query)
        names = {x["metric"]["chy_service"] for x in result["data"]["result"] if x["value"][1] == "1"}
        return names == {"chy-api", "chy-admin", "chy-finance", "chy-worker"}

    wait_for(scraped, "Prometheus did not scrape all four services", 60)
    print("OK  Prometheus reports all four targets UP")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--skip-prometheus", action="store_true", help="Skip only the Prometheus server check")
    args = parser.parse_args()
    for service in ("api", "admin", "finance", "worker"):
        wait_for(lambda: call(service + "_metrics", "/readyz", text=True), service + " not ready", 60)
    models, _ = call("api", "/v1/models", API_KEY)
    expected = expected_models()
    require(len(models["data"]) == len(expected) and {model["id"] for model in models["data"]} == expected,
            "Unexpected local mock catalog")
    start, _ = call("api", "/v1/balance", API_KEY)
    require(start["project_id"] == DEMO and start["held_micro"] == 0, "Expected an idle local fixture")
    print("OK  readiness, catalog and demo wallet")
    control_checks()
    check_billing(generate(), start["balance_micro"])
    api, _ = call("api_metrics", "/metrics", text=True)
    worker, _ = call("worker_metrics", "/metrics", text=True)
    require("chy_http_requests_total" in api and "chy_provider_calls_total" in api, "API metrics missing")
    require("chy_queue_last_success_timestamp_seconds" in worker, "Queue metrics missing")
    print("OK  API and worker metrics")
    if not args.skip_prometheus:
        check_prometheus()


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, ValueError, KeyError, IndexError, TypeError, http.client.HTTPException) as exc:
        sys.exit(f"FAIL  {exc}")
