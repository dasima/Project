#!/usr/bin/env python3
"""Run bounded, sequential probes through chy, or reconcile a saved report offline."""
import argparse
from collections import Counter, defaultdict
from datetime import datetime, timezone
import http.client
import json
import math
import os
from pathlib import Path
import re
import time
from urllib.parse import urlsplit
import uuid

if __package__:
    from .discover_models import ENDPOINTS
else:
    from discover_models import ENDPOINTS

DEMO_KEY = "chy_local_only_demo_key"
DEMO_PROJECT = "10000000-0000-4000-8000-000000000003"
LOCAL_CONFIG = Path(__file__).resolve().parents[1] / "config" / "accounts.local.json"
MESSAGES = [{"role": "user", "content": "Reply only OK."}]
# Same fixed-prompt upper estimate as internal/request.estimate, for preflight only.
INPUT_BUDGET = 32 + 16 + len(json.dumps(MESSAGES, separators=(",", ":")).encode())
MAX_RATE = (1 << 53) - 1
NETWORK_ERRORS = (OSError, http.client.HTTPException)


class Invalid(Exception):
    """Only pass controlled, non-sensitive text to the operator."""


def require(ok, reason):
    if not ok:
        raise Invalid(reason)


def amount(value):
    require(type(value) is int and value >= 0, "invalid_nonnegative_integer")
    return value


def quote(tokens, rates):
    # Round up once after combining both terms, using arbitrary-precision integers.
    return (tokens[0] * rates[0] + tokens[1] * rates[1] + 999_999) // 1_000_000


def rates(item, prefix=""):
    pair = tuple(amount(item[prefix + field + "_per_million_micro"]) for field in ("input", "output"))
    require(max(pair) <= MAX_RATE, "price_out_of_range")
    return pair


def clean_request_id(value):
    try:
        return str(uuid.UUID(value))
    except (ValueError, TypeError, AttributeError):
        return None


class Gateway:
    """Connect directly to the chosen gateway. Never follow redirects or HTTP proxies."""

    def __init__(self, base, token, timeout, live):
        u = urlsplit(base)
        require(u.hostname and u.username is None and u.password is None
                and not u.query and not u.fragment and u.path in ("", "/")
                and (u.port is None or 0 < u.port <= 65535), "invalid_gateway_origin")
        if live:
            require(u.scheme == "https" and token and token != DEMO_KEY, "live_requires_https_and_project_key")
        else:
            require(u.scheme == "http" and u.hostname in ("127.0.0.1", "::1")
                    and token == DEMO_KEY, "mock_requires_loopback_demo")
        self.token, self.origin, self.timeout = token, u, timeout

    def call(self, path, *, body=None, idem=None, timeout=None):
        cls = http.client.HTTPSConnection if self.origin.scheme == "https" else http.client.HTTPConnection
        conn = cls(self.origin.hostname, self.origin.port, timeout=min(timeout or self.timeout, self.timeout))
        headers = {"Authorization": "Bearer " + self.token, "Accept": "application/json"}
        raw = None
        if body is not None:
            headers.update({"Content-Type": "application/json", "Idempotency-Key": idem})
            raw = json.dumps(body).encode()
        try:
            conn.request("GET" if raw is None else "POST", path, raw, headers)
            res = conn.getresponse()
            rid = clean_request_id(res.getheader("X-Request-Id"))
            buf = res.read(2_000_001)
            try:
                result = json.loads(buf) if len(buf) <= 2_000_000 else None
            except (ValueError, RecursionError):
                result = None
            return res.status, rid, result if isinstance(result, dict) else {}
        finally:
            conn.close()

    def read(self, path):
        # Catalog, balances and settlement share a rolling read quota.
        # Only retry safe reads, never the generation POST.
        status, _, data = self.read_with_backoff(path, time.monotonic() + self.timeout)
        require(status == 200 and data, "preflight_http_" + str(status))
        return data

    def read_with_backoff(self, path, deadline):
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise Invalid("read_quota_timeout")
            result = self.call(path, timeout=remaining)
            if result[0] != 429:
                return result
            time.sleep(min(2, remaining))


