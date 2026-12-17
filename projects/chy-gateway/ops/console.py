"""Serve the local chat and developer workspaces. No third-party packages."""
import argparse
import datetime as dt
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlencode, urlsplit
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
WEB = ROOT / "console"
DEMO_PROJECT = "10000000-0000-4000-8000-000000000003"
SEED_KEY = "10000000-0000-4000-8000-000000000004"
UUID = r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"
STATIC = {"/": ("index.html", "text/html"), "/app.js": ("app.js", "text/javascript"),
          "/chat.css": ("chat.css", "text/css"), "/chat.js": ("chat.js", "text/javascript"),
          "/chat-transport.js": ("chat-transport.js", "text/javascript"),
          "/chat-markdown.js": ("chat-markdown.js", "text/javascript"),
          "/verify.css": ("verify.css", "text/css"), "/verify.js": ("verify.js", "text/javascript"),
          "/art.js": ("art.js", "text/javascript"), "/style.css": ("style.css", "text/css")}
TOKEN = secrets.token_urlsafe(32)
MEASURE = threading.Lock()


def settings(live=False):
    if live:
        url = urlsplit(os.environ.get("CHY_BASE_URL", ""))
        key = os.environ.get("CHY_PROJECT_KEY", "")
        if (url.scheme != "https" or not url.hostname or url.username is not None or url.password is not None
                or url.path not in ("", "/") or url.query or url.fragment or not key.strip()
                or not re.fullmatch(r"[A-Za-z0-9.-]+(:\d{1,5})?", url.netloc)):
            raise ValueError("Live mode needs CHY_BASE_URL (HTTPS origin) and CHY_PROJECT_KEY")
        return "live", url, key
    port = int(os.environ.get("CHY_API_PORT", 8080))
    if not 0 < port < 65536:
        raise ValueError("Invalid local port")
    return "mock", urlsplit(f"http://127.0.0.1:{port}"), "chy_local_only_demo_key"


def target(method, path, local):
    """No arbitrary destinations, forwarded identity headers, redirects or queries."""
    if method == "GET" and (path in ("/v1/balance", "/v1/models") or re.fullmatch("/v1/requests/" + UUID, path)):
        return "api", path
    if method == "POST" and path in ("/v1/chat/completions", "/v1/messages", "/v1/messages/count_tokens"):
        return "api", path
    if not local:
        return None
    base = "/admin/v1/projects/" + DEMO_PROJECT
    if method in ("GET", "POST") and path == "/keys":
        return "admin", base + "/keys" + ("?limit=100" if method == "GET" else "")
    if method == "DELETE" and re.fullmatch("/keys/" + UUID, path) and path != "/keys/" + SEED_KEY:
        return "admin", base + path
    if method == "GET" and path in ("/ledger", "/usage"):
        now = dt.datetime.now(dt.timezone.utc)
        args = {"from": (now - dt.timedelta(days=7)).isoformat(), "to": now.isoformat()}
        if path == "/ledger":
            args["limit"] = 100
        return "admin", base + path + "?" + urlencode(args)
    return None


