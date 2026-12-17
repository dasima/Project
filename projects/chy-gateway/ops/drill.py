#!/usr/bin/env python3
"""Exercise worker and Redis recovery only in the disposable Compose stack."""
import argparse
import json
import os
import subprocess
import sys
import uuid

from smoke import API_KEY, DEMO, MODEL, call, expected_models, require, wait_for


def check_catalog(catalog):
    ids = [model["id"] for model in catalog["data"]]
    expected = expected_models()
    require(len(ids) == len(expected) and set(ids) == expected, "Unexpected mock catalog")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--project", required=True, help="Name of the disposable chy Compose project")
    args = parser.parse_args()
    require(args.project.startswith("chy-"), "Only isolated chy test projects are supported")
    base = ["docker", "compose", "-f", "compose.yaml", "-p", args.project]

    def compose(*argv):
        return subprocess.run(base + list(argv), check=True, stdout=subprocess.PIPE, text=True).stdout

    settings = json.loads(compose("config", "--format", "json"))
    for role in ("api", "admin", "finance", "worker"):
        require(settings["services"][role]["environment"]["CHY_DEV"] == "true", "Mock mode required")
    require(set(compose("ps", "--services", "--status", "running").splitlines()) >=
            {"api", "redis", "worker", "postgres"}, "Test services must be running")
    for role in ("api", "admin", "finance", "worker"):
        port = int(os.environ.get("CHY_" + role.upper() + "_METRICS_PORT", 19090 + ("api", "admin", "finance", "worker").index(role)))
        require(compose("port", role, "9090").strip() == "127.0.0.1:" + str(port), "Wrong test project")
    require(compose("port", "api", "8080").strip() == "127.0.0.1:" + os.environ.get("CHY_API_PORT", "8080"),
            "Unexpected API binding")
    catalog = call("api", "/v1/models", API_KEY)[0]
    check_catalog(catalog)

    def wallet():
        return call("api", "/v1/balance", API_KEY)[0]

    initial = wallet()
    require(initial["project_id"] == DEMO and initial["held_micro"] == 0, "Need an idle demo project")
    payload = {"model": MODEL, "max_tokens": 24, "messages": [{"role": "user", "content": "drill"}]}
    key = str(uuid.uuid4())

    def submit(expected, idem):
        return call("api", "/v1/chat/completions", API_KEY, body=payload, idem=idem, expected=(expected,))

    try:
        compose("stop", "worker")
        _, rid = submit(200, key)
        status = "/v1/requests/" + rid
        pending = call("api", status, API_KEY)[0]
        require(pending["settlement_status"] == "pending", "Worker outage lost pending settlement")
        require(wallet()["held_micro"] == pending["reserved_micro"] > 0, "Incorrect reservation")
        require(submit(409, key)[0]["error"]["request_id"] == rid, "Duplicate was not blocked")
    finally:
        compose("start", "worker")
    wait_for(lambda: call("api", status, API_KEY)[0]["settlement_status"] == "settled", "No recovery", 20)
    final = wallet()
    require(final["balance_micro"] == initial["balance_micro"] - 40 and final["held_micro"] == 0,
            "Unexpected debit after worker recovery")
    print("OK  worker recovered the pending request exactly once")
    try:
        compose("stop", "redis")
        submit(503, str(uuid.uuid4()))
        call("api_metrics", "/readyz", expected=(503,), text=True)
        call("api_metrics", "/livez", text=True)
    finally:
        compose("start", "redis")
    wait_for(lambda: call("api_metrics", "/readyz", text=True), "API did not recover", 30)
    require(wallet() == final, "Rejected request changed balance")
    print("OK  Redis outage rejected new work and preserved the wallet")


if __name__ == "__main__":
    try:
        main()
    except (OSError, RuntimeError, ValueError, KeyError, subprocess.CalledProcessError) as exc:
        sys.exit(f"FAIL  {exc}")