def plan(args, catalog, visible):
    """Resolve public aliases to enabled, explicitly priced routes before any POST."""
    offers = {m["id"]: m for m in visible["data"]}
    configured = {m["model_id"]: m for m in catalog["models"]}
    require(len(offers) == len(visible["data"]) and len(configured) == len(catalog["models"]),
            "duplicate_model")
    plans = {}
    for name in args.model:
        require(name in offers and name in configured, "model_not_authorized_or_configured")
        offer = offers[name]
        require(offer["currency"] == "CNY" and rates(offer) == rates(configured[name]), "sale_price_mismatch")
        require(args.max_tokens <= offer["max_output_tokens"] and
                INPUT_BUDGET + args.max_tokens <= offer["context_limit"], "token_limit_exceeded")
        routes = [(a["provider"], r["upstream_model"], rates(r, "buy_"))
                  for a in catalog["accounts"] if a["enabled"] is True
                  for r in a["routes"] if r["model_id"] == name]
        require(len({(p, m) for p, m, _ in routes}) == 1, "missing_or_ambiguous_upstream")
        provider, upstream, _ = routes[0]
        allowed = ENDPOINTS if args.live else ("mock",)
        require(provider in allowed and upstream, "unexpected_provider_or_model")
        buy = sorted({pair for _, _, pair in routes})
        plans[name] = {"model": name, "provider": provider, "upstream_model": upstream,
                       "sell": rates(offer), "buy": buy,
                       "budget_micro": max(quote((INPUT_BUDGET, args.max_tokens), pair)
                                           for pair in buy + [rates(offer)])}
    budget = args.samples * sum(p["budget_micro"] for p in plans.values())
    require(budget <= args.budget_micro, "estimated_plan_exceeds_budget")
    return plans, budget


def usage(obj):
    inp, out = amount(obj["prompt_tokens"]), amount(obj["completion_tokens"])
    require(amount(obj["total_tokens"]) == inp + out, "invalid_token_total")
    return inp, out


def poll(api, rid, deadline):
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise Invalid("settlement_timeout")
        code, _, status = api.read_with_backoff("/v1/requests/" + rid, deadline)
        if code != 200:
            raise Invalid("status_http_" + str(code))
        if status.get("settlement_status") not in ("pending", "held"):
            return status
        time.sleep(min(0.6, remaining))


