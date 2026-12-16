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
