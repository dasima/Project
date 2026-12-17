"""No external services, credentials or paid calls."""
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import build_preview
import check_demo_ledger
import console
import drill
import smoke

CHAT_SCRIPTS = ("chat-markdown.js", "chat-transport.js", "chat.js")


class ConsoleTests(unittest.TestCase):
    def test_scoped_endpoints(self):
        self.assertEqual(console.target("GET", "/v1/models", False), ("api", "/v1/models"))
        self.assertEqual(console.target("POST", "/v1/chat/completions", False), ("api", "/v1/chat/completions"))
        self.assertEqual(console.target("POST", "/v1/messages", False), ("api", "/v1/messages"))
        self.assertTrue(console.target("POST", "/keys", True)[1].endswith(console.DEMO_PROJECT + "/keys"))
        for method, path in (("DELETE", "/keys/" + console.SEED_KEY), ("GET", "/keys?limit=1"),
                             ("GET", "//malicious.invalid"), ("POST", "/internal/v1/credits"),
                             ("GET", "/v1/requests/../../keys"), ("POST", "/v1/balance")):
            self.assertIsNone(console.target(method, path, True))
        for path in ("/keys", "/ledger", "/usage"):
            self.assertIsNone(console.target("GET", path, False))

    def test_local_never_uses_live_credentials(self):
        with patch.dict("os.environ", {"CHY_BASE_URL": "https://gateway.invalid", "CHY_PROJECT_KEY": "secret"}):
            mode, url, token = console.settings()
            self.assertEqual((mode, url.hostname, token), ("mock", "127.0.0.1", "chy_local_only_demo_key"))
            self.assertEqual(console.settings(True)[0], "live")
        for value in ("http://gateway.invalid", "https://user:key@gateway.invalid", "https://gateway.invalid/?x"):
            with patch.dict("os.environ", {"CHY_BASE_URL": value, "CHY_PROJECT_KEY": "secret"}):
                with self.assertRaises(ValueError):
                    console.settings(True)

    def test_chat_assets(self):
        index = (console.WEB / "index.html").read_text(encoding="utf-8")
        self.assertIn('id="chatSide"', index)
        self.assertIn('<link rel="stylesheet" href="chat.css">', index)
        self.assertEqual(console.STATIC["/chat.css"], ("chat.css", "text/css"))
        for name in CHAT_SCRIPTS:
            with self.subTest(name=name):
                self.assertEqual(console.STATIC["/" + name], (name, "text/javascript"))
                self.assertLess(index.index(f'<script src="{name}">'), index.index('<script src="app.js">'))

    def test_offline_bundle(self):
        html = build_preview.build()
        self.assertIn("window.previewData=", html)
        self.assertIn("gpt-6.3-astra", html)
        self.assertNotIn("<script src=", html)
        self.assertNotIn('<link rel="stylesheet"', html)
        for name in ("chat.css", *CHAT_SCRIPTS):
            with self.subTest(name=name):
                source = (console.WEB / name).read_text(encoding="utf-8")
                self.assertTrue(source.strip())
                self.assertIn(source.replace("</script", "<\\/script"), html)
        self.assertNotIn("chy_local_only_demo_key", html)
        self.assertNotIn("local-admin-token", html)
        self.assertNotIn("__SESSION__", html)

    def test_ledger_rejects_duplicates_and_cost_mismatch(self):
        report = json.loads((console.WEB / "sample.json").read_bytes())
        rows = [dict(r, model_id=r["model"], tries=1, debits=1, debit_micro=r["charged_micro"])
                for r in report["requests"]]
        self.assertGreater(len(rows), 0)
        self.assertEqual(check_demo_ledger.check(report, rows)["verified"], len(rows))
        for change in ({"debits": 2}, {"cost_micro": 0}, {"charged_micro": 1}, {"settlement_status": "review"}):
            with self.assertRaises(ValueError):
                check_demo_ledger.check(report, [dict(rows[0], **change), *rows[1:]])

    def test_drill_requires_current_mock_catalog(self):
        rows = [{"id": model} for model in sorted(smoke.expected_models())]
        drill.check_catalog({"data": rows})
        for invalid in (rows[:-1], rows + rows[:1], rows[:-1] + [{"id": "unknown"}]):
            with self.assertRaisesRegex(RuntimeError, "Unexpected mock catalog"):
                drill.check_catalog({"data": invalid})

    def test_console_allows_full_current_mock_catalog(self):
        chosen = sorted(smoke.expected_models() - {"chy-mock"})
        self.assertTrue({"deepseek-v4-pro", "minimax-m4", "qwen4-max", "grok-4.6"} <= set(chosen))
        handler = Mock()
        with patch.object(console.subprocess, "run") as run:
            run.return_value.stdout = b'{"mode":"mock","summary":{}}'
            console.Console.verify(handler, json.dumps({"models": chosen, "samples": 5}))
            handler.answer.assert_called_with(200, {"mode": "mock", "summary": {}})
            args = run.call_args.args[0]
            self.assertEqual([args[i+1] for i, flag in enumerate(args) if flag == "--model"], chosen)
            self.assertNotIn("--live", args)
            for invalid in ([], ["absent"], [chosen[0], chosen[0]]):
                console.Console.verify(handler, json.dumps({"models": invalid, "samples": 1}))
                self.assertEqual(handler.answer.call_args.args[0], 400)
            run.assert_called_once()


if __name__ == "__main__":
    unittest.main()
