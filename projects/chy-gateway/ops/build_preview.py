"""Build the portable, disconnected UI preview from public demo fixtures only."""
import argparse
import json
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


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("destination", type=Path, nargs="?", default=ROOT / "preview.html")
    args = parser.parse_args()
    args.destination.write_text(build(), encoding="utf-8")
    print("Offline preview ready.")