def probe(api, p, args):
    row = {"model": p["model"], "provider": p["provider"], "upstream_model": p["upstream_model"],
           "request_id": None, "idempotency_key": str(uuid.uuid4()), "http_status": None,
           "success": False, "error": None, "billing_ok": False, "billing_error": None,
           "settlement_status": None, "charged_micro": None, "expected_micro": None,
           "input_tokens": None, "output_tokens": None, "estimated_cost_micro": None,
           "cost_micro": None, "cost_source": "unknown"}
    body = {"model": p["model"], "messages": MESSAGES, "max_tokens": args.max_tokens, "stream": False}
    start = time.monotonic()
    try:
        code, rid, result = api.call("/v1/chat/completions", body=body, idem=row["idempotency_key"])
        row.update(http_status=code, request_id=rid)
    except NETWORK_ERRORS as exc:
        row["error"] = "timeout" if isinstance(exc, TimeoutError) else "transport_error"
        row["billing_error"] = "missing_request_id"
        return row
    finally:
        row["elapsed_ms"] = round((time.monotonic() - start) * 1000, 3)
    if code != 200:
        row["error"] = "http_" + str(code)
    else:
        try:
            content = result["choices"][0]["message"]["content"]
            require(rid and result["id"] == rid and result["model"] == p["model"] and
                    isinstance(content, str) and content.strip(), "invalid_completion")
            usage(result["usage"])
            row["success"] = True
        except (Invalid, TypeError, KeyError, IndexError):
            row["error"] = "invalid_completion"
    if not rid:
        row["billing_error"] = "missing_request_id"
        return row
    # These gateway-side rejections happen before a new provider attempt.
    if code in (401, 402, 403, 413, 429):
        row.update(settlement_status="not_admitted", charged_micro=0, expected_micro=0,
                   cost_micro=0, estimated_cost_micro=0, cost_source="configured", billing_ok=True)
        return row
    try:
        # Allow the 300 ms worker cycle before consuming the first read permit.
        time.sleep(0.35)
        info = poll(api, rid, time.monotonic() + args.settle_timeout)
        require(info["request_id"] == rid and info["model"] == p["model"], "status_identity_mismatch")
        state = info["settlement_status"]
        require(state in ("review", "released", "settled"), "invalid_settlement")
        row["settlement_status"] = state
        if state == "review":
            raise Invalid("manual_review")
        charged = amount(info["charged_micro"])
        row["charged_micro"] = charged
        if state == "released":
            require(code != 200 and charged == 0, "unexpected_release")
            row.update(expected_micro=0, billing_ok=True)
            return row  # A released wallet hold alone does not confirm vendor cost.
        tokens = usage(info["usage"])
        expected = quote(tokens, p["sell"])
        cost = max(quote(tokens, pair) for pair in p["buy"])
        row.update(expected_micro=expected, input_tokens=tokens[0], output_tokens=tokens[1],
                   estimated_cost_micro=cost, cost_micro=cost, cost_source="configured")
        require(charged == expected and charged <= amount(info["reserved_micro"]), "charge_mismatch")
        if code == 200:
            require(info["status"] == "succeeded" and usage(result["usage"]) == tokens,
                    "response_usage_mismatch")
        row["billing_ok"] = True
    except Invalid as exc:
        row["billing_error"] = str(exc)
    except NETWORK_ERRORS:
        row["billing_error"] = "status_unavailable"
    except (KeyError, TypeError, ValueError):
        row["billing_error"] = "invalid_status_or_usage"
    return row


def total(rows, key):
    return sum(amount(r[key]) for r in rows) if all(r[key] is not None for r in rows) else None


