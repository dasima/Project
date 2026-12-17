"""Offline tests for the model catalog CLI. No upstream access required."""
import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.error import HTTPError

if __package__:
    from . import discover_models as cli
else:
    import discover_models as cli


class Response(io.BytesIO):
    status = 200


def page(*ids, **extra):
    return Response(json.dumps({"data": [{"id": i} for i in ids], **extra}).encode())


def dashscope_page(number, total, *ids, size=2):
    output = {"total": total, "page_no": number, "page_size": size,
              "models": [{"model": mid} for mid in ids]}
    return Response(json.dumps({"success": True, "output": output}).encode())


class DiscoveryTest(unittest.TestCase):
    def setUp(self):
        self.accounts = {a["provider"]: a for a in cli.read_accounts(cli.DEFAULT_CONFIG)}
        self.key = "only-a-test-key"
        self.opener = Mock()

    def invoke(self, *args):
        out = io.StringIO()
        with redirect_stdout(out), patch.object(cli, "build_opener", return_value=self.opener):
            code = cli.main(args)
        self.assertNotIn(self.key, out.getvalue())
        return code, json.loads(out.getvalue())

    def test_no_network_by_default_and_safe_template(self):
        code, doc = self.invoke()
        self.assertEqual((code, doc["mode"]), (0, "offline"))
        self.assertEqual(set(self.accounts), set(cli.ENDPOINTS))
        for a in doc["accounts"]:
            self.assertFalse(a["enabled"])
            self.assertEqual(a["status"], "not_checked")
            self.assertTrue(all(r["listed"] is None for r in a["routes"]))
        self.opener.open.assert_not_called()
        cfg = json.loads(cli.DEFAULT_CONFIG.read_bytes())
        self.assertEqual(cfg["grants"], [])
        self.assertTrue(all(m[k] is None for m in cfg["models"] for k in
                            ("input_per_million_micro", "output_per_million_micro")))
        self.assertTrue(all(r[k] is None for a in cfg["accounts"] for r in a["routes"] for k in
                            ("buy_input_per_million_micro", "buy_output_per_million_micro")))

    def test_missing_key_is_unknown_and_fails_live_check(self):
        with patch.dict(os.environ, {}, clear=True):
            rc, report = self.invoke("--live")
        self.assertEqual(rc, 1)
        self.assertTrue(all(a["status"] == "missing_key" for a in report["accounts"]))
        self.opener.open.assert_not_called()

    def test_exact_match_does_not_assume_new_model(self):
        with patch.dict(os.environ, {"CHY_PROVIDER_OPENAI_KEY": self.key}):
            self.opener.open.return_value = page("gpt-6.3-astra-snapshot", "gpt-6.2-astra")
            rc, report = self.invoke("--live", "--require-listed", "--provider", "openai")
        self.assertEqual(rc, 1)
        self.assertEqual(len(report["accounts"]), 1)
        matched = {r["model_id"]: r["listed"] for r in report["accounts"][0]["routes"]}
        self.assertFalse(matched["gpt-6.3-astra"])
        self.assertFalse(matched["chy-gpt"])
        self.assertTrue(matched["gpt-6.2-astra"])
        req = self.opener.open.call_args.args[0]
        self.assertEqual(req.full_url, "https://api.openai.com/v1/models")
        self.assertEqual(req.get_header("Authorization"), "Bearer " + self.key)
        self.assertNotIn("Authorization", req.headers)
        self.assertEqual(req.get_method(), "GET")

    def test_deepseek_list(self):
        self.opener.open.return_value = page("deepseek-v4-pro", "deepseek-flash", "deepseek-flash")
        with patch.dict(os.environ, {"CHY_PROVIDER_DEEPSEEK_KEY": self.key}):
            rc, report = self.invoke("--live", "--account", "deepseek-main", "--require-listed", "--timeout", "3")
        self.assertEqual(rc, 0)
        self.assertEqual(report["accounts"][0]["provider_model_ids"], ["deepseek-flash", "deepseek-v4-pro"])
        req = self.opener.open.call_args.args[0]
        self.assertEqual(req.full_url, "https://api.deepseek.com/models")
        self.assertEqual(self.opener.open.call_args.kwargs["timeout"], 3)
        self.assertEqual(req.get_header("Authorization"), "Bearer " + self.key)

    def test_anthropic_paging(self):
        self.opener.open.side_effect = [
            page("c", has_more=True, last_id="c"), page("a", "b", has_more=False)]
        self.assertEqual(cli.fetch("anthropic", self.key, 2, self.opener), ["a", "b", "c"])
        req = self.opener.open.call_args.args[0]
        self.assertEqual(req.full_url, "https://api.anthropic.com/v1/models?limit=100&after_id=c")
        self.assertEqual(req.get_header("X-api-key"), self.key)
        self.assertEqual(req.get_header("Anthropic-version"), "2023-06-01")
        self.assertIsNone(req.get_header("Authorization"))

    def test_minimax_and_xai_upstream_names(self):
        for provider, endpoint, ids in (
            ("minimax", "https://api.minimax.cn/v1/models",
             ["MiniMax-M4", "MiniMax-M4-Highspeed", "MiniMax-M3.1-Flash"]),
            ("xai", "https://api.x.ai/v1/models", ["grok-4.6"]),
        ):
            with self.subTest(provider=provider), patch.dict(
                    os.environ, {"CHY_PROVIDER_" + provider.upper() + "_KEY": self.key}):
                self.opener.open.return_value = page(*ids)
                rc, report = self.invoke("--provider", provider, "--live", "--require-listed")
                self.assertEqual(rc, 0)
                self.assertEqual(report["accounts"][0]["provider_model_ids"], sorted(ids))
                req = self.opener.open.call_args.args[0]
                self.assertEqual(req.full_url, endpoint)
                self.assertEqual(req.get_header("Authorization"), "Bearer " + self.key)
                self.assertEqual(req.get_method(), "GET")
        with patch.dict(os.environ, {"CHY_PROVIDER_MINIMAX_KEY": self.key}):
            self.opener.open.return_value = page("minimax-m4")
            rc, report = self.invoke("--provider", "minimax", "--live", "--require-listed")
            self.assertEqual(rc, 1)
            self.assertFalse(any(r["listed"] for r in report["accounts"][0]["routes"]))

    def test_dashscope_numbered_pages(self):
        self.opener.open.side_effect = [
            dashscope_page(1, 3, "qwen4-max", "qwen3.7-plus"),
            dashscope_page(2, 3, "qwen3.8-flash")]
        with patch.dict(os.environ, {"CHY_PROVIDER_QWEN_KEY": self.key}):
            rc, report = self.invoke("--provider", "qwen", "--live", "--require-listed")
        self.assertEqual(rc, 0)
        self.assertEqual(len(report["accounts"][0]["provider_model_ids"]), 3)
        self.assertEqual(self.opener.open.call_count, 2)
        for n, call in enumerate(self.opener.open.call_args_list, 1):
            req = call.args[0]
            self.assertEqual(req.full_url, f"https://dashscope.aliyuncs.com/api/v1/models?page_no={n}&page_size=100")
            self.assertEqual(req.get_header("Authorization"), "Bearer " + self.key)
            self.assertEqual(req.get_method(), "GET")

    def test_dashscope_workspace(self):
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {"CHY_PROVIDER_QWEN_KEY": self.key}):
            path = Path(tmp) / "test.json"
            account = self.accounts["qwen"]
            account["qwen_workspace"] = "ws-example"
            path.write_text(json.dumps({"accounts": [account]}), encoding="utf-8")
            self.opener.open.return_value = dashscope_page(1, 0)
            rc, _ = self.invoke("--config", str(path), "--live")
            self.assertEqual(rc, 0)
            req = self.opener.open.call_args.args[0]
            self.assertEqual(req.full_url, "https://ws-example.cn-beijing.maas.aliyuncs.com/api/v1/models?page_no=1&page_size=100")
            for bad in ("a.b", "a@fake.example/path", "-a", "a-", "ws_A", "a"*64, None):
                account["qwen_workspace"] = bad
                path.write_text(json.dumps({"accounts": [account]}), encoding="utf-8")
                with self.assertRaises(ValueError):
                    cli.read_accounts(path)
            with self.assertRaises(ValueError):
                cli.fetch("xai", self.key, 2, self.opener, "ws-test")
            self.opener.open.assert_called_once()

    def test_dashscope_incomplete_or_ambiguous_catalog(self):
        for pages in [
            [dashscope_page(1, 5, "one")],
            [dashscope_page(1, 3, "a", "b"), dashscope_page(2, 4, "c", "d")],
            [dashscope_page(1, 3, "a", "b"), dashscope_page(2, 3, "b")],
            [dashscope_page(2, 1, "a")], [dashscope_page(1, -1)],
            [dashscope_page(1, 1, self.key)], [Response(b'{"success":false,"output":{}}')],
        ]:
            self.opener.open.side_effect = pages
            with self.assertRaises(ValueError):
                cli.fetch("qwen", self.key, 2, self.opener)

    def test_broken_or_ambiguous_pages_are_never_published(self):
        for pages in [
            [page("c", has_more=True, last_id="c"), page("c", has_more=True, last_id="c")],
            [page("c", has_more=True, last_id="")], [page("c", has_more="false")],
            [page(self.key)], [Response(b'{"data":[],"data":[]}')], [Response(b'{"data":[null]}')],
            [Response(b"x" * (cli.MAX_RESPONSE + 1))],
        ]:
            self.opener.open.side_effect = pages
            with self.assertRaises(ValueError):
                cli.fetch("anthropic", self.key, 2, self.opener)

    def test_redaction_and_no_redirects(self):
        for err, status in [(TimeoutError(self.key), "network_error"),
                            (HTTPError("https://example.invalid", 403, self.key, {}, io.BytesIO()), "http_403")]:
            self.opener.open.side_effect = err
            with patch.dict(os.environ, {"CHY_PROVIDER_OPENAI_KEY": self.key}):
                rc, report = self.invoke("--live", "--provider", "openai")
            self.assertEqual(rc, 1)
            self.assertEqual(report["accounts"][0]["status"], status)
            self.assertIsNone(report["accounts"][0]["provider_model_ids"])
        self.assertIsNone(cli.NoRedirect().redirect_request(None, None, 302, "", {}, "https://example.invalid"))

    def test_foreign_secret_or_duplicate_config_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "test.json"
            for ref in ("PATH", "CHY_PROVIDER_OPENAI_KEY"):
                self.accounts["anthropic"]["secret_ref"] = ref
                path.write_text(json.dumps({"accounts": [self.accounts["anthropic"]]}), encoding="utf-8")
                with self.assertRaises(ValueError):
                    cli.read_accounts(path)
            path.write_text('{"accounts":[],"accounts":null}', encoding="utf-8")
            with self.assertRaises(ValueError):
                cli.read_accounts(path)


if __name__ == "__main__":
    unittest.main()
