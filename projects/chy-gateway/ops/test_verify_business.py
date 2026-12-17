"""Offline tests. No network, Docker, credentials or third-party modules required."""
import copy
import json
import unittest
from unittest.mock import patch
import uuid

import verify_business as v


class Fixture(v.Gateway):
    def __init__(self, outcome="ok"):
        self.outcome = outcome
        self.balance = 100_000
        self.keys = []
        self.id = None
        self.status_reads = 0

    def read(self, path):
        if path == "/v1/models":
            return {"data": [{"id": "chy-mock", "currency": "CNY",
                              "max_output_tokens": 256, "context_limit": 8192,
                              "input_per_million_micro": 10_000_000,
                              "output_per_million_micro": 30_000_000}]}
        assert path == "/v1/balance"
        if self.keys and self.outcome == "read_error":
            raise OSError()
        balance = self.balance - int(self.outcome == "drift" and bool(self.keys))
        return {"project_id": v.DEMO_PROJECT, "balance_micro": balance, "held_micro": 0, "currency": "CNY"}

    def call(self, path, *, idem=None, body=None, timeout=None):
        usage = {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2}
        if body is not None:
            assert path == "/v1/chat/completions" and body["model"] == "chy-mock"
            self.keys.append(idem)
            self.id = str(uuid.uuid4())
            if self.outcome == "timeout":
                raise TimeoutError()
            if self.outcome == "throttled":
                return 429, self.id, {}
            if self.outcome in ("review", "released"):
                return 503, self.id, {}
            self.balance -= 40
            if self.outcome == "usage_drift":
                usage.update(prompt_tokens=2, total_tokens=3)
            if self.outcome == "broken":
                return 200, self.id, {}
            return 200, self.id, {"id": self.id, "model": "chy-mock", "usage": usage,
                                  "choices": [{"message": {"content": "not-for-report"}}]}
        assert path == "/v1/requests/" + self.id
        self.status_reads += 1
        if self.outcome == "read_quota" and self.status_reads == 1:
            return 429, None, {}
        state = self.outcome if self.outcome in ("review", "released") else "settled"
        if self.outcome == "pending" and self.status_reads == 1:
            state = "pending"
        charged = 0 if state == "released" else (41 if self.outcome == "overcharged" else 40)
        return 200, str(uuid.uuid4()), {"request_id": self.id, "model": "chy-mock", "status": "succeeded",
                                        "usage": usage, "settlement_status": state,
                                        "charged_micro": charged, "reserved_micro": 2000}


