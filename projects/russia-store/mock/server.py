"""Local implementation of the normalized bridge contract."""

import copy
import hmac
import json
import os
import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit


class Bridge:
    def __init__(self, public_url):
        self.public_url = public_url
        self.lock = threading.Lock()
        self.stock = {"RU-DEMO-M": (5, 1), "RU-DEMO-L": (1, 1), "RU-DEMO-OUT": (0, 1)}
        self.reservations = {}
        self.payments = {}
        self.refunds = {}
        self.shipments = {}
        self.orders = {}

    def dispatch(self, path, data):
        channel, operation = path.strip("/").split("/", 1)
        if channel not in {"legacy", "direct", "mabang"}:
            raise KeyError("Unknown channel")
        with self.lock:
            if channel == "mabang":
                return copy.deepcopy(self.erp(operation, data))
            if operation.startswith("payments/"):
                return copy.deepcopy(self.payment(channel, operation, data))
            return copy.deepcopy(self.shipping(channel, operation, data))

    def payment(self, channel, operation, data):
        request_id = data["request_id"]
        key = channel, request_id
        if operation == "payments/create":
            immutable = {field: data[field] for field in ("order_id", "amount_minor", "currency")}
            payment = self.payments.setdefault(key, {
                **immutable, "request_id": request_id, "status": "pending",
                "external_id": channel + "-" + request_id,
                "checkout_url": f"{self.public_url}/checkout/{channel}/{request_id}",
                "refunded": 0,
            })
            if any(payment[field] != value for field, value in immutable.items()):
                raise ValueError("Payment request has changed")
            return payment
        if operation == "payments/status":
            return self.payments.get(key, {"status": "uncreated", "creation_closed": False})
        if operation == "payments/refund":
            payment = next(
                item for (source, _), item in self.payments.items()
                if source == channel and item["external_id"] == data["external_id"]
            )
            amount = data["amount_minor"]
            if key in self.refunds:
                refund = self.refunds[key]
                if refund["amount_minor"] != amount or refund["external_id"] != data["external_id"]:
                    raise ValueError("Refund request has changed")
                return refund
            if payment["status"] != "paid" or not 0 < amount <= payment["amount_minor"] - payment["refunded"]:
                raise ValueError("Refund exceeds captured amount")
            payment["refunded"] += amount
            self.refunds[key] = {**data, "status": "refunded"}
            return self.refunds[key]
        raise KeyError("Unknown payment operation")

    def shipping(self, channel, operation, data):
        if operation == "shipping/quote":
            if not data["destination"].get("postcode"):
                raise ValueError("Missing postcode")
            return {"service": "standard", "currency": data["currency"], "amount_minor": 45000, "days_min": 3, "days_max": 7}
        key = channel, data["request_id"]
        if operation == "shipping/create":
            return self.shipments.setdefault(key, {
                "request_id": data["request_id"], "external_id": channel + "-" + data["request_id"],
                "tracking_number": "RU-" + data["request_id"], "status": "created", "revision": 1,
            })
        if operation == "shipping/status":
            return self.shipments[key]
        raise KeyError("Unknown shipping operation")

    def erp(self, operation, data):
        if operation == "inventory/list":
            return {
                "rows": [{"sku": sku, "available": quantity, "revision": rev} for sku, (quantity, rev) in self.stock.items()],
                "next_cursor": None,
            }
        key = data.get("request_id")
        if operation == "inventory/reserve":
            lines = data["lines"]
            if key in self.reservations:
                if self.reservations[key]["lines"] != lines:
                    raise ValueError("Stock request has changed")
                return {"status": self.reservations[key]["status"]}
            available = all(self.stock.get(line["sku"], (0, 0))[0] >= line["qty"] > 0 for line in lines)
            status = "reserved" if available else "unavailable"
            if available:
                for line in lines:
                    self.adjust(line["sku"], -line["qty"])
            self.reservations[key] = {"status": status, "lines": lines}
            return {"status": status}
        if operation in {"inventory/commit", "inventory/release"}:
            reservation = self.reservations.get(key)
            if operation == "inventory/release" and reservation is None:
                return {"status": "released"}
            if reservation is None:
                raise KeyError("Unknown reservation")
            if reservation["status"] == "reserved":
                if operation == "inventory/release":
                    for line in reservation["lines"]:
                        self.adjust(line["sku"], line["qty"])
                    reservation["status"] = "released"
                else:
                    reservation["status"] = "committed"
            return {"status": reservation["status"]}
        if operation == "orders/upsert":
            self.orders.setdefault(data["order_id"], {"order": data, "shipment": None})
            return {"status": "accepted"}
        if operation == "orders/shipment":
            order = self.orders[data["order_id"]]
            if not order["shipment"] or order["shipment"]["revision"] < data["revision"]:
                order["shipment"] = data
            return {"status": "accepted"}
        raise KeyError("Unknown ERP operation")

    def adjust(self, sku, delta):
        quantity, revision = self.stock[sku]
        self.stock[sku] = (quantity + delta, revision + 1)

    def checkout(self, channel, request_id, outcome):
        with self.lock:
            payment = self.payments[channel, request_id]
            if payment["status"] == "pending":
                payment["status"] = outcome
            return payment["status"]


class Handler(BaseHTTPRequestHandler):
    bridge = Bridge(os.environ.get("RU_MOCK_PUBLIC_URL", "http://127.0.0.1:18081"))
    token = os.environ.get("RU_MOCK_TOKEN", "demo-outbound-token-local-store-only")

    def response(self, status, data, content_type="application/json"):
        body = json.dumps(data).encode() if content_type == "application/json" else data.encode()
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        match = re.fullmatch(r"/checkout/(legacy|direct)/(pay-[a-f0-9-]+)", urlsplit(self.path).path)
        if not match:
            self.response(404, {"error": "Not found"})
            return
        self.response(200, """<!doctype html><html lang="en"><meta charset="utf-8">
<title>Test checkout</title><h1>Test checkout</h1><form method="post">
<button name="outcome" value="paid">Simulate payment</button>
<button name="outcome" value="closed">Close payment</button></form></html>""", "text/html; charset=utf-8")

    def do_POST(self):
        path = urlsplit(self.path).path
        size = int(self.headers.get("Content-Length", 0))
        if not 0 < size <= 262144:
            self.response(400, {"error": "Invalid body size"})
            return
        try:
            body = self.rfile.read(size)
            match = re.fullmatch(r"/checkout/(legacy|direct)/(pay-[a-f0-9-]+)", path)
            if match:
                outcome = {b"outcome=paid": "paid", b"outcome=closed": "closed"}[body]
                settled = self.bridge.checkout(*match.groups(), outcome)
                self.response(200, f"<!doctype html><meta charset=utf-8><p>Test transaction {settled}. Return to the store order page.</p>", "text/html; charset=utf-8")
                return
            if not hmac.compare_digest(self.headers.get("Authorization", ""), "Bearer " + self.token):
                self.response(401, {"error": "Invalid token"})
                return
            self.response(200, self.bridge.dispatch(path, json.loads(body)))
        except (KeyError, StopIteration):
            self.response(404, {"error": "Unknown operation or object"})
        except (ValueError, TypeError):
            self.response(422, {"error": "Invalid input"})


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", 8080), Handler).serve_forever()
