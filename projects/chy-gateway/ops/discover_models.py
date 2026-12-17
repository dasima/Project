#!/usr/bin/env python3
"""Compare configured model IDs with provider catalogs using read-only requests."""
import argparse
import http.client
import json
import os
import re
import sys
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener

ENDPOINTS = {
    "openai": "https://api.openai.com/v1/models",
    "anthropic": "https://api.anthropic.com/v1/models",
    "deepseek": "https://api.deepseek.com/models",
    "qwen": "https://dashscope.aliyuncs.com/api/v1/models",
    "minimax": "https://api.minimax.cn/v1/models",
    "xai": "https://api.x.ai/v1/models",
}
DEFAULT_CONFIG = Path(__file__).resolve().parents[1] / "config" / "accounts.production.json"
MAX_RESPONSE = 4 << 20
MAX_PAGES = 50
NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}")
SECRET_REF = re.compile(r"CHY_PROVIDER_[A-Z][A-Z0-9_]{0,100}")
WORKSPACE = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")


def endpoint(vendor, workspace=""):
    if workspace == "":
        return ENDPOINTS[vendor]
    if vendor != "qwen" or not isinstance(workspace, str) or not WORKSPACE.fullmatch(workspace):
        raise ValueError("invalid Qwen workspace")
    return f"https://{workspace}.cn-beijing.maas.aliyuncs.com/api/v1/models"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def unique_fields(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("duplicate field")
    return obj


def read_accounts(path):
    with path.open("rb") as f:
        data = f.read((1 << 20) + 1)
    if len(data) > 1 << 20:
        raise ValueError("configuration too large")
    catalog = json.loads(data, object_pairs_hook=unique_fields)
    accounts = catalog["accounts"]
    if not isinstance(accounts, list) or not accounts:
        raise ValueError("missing accounts")
    owners, names = {}, set()
    for account in accounts:
        vendor, key_ref, name = account["provider"], account["secret_ref"], account["name"]
        if (vendor not in ENDPOINTS or not SECRET_REF.fullmatch(key_ref)
                or not NAME.fullmatch(name) or name in names
                or not isinstance(account["enabled"], bool)
                or not isinstance(account["routes"], list)
                or owners.setdefault(key_ref, vendor) != vendor):
            raise ValueError("invalid channel")
        names.add(name)
        endpoint(vendor, account.get("qwen_workspace", ""))
        for known in ENDPOINTS:
            if key_ref.startswith("CHY_PROVIDER_" + known.upper() + "_") and known != vendor:
                raise ValueError("credential belongs to a different provider")
        for route in account["routes"]:
            if not NAME.fullmatch(route["model_id"]) or not NAME.fullmatch(route["upstream_model"]):
                raise ValueError("invalid route")
    return accounts


def fetch(vendor, key, timeout, opener, workspace=""):
    """Accept complete lists only. Never trust URLs or redirects supplied by a server."""
    base = endpoint(vendor, workspace)
    models, seen = set(), set()
    total = None
    params = {"limit": 100} if vendor == "anthropic" else {}
    for number in range(1, MAX_PAGES + 1):
        if vendor == "qwen":
            params = {"page_no": number, "page_size": 100}
        url = base + ("?" + urlencode(params) if params else "")
        req = Request(url, headers={"Accept": "application/json"}, method="GET")
        if vendor == "anthropic":
            req.add_unredirected_header("X-Api-Key", key)
            req.add_header("Anthropic-Version", "2023-06-01")
        else:
            req.add_unredirected_header("Authorization", "Bearer " + key)
        with opener.open(req, timeout=timeout) as response:
            if response.status != 200:
                raise ValueError("unexpected status")
            raw = response.read(MAX_RESPONSE + 1)
        if len(raw) > MAX_RESPONSE:
            raise ValueError("response too large")
        body = json.loads(raw, object_pairs_hook=unique_fields)
        if not isinstance(body, dict) or "error" in body:
            raise ValueError("invalid model list")
        items, field = body.get("data"), "id"
        if vendor == "qwen":
            # DashScope's list API uses numbered pages, separate from Chat Completions.
            output = body.get("output")
            if body.get("success") is not True or not isinstance(output, dict):
                raise ValueError("invalid DashScope response")
            count, page, size = (output.get(k) for k in ("total", "page_no", "page_size"))
            items, field = output.get("models"), "model"
            if (not all(type(x) is int for x in (count, page, size)) or page != number
                    or not 1 <= size <= 100 or not 0 <= count <= MAX_PAGES * size
                    or (total is not None and count != total) or not isinstance(items, list)
                    or len(items) != min(size, count - len(models))):
                raise ValueError("invalid DashScope pagination")
            total = count
        if not isinstance(items, list):
            raise ValueError("invalid model list")
        for item in items:
            mid = item.get(field) if isinstance(item, dict) else None
            if (not isinstance(mid, str) or not re.fullmatch(r"[!-~]{1,512}", mid)
                    or key in mid or (vendor == "qwen" and mid in models)):
                raise ValueError("invalid model ID")
            models.add(mid)
        if vendor == "qwen":
            if len(models) == total:
                return sorted(models)
            continue
        more = body.get("has_more", False)
        if more is False:
            return sorted(models)
        # Only Anthropic uses this cursor protocol.
        cursor = body.get("last_id")
        if (vendor != "anthropic" or more is not True or not isinstance(cursor, str)
                or not NAME.fullmatch(cursor) or cursor in seen or not body["data"]
                or cursor != body["data"][-1]["id"]):
            raise ValueError("invalid cursor")
        seen.add(cursor)
        params["after_id"] = cursor
    raise ValueError("catalog page limit exceeded")


def inspect_account(account, live, timeout, opener):
    vendor = account["provider"]
    listed = None
    status = "not_checked"
    if live:
        key = os.environ.get(account["secret_ref"], "")
        if not key:
            status = "missing_key"
        elif not re.fullmatch(r"[!-~]{1,4096}", key):
            status = "invalid_key"
        else:
            try:
                listed = fetch(vendor, key, timeout, opener, account.get("qwen_workspace", ""))
                status = "ok"
            except HTTPError as exc:
                status = "http_" + str(exc.code)
                exc.close()
            except (OSError, http.client.HTTPException):
                status = "network_error"
            except (ValueError, RecursionError):
                status = "invalid_response"
    visible = set(listed or [])
    routes = [{
        "model_id": route["model_id"],
        "upstream_model": route["upstream_model"],
        "listed": route["upstream_model"] in visible if listed is not None else None,
    } for route in account["routes"]]
    return {
        "account": account["name"], "provider": vendor, "enabled": account["enabled"],
        "status": status, "routes": routes, "provider_model_ids": listed,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG, help="trusted gateway account snapshot")
    parser.add_argument("--provider", choices=sorted(ENDPOINTS))
    parser.add_argument("--account", help="exact channel name")
    parser.add_argument("--live", action="store_true", help="GET selected providers' catalogs, including disabled channels")
    parser.add_argument("--require-listed", action="store_true", help="fail if any configured model ID is absent")
    parser.add_argument("--timeout", type=int, default=10, help="socket timeout in seconds per page (1 to 60)")
    args = parser.parse_args(argv)
    if not 1 <= args.timeout <= 60 or (args.require_listed and not args.live):
        parser.error("timeout must be 1..60 and --require-listed requires --live")
    try:
        accounts = read_accounts(args.config)
    except (OSError, ValueError, KeyError, TypeError, RecursionError):
        parser.error("invalid or unreadable provider configuration")
    selected = [a for a in accounts if (not args.provider or a["provider"] == args.provider)
                and (not args.account or a["name"] == args.account)]
    if not selected:
        parser.error("no matching account")
    opener = build_opener(NoRedirect()) if args.live else None
    results = [inspect_account(a, args.live, args.timeout, opener) for a in selected]
    print(json.dumps({"mode": "live" if args.live else "offline", "accounts": results}, indent=2))
    if args.live and any(item["status"] != "ok" for item in results):
        return 1
    if args.require_listed and any(not r["listed"] for item in results for r in item["routes"]):
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