def stats(rows, overhead, fee):
    successful = sorted(r["elapsed_ms"] for r in rows if r["success"])
    n = len(rows)

    def percentile(q):
        return successful[math.ceil(q * len(successful)) - 1] if successful else None

    revenue, costs = total(rows, "charged_micro"), total(rows, "cost_micro")
    estimate = total(rows, "estimated_cost_micro")
    gross = revenue - costs if None not in (revenue, costs) else None
    # Fee is rounded per request so that model subtotals add up to the overall fee.
    fees = sum((r["charged_micro"] * fee + 9999) // 10000 for r in rows) if revenue is not None else None
    source = "unknown" if costs is None else ("invoice" if all(r["cost_source"] == "invoice" for r in rows)
                                              else "configured")
    contribution = gross - n * overhead - fees if gross is not None else None
    return {
        "attempted": n, "succeeded": len(successful), "success_rate": len(successful) / n,
        "errors": dict(Counter(r["error"] for r in rows if r["error"])),
        "p50_ms": percentile(.50), "p95_ms": percentile(.95),
        "billing_ok": all(r["billing_ok"] for r in rows),
        "billing_errors": dict(Counter(r["billing_error"] for r in rows if r["billing_error"])),
        "revenue_micro": revenue, "cost_micro": costs, "cost_source": source,
        "estimated_cost_micro": estimate, "unknown_cost_count": sum(r["cost_micro"] is None for r in rows),
        "cost_delta_micro": costs - estimate if source == "invoice" and estimate is not None else None,
        "gross_profit_micro": gross, "gross_margin": gross / revenue if revenue and gross is not None else None,
        "overhead_micro": n * overhead, "payment_fees_micro": fees,
        "net_profit_micro": contribution,
        "profitable": contribution > 0 if contribution is not None else None,
    }


def summarize(report):
    rows, terms = report["requests"], report["terms"]
    costs = (amount(terms["overhead_per_request_micro"]), amount(terms["fee_bps"]))
    require(rows and costs[1] <= 10000, "invalid_report")
    report["summary"] = stats(rows, *costs)
    report["summary"]["billing_ok"] &= report["wallet"]["ok"]
    groups = defaultdict(list)
    for row in rows:
        groups[row["model"]].append(row)
    report["models"] = [
        dict(model=model, provider=group[0]["provider"], upstream_model=group[0]["upstream_model"],
             **stats(group, *costs))
        for model, group in groups.items()]
    summary = report["summary"]
    report["ok"] = (not report.get("stop_reason") and summary["billing_ok"] and summary["cost_micro"] is not None
                    and summary["succeeded"] == len(rows) == report["planned"])
    if not report["ok"]:
        summary["profitable"] = None
    return report


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def reconcile(report, invoice):
    """Require one explicitly matched CNY cost per request. Never invoke a gateway."""
    require(report["version"] == 1 and invoice["currency"] == "CNY", "invalid_report_or_currency")
    mapped = {}
    for item in invoice["charges"]:
        rid = clean_request_id(item["request_id"])
        require(rid and rid not in mapped, "invalid_or_duplicate_invoice_request_id")
        mapped[rid] = amount(item["cost_micro"])
    rows = report["requests"]
    require(len(mapped) == len(rows) and set(mapped) == {r["request_id"] for r in rows},
            "invoice_request_set_mismatch")
    for row in rows:
        cost = mapped[row["request_id"]]
        row.update(cost_micro=cost, cost_source="invoice")
    report["reconciled_at"] = now()
    return summarize(report)


def verify(api, args, config):
    plans, budget = plan(args, config, api.read("/v1/models"))
    opening = api.read("/v1/balance")
    require(opening["currency"] == "CNY" and (args.live or opening["project_id"] == DEMO_PROJECT),
            "unexpected_project_or_currency")
    require(amount(opening["held_micro"]) == 0 and amount(opening["balance_micro"]) >= budget,
            "test_wallet_not_idle_or_insufficient")
    report = {"version": 1, "mode": "live" if args.live else "mock", "currency": "CNY",
              "planned": len(plans) * args.samples, "started_at": now(),
              "terms": {"budget_micro": args.budget_micro, "plan_estimate_micro": budget,
                        "fee_bps": args.fee_bps, "overhead_per_request_micro": args.overhead_micro,
                        "max_tokens": args.max_tokens, "prices": list(plans.values())},
              "requests": [], "stop_reason": None}
    rows, seen = report["requests"], set()
    for _ in range(args.samples):
        for p in plans.values():
            if rows and args.interval:
                time.sleep(args.interval)
            row = probe(api, p, args)
            rows.append(row)
            rid = row["request_id"]
            if rid and rid in seen:
                row.update(billing_ok=False, billing_error="reused_request_id")
            seen.add(rid)
            if not row["billing_ok"] or row["cost_micro"] is None:
                report["stop_reason"] = "unresolved_billing_or_cost"
            elif max(row["charged_micro"], row["cost_micro"]) > p["budget_micro"]:
                report["stop_reason"] = "sample_exceeds_preflight_estimate"
            elif row["http_status"] in (401, 402, 403, 429):
                report["stop_reason"] = "gateway_rejected"
            if report["stop_reason"]:
                break
        if report["stop_reason"]:
            break
    wallet = {"ok": False, "opening_micro": opening["balance_micro"], "closing_micro": None,
              "held_micro": None, "delta_micro": None}
    try:
        closing = api.read("/v1/balance")
        require(closing["project_id"] == opening["project_id"] and closing["currency"] == "CNY",
                "wallet_changed")
        delta = opening["balance_micro"] - amount(closing["balance_micro"])
        held = amount(closing["held_micro"])
        wallet.update(closing_micro=closing["balance_micro"], held_micro=held, delta_micro=delta,
                      ok=(held == 0 and delta == total(rows, "charged_micro")))
    except (Invalid, KeyError, TypeError, *NETWORK_ERRORS):
        wallet["error"] = "closing_balance_unavailable"
    report.update(wallet=wallet, generated_at=now())
    return summarize(report)


def options(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", action="append", help="Public alias. Repeat for multiple models.")
    parser.add_argument("--config", type=Path, help="Matching account snapshot with buy/sell rates")
    parser.add_argument("--base-url", help="Gateway origin, with no /v1 suffix")
    parser.add_argument("--live", action="store_true", help="Explicitly enable billed requests over HTTPS")
    parser.add_argument("--samples", type=int, default=3, help="Sequential requests per model")
    parser.add_argument("--interval", type=float, default=0, help="Extra seconds between requests")
    parser.add_argument("--max-tokens", type=int, default=32)
    parser.add_argument("--budget-micro", type=int, help="Preflight estimate limit in micro-CNY")
    parser.add_argument("--timeout", type=float, default=60, help="HTTP socket timeout in seconds")
    parser.add_argument("--settle-timeout", type=float, help="Settlement wait in seconds (local 70, live 15)")
    parser.add_argument("--overhead-micro", type=int, default=0, help="Allocated overhead per attempt")
    parser.add_argument("--fee-bps", type=int, default=0, help="Payment fee in basis points")
    parser.add_argument("--output", type=Path, help="Save a new JSON report (also written to stdout)")
    parser.add_argument("--reconcile", type=Path, help="Read an existing report offline")
    parser.add_argument("--invoice", type=Path, help="JSON file of matched cost per request")
    args = parser.parse_args(argv)
    if args.settle_timeout is None:
        args.settle_timeout = 15 if args.live else 70
    if args.output:
        require(not args.output.exists() and args.output.parent.is_dir(), "output_must_be_new_file")
    if args.reconcile or args.invoice:
        require(args.reconcile and args.invoice and not args.live, "reconcile_requires_report_and_invoice_only")
        return args
    if args.live:
        require(args.model and args.config and args.base_url and args.budget_micro,
                "live_requires_model_config_origin_and_budget")
    else:
        args.base_url = args.base_url or "http://127.0.0.1:" + os.getenv("CHY_API_PORT", "8080")
        args.config = args.config or LOCAL_CONFIG
        args.model = args.model or ["chy-mock"]
        if args.budget_micro is None:
            args.budget_micro = 1_000_000
    require(len(args.model) == len(set(args.model)) and
            all(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}", name) for name in args.model),
            "invalid_or_duplicate_model")
    require(1 <= args.samples and len(args.model) * args.samples <= 100 and
            1 <= args.max_tokens <= 1024 and 0 < args.timeout <= 240 and
            0 < args.settle_timeout <= 120 and 0 <= args.interval <= 120 and
            0 <= args.fee_bps <= 10_000 and 0 <= args.overhead_micro and args.budget_micro > 0,
            "invalid_bounds_maximum_100_requests")
    return args


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def main(argv=None):
    try:
        args = options(argv)
        if args.reconcile:
            report = reconcile(read_json(args.reconcile), read_json(args.invoice))
        else:
            token = os.getenv("CHY_PROJECT_KEY") if args.live else DEMO_KEY
            api = Gateway(args.base_url, token, args.timeout, args.live)
            report = verify(api, args, read_json(args.config))
        encoded = json.dumps(report, ensure_ascii=True, allow_nan=False, indent=2)
        if args.output:
            try:
                with args.output.open("x", encoding="utf-8") as target:
                    target.write(encoded + "\n")
            except OSError:
                # Never lose a completed paid run if the destination becomes unavailable.
                print(encoded)
                return 2
        print(encoded)
        return 0 if report["ok"] else 1
    except Invalid as exc:
        message = str(exc)
    except (OSError, http.client.HTTPException):
        message = "file_or_gateway_unavailable"
    except (TypeError, KeyError, IndexError, ValueError, RecursionError, AttributeError):
        message = "invalid_config_report_or_gateway_response"
    print(json.dumps({"ok": False, "error": message}))
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