class Console(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def headers_for(self, code, mime="application/json", size=None, trace=None):
        self.send_response(code)
        self.send_header("Content-Type", mime + "; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; "
                         "connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'")
        if size is not None:
            self.send_header("Content-Length", str(size))
        if trace and re.fullmatch(UUID, trace):
            self.send_header("X-Request-Id", trace)
        self.end_headers()

    def answer(self, code, payload):
        data = json.dumps(payload, ensure_ascii=False).encode()
        self.headers_for(code, size=len(data))
        self.wfile.write(data)

    def handle_api(self):
        if self.headers.get("Host") not in self.server.hosts:
            return self.answer(403, {"error": "仅限本机访问"})
        if self.command == "GET" and self.path in STATIC:
            name, mime = STATIC[self.path]
            raw = (WEB / name).read_bytes()
            if name == "index.html":
                raw = raw.replace(b"__SESSION__", TOKEN.encode())
            self.headers_for(200, mime, len(raw))
            self.wfile.write(raw)
            return
        if (self.headers.get("X-Chy-Console") != TOKEN or
                self.headers.get("Origin", "http://" + self.headers["Host"]) != "http://" + self.headers["Host"]):
            return self.answer(403, {"error": "请刷新控制台后重试"})
        mode, url, key = self.server.gateway
        method, path = self.command, self.path
        if path == "/session" and method == "GET":
            return self.answer(200, {"mode": mode, "base": url.geturl()})
        if path == "/sample" and method == "GET" and mode == "mock":
            sample = WEB / "sample.json"
            return self.answer(200, json.loads(sample.read_bytes()) if sample.exists() else None)
        data = None
        if method == "POST":
            length = self.headers.get("Content-Length", "")
            if not length.isdigit() or len(length) > 8 or not 0 < int(length) <= 1048576:
                return self.answer(413, {"error": "请求过大或为空"})
            if self.headers.get_content_type() != "application/json":
                return self.answer(415, {"error": "仅接受 JSON"})
            data = self.rfile.read(int(length))
        if method == "POST" and path == "/verify" and mode == "mock":
            return self.verify(data)
        endpoint = target(method, path, mode == "mock")
        if not endpoint:
            return self.answer(404, {"error": "没有此操作"})
        service, resource = endpoint
        if service == "admin":
            conn = http.client.HTTPConnection("127.0.0.1", int(os.environ.get("CHY_ADMIN_PORT", 8081)), timeout=10)
            key = "local-admin-token"
        else:
            cls = http.client.HTTPSConnection if mode == "live" else http.client.HTTPConnection
            conn = cls(url.hostname, url.port, timeout=195 if method == "POST" else 10)
        sent = False
        try:
            headers = {"Authorization": "Bearer " + key}
            if data:
                headers.update({"Content-Type": "application/json", "Idempotency-Key": str(uuid4())})
                if path.startswith("/v1/messages"):
                    headers["anthropic-version"] = "2023-06-01"
            conn.request(method, resource, body=data, headers=headers)
            response = conn.getresponse()
            stream = response.getheader("Content-Type", "").startswith("text/event-stream")
            self.headers_for(response.status, "text/event-stream" if stream else "application/json",
                             trace=response.getheader("X-Request-Id"))
            sent = True
            while block := response.read1(65536):
                self.wfile.write(block)
                self.wfile.flush()
        except (http.client.HTTPException, OSError):
            if not sent:
                self.answer(502, {"error": "网关连接失败，请检查服务地址和运行状态。"})
        finally:
            conn.close()

    def verify(self, body):
        try:
            payload = json.loads(body)
            chosen = payload["models"]
            n = payload["samples"]
            known = {m["model_id"] for m in json.loads((ROOT / "config/accounts.local.json").read_bytes())["models"]}
            if (type(n) is not int or not 1 <= n <= 5 or not isinstance(chosen, list)
                    or not 1 <= len(chosen) <= len(known) or n * len(chosen) > 100
                    or not set(chosen) <= known or len(set(chosen)) != len(chosen)):
                raise ValueError()
        except (KeyError, TypeError, ValueError):
            return self.answer(400, {"error": "请选择本地模型，设置每个模型的验证次数。"})
        if not MEASURE.acquire(False):
            return self.answer(409, {"error": "已有验证任务正在执行"})
        try:
            cmd = [sys.executable, "-B", str(ROOT / "ops/verify_business.py"), "--samples", str(n)]
            for model in chosen:
                cmd.extend(["--model", model])
            result = subprocess.run(cmd, cwd=ROOT, capture_output=True, timeout=180,
                                    env={**os.environ, "PYTHONIOENCODING": "utf-8"})
            report = json.loads(result.stdout)
            if isinstance(report, dict) and report.get("mode") == "mock" and "summary" in report:
                return self.answer(200, report)
            return self.answer(422, {"error": "预检未通过。请确认演示网关在线、模型有权限且钱包没有冻结中的请求。"})
        except (ValueError, OSError, subprocess.TimeoutExpired):
            return self.answer(503, {"error": "本地验证未完成，请先核对流水再决定是否重试。"})
        finally:
            MEASURE.release()

    do_GET = do_POST = do_DELETE = handle_api


def serve(port, live):
    server = ThreadingHTTPServer(("127.0.0.1", port), Console)
    server.gateway = settings(live)
    server.hosts = {"127.0.0.1:" + str(server.server_port), "localhost:" + str(server.server_port)}
    return server


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8787)
    parser.add_argument("--live", action="store_true", help="Connect only to the configured HTTPS gateway. Calls may be billed.")
    args = parser.parse_args()
    with serve(args.port, args.live) as server:
        print(f"chy console ({server.gateway[0]})  http://127.0.0.1:{server.server_port}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
