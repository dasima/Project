"""Build the portable, disconnected UI preview from public demo fixtures only."""
import argparse
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WEB = ROOT / "console"


def build():
    catalog = json.loads((ROOT / "config/accounts.local.json").read_bytes())
    sample = json.loads((WEB / "sample.json").read_bytes())
    if sample["mode"] != "mock" or any(a["provider"] != "mock" for a in catalog["accounts"]):
        raise ValueError("Only mock fixtures can be embedded")
    models = [{"id": m["model_id"], **{k: m[k] for k in ("context_limit", "max_output_tokens",
               "input_per_million_micro", "output_per_million_micro")}} for m in catalog["models"]]
    html = (WEB / "index.html").read_text(encoding="utf-8").replace("__SESSION__", "")
    for name in ("style.css", "verify.css", "chat.css"):
        html = html.replace(f'<link rel="stylesheet" href="{name}">',
                            "<style>" + (WEB / name).read_text(encoding="utf-8") + "</style>")
    data = json.dumps({"models": models, "report": sample}, ensure_ascii=False).replace("<", "\\u003c")
    html = html.replace("</head>", "<script>window.previewData=" + data + ";</script></head>")
    for name in ("art.js", "verify.js", "chat-markdown.js", "chat-transport.js", "chat.js", "app.js"):
        script = (WEB / name).read_text(encoding="utf-8").replace("</script", "<\\/script")
        html = html.replace(f'<script src="{name}"></script>', "<script>" + script + "</script>")
    for name in ("ICON-LICENSE.md", "BRAND-LICENSE.md"):
        html += "\n<!--\n" + (WEB / name).read_text(encoding="utf-8").replace("--", "- -") + "\n-->"
    return html


def serve_preview(html, port):
    """Offer only the generated HTML file, never a directory or a proxy."""
    data = html.encode("utf-8")

    class Preview(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path != "/" or self.headers.get("Host") not in {
                f"127.0.0.1:{port}", f"localhost:{port}"
            }:
                return self.send_error(404)
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; "
                             "style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; base-uri 'none'")
            self.end_headers()
            self.wfile.write(data)

    with ThreadingHTTPServer(("127.0.0.1", port), Preview) as server:
        print(f"Offline preview at http://127.0.0.1:{port}/", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path, nargs="?", default=ROOT / "preview.html")
    parser.add_argument("--serve", type=int, metavar="PORT", help="Serve the same preview on loopback")
    args = parser.parse_args()
    if args.serve is not None and not 1 <= args.serve <= 65535:
        parser.error("invalid port")
    html = build()
    args.destination.write_text(html, encoding="utf-8")
    print("Offline preview ready.")
    if args.serve:
        serve_preview(html, args.serve)