class VerifyBusiness(unittest.TestCase):
    def setUp(self):
        self.catalog = v.read_json(v.LOCAL_CONFIG)
        self.opts = v.options(["--samples", "3", "--fee-bps", "100", "--overhead-micro", "2"])
        sleep = patch.object(v.time, "sleep")
        sleep.start()
        self.addCleanup(sleep.stop)

    def test_charges_wallet_and_success_sample(self):
        gateway = Fixture("pending")
        result = v.verify(gateway, self.opts, self.catalog)
        self.assertTrue(result["ok"])
        self.assertEqual(len(set(gateway.keys)), 3)
        self.assertEqual(gateway.status_reads, 4)
        self.assertEqual(result["wallet"]["delta_micro"], 120)
        self.assertEqual(result["summary"]["net_profit_micro"], 111)
        self.assertEqual(result["summary"]["success_rate"], 1)
        self.assertEqual(result["summary"]["cost_source"], "configured")
        self.assertNotIn("not-for-report", json.dumps(result))
        self.assertNotIn(v.DEMO_KEY, json.dumps(result))

    def test_rounding_precision_and_invalid_amount(self):
        self.assertEqual(v.quote((1, 1), (1, 1)), 1)
        self.assertEqual(v.quote((3, 7), (100_000, 100_000)), 1)
        self.assertEqual(v.quote((1_000_000, 1), (v.MAX_RATE, 1)), v.MAX_RATE + 1)
        for invalid in (None, True, 1.0, -1):
            with self.assertRaises(v.Invalid):
                v.amount(invalid)

    def test_unknown_cost_is_not_profit(self):
        for outcome in ("timeout", "review", "released"):
            with self.subTest(outcome=outcome):
                gateway = Fixture(outcome)
                report = v.verify(gateway, self.opts, self.catalog)
                self.assertFalse(report["ok"])
                self.assertEqual(len(gateway.keys), 1)
                self.assertIsNone(report["summary"]["gross_profit_micro"])
                self.assertIsNone(report["summary"]["net_profit_micro"])
                self.assertIsNone(report["summary"]["p95_ms"])

    def test_throttled(self):
        gateway = Fixture("throttled")
        report = v.verify(gateway, self.opts, self.catalog)
        self.assertEqual(report["summary"]["errors"], {"http_429": 1})
        self.assertFalse(report["ok"])
        self.assertEqual(report["wallet"]["delta_micro"], 0)
        self.assertIsNone(report["summary"]["gross_margin"])

    def test_read_quota_retries_only_the_order_lookup(self):
        gateway = Fixture("read_quota")
        report = v.verify(gateway, self.opts, self.catalog)
        self.assertTrue(report["ok"])
        self.assertEqual(len(gateway.keys), 3)
        self.assertEqual(gateway.status_reads, 4)
        self.assertEqual(report["wallet"]["delta_micro"], 120)
        limited = Fixture("read_quota")
        limited.id = str(uuid.uuid4())
        with patch.object(v.time, "monotonic", side_effect=[0, 3]):
            with self.assertRaisesRegex(v.Invalid, "read_quota_timeout"):
                limited.read_with_backoff("/v1/requests/" + limited.id, 2)

    def test_price_and_budget_preflight(self):
        for change in ("sale", "buy", "budget", "provider"):
            opts, config, api = copy.copy(self.opts), copy.deepcopy(self.catalog), Fixture()
            model = next(x for x in config["models"] if x["model_id"] == "chy-mock")
            account = config["accounts"][0]
            route = next(r for r in account["routes"] if r["model_id"] == "chy-mock")
            if change == "sale":
                model["input_per_million_micro"] = 2
            elif change == "buy":
                route["buy_input_per_million_micro"] = None
            elif change == "budget":
                opts.budget_micro = 1
            else:
                account["provider"] = "openai"
            with self.assertRaises(v.Invalid):
                v.verify(api, opts, config)
            self.assertFalse(api.keys)

    def test_drift_detected(self):
        for outcome in ("drift", "read_error", "overcharged", "usage_drift", "broken"):
            with self.subTest(outcome=outcome):
                report = v.verify(Fixture(outcome), self.opts, self.catalog)
                self.assertFalse(report["ok"])
                self.assertFalse(report["summary"]["billing_ok"])

    def test_provider_plan_matches_model_case_and_runtime_mode(self):
        self.opts.live = True
        account = self.catalog["accounts"][0]
        route = next(r for r in account["routes"] if r["model_id"] == "chy-mock")
        for provider, upstream in (("deepseek", "deepseek-flash"), ("qwen", "qwen4-max"),
                                   ("minimax", "MiniMax-M4"), ("xai", "grok-4.6")):
            with self.subTest(provider=provider):
                account["provider"] = provider
                route["upstream_model"] = upstream
                plans, _ = v.plan(self.opts, self.catalog, Fixture().read("/v1/models"))
                self.assertEqual(plans["chy-mock"]["provider"], provider)
                self.assertEqual(plans["chy-mock"]["upstream_model"], upstream)
        for provider in ("mock", "other"):
            account["provider"] = provider
            with self.assertRaisesRegex(v.Invalid, "unexpected_provider_or_model"):
                v.plan(self.opts, self.catalog, Fixture().read("/v1/models"))

    def test_invoice_replaces_estimate_and_detects_loss(self):
        report = v.verify(Fixture(), self.opts, self.catalog)
        invoice = {"currency": "CNY", "charges": [
            {"request_id": row["request_id"], "cost_micro": 45} for row in report["requests"]]}
        result = v.reconcile(report, invoice)["summary"]
        self.assertEqual(result["cost_source"], "invoice")
        self.assertEqual(result["gross_profit_micro"], -15)
        self.assertEqual(result["net_profit_micro"], -24)
        self.assertEqual(result["cost_delta_micro"], 135)
        invoice["charges"].pop()
        with self.assertRaises(v.Invalid):
            v.reconcile(report, invoice)
        invoice["charges"].append(invoice["charges"][0])
        with self.assertRaises(v.Invalid):
            v.reconcile(report, invoice)

    def test_cli_guards(self):
        for argv in (["--live"], ["--samples", "101"], ["--max-tokens", "0"],
                     ["--model", "abc", "--model", "abc"], ["--interval", "nan"]):
            with self.assertRaises(v.Invalid):
                v.options(argv)
        for origin, token, live in (("http://example.org", v.DEMO_KEY, False),
                                    ("http://example.org", "secret", True),
                                    ("https://example.org", v.DEMO_KEY, True),
                                    ("https://a:b@example.org", "secret", True),
                                    ("https://example.org/v1", "secret", True)):
            with self.assertRaises(v.Invalid):
                v.Gateway(origin, token, 60, live)


if __name__ == "__main__":
    unittest.main()
