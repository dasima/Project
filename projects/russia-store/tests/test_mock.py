import importlib.util
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


def bridge_module():
    source = Path(__file__).resolve().parents[1] / "mock" / "server.py"
    spec = importlib.util.spec_from_file_location("ru_mock", source)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


Bridge = bridge_module().Bridge


class BridgeTests(unittest.TestCase):
    def setUp(self):
        self.bridge = Bridge("http://127.0.0.1:18081")
        self.payment = {"request_id": "pay-1", "order_id": 123, "amount_minor": 15000, "currency": "RUB"}
        self.reserve = {"request_id": "pay-1", "lines": [{"sku": "RU-DEMO-L", "qty": 1}]}

    def call(self, path, data):
        return self.bridge.dispatch(path, data)

    def test_checkout_and_refund_keep_original_channel(self):
        first = self.call("legacy/payments/create", self.payment)
        self.assertEqual(first, self.call("legacy/payments/create", self.payment))
        self.assertEqual("paid", self.bridge.checkout("legacy", "pay-1", "paid"))
        self.assertEqual("uncreated", self.call("direct/payments/status", self.payment)["status"])
        refund = {"request_id": "refund-1", "external_id": first["external_id"], "amount_minor": 5000, "currency": "RUB"}
        first_refund = self.call("legacy/payments/refund", refund)
        self.assertEqual(first_refund, self.call("legacy/payments/refund", refund))
        self.assertEqual(5000, self.call("legacy/payments/status", self.payment)["refunded"])
        with self.assertRaises(ValueError):
            self.call("legacy/payments/refund", {**refund, "amount_minor": 7000})

    def test_concurrent_buyers_only_one_reserves_last_item(self):
        gate = threading.Barrier(2)

        def reserve(number):
            gate.wait()
            return self.call("mabang/inventory/reserve", {**self.reserve, "request_id": f"pay-{number}"})["status"]

        with ThreadPoolExecutor(max_workers=2) as pool:
            self.assertCountEqual(["reserved", "unavailable"], list(pool.map(reserve, (1, 2))))
        self.assertEqual((0, 2), self.bridge.stock["RU-DEMO-L"])

    def test_release_is_idempotent(self):
        self.assertEqual("reserved", self.call("mabang/inventory/reserve", self.reserve)["status"])
        self.assertEqual("reserved", self.call("mabang/inventory/reserve", self.reserve)["status"])
        for _ in range(2):
            self.assertEqual("released", self.call("mabang/inventory/release", self.reserve)["status"])
        self.assertEqual((1, 3), self.bridge.stock["RU-DEMO-L"])

    def test_commit_and_erp_order_sync(self):
        self.call("mabang/inventory/reserve", self.reserve)
        for _ in range(2):
            self.assertEqual("committed", self.call("mabang/inventory/commit", self.reserve)["status"])
            self.assertEqual("accepted", self.call("mabang/orders/upsert", self.payment)["status"])
        self.assertEqual((0, 2), self.bridge.stock["RU-DEMO-L"])
        self.assertEqual(1, len(self.bridge.orders))

    def test_shipping_quote_creation_and_erp_tracking(self):
        quote = self.call(
            "direct/shipping/quote", {"destination": {"postcode": "101000"}, "currency": "RUB"}
        )
        self.assertEqual((45000, 3, 7), (quote["amount_minor"], quote["days_min"], quote["days_max"]))
        first = self.call("direct/shipping/create", {"request_id": "ship-1"})
        self.assertEqual(first, self.call("direct/shipping/create", {"request_id": "ship-1"}))
        self.assertEqual(first, self.call("direct/shipping/status", {"request_id": "ship-1"}))
        self.call("mabang/orders/upsert", self.payment)
        self.call("mabang/orders/shipment", {**first, "order_id": 123, "revision": 3, "status": "delivered"})
        self.call("mabang/orders/shipment", {**first, "order_id": 123, "revision": 2})
        self.assertEqual("delivered", self.bridge.orders[123]["shipment"]["status"])

    def test_inventory_snapshot_uses_revisions(self):
        self.call("mabang/inventory/reserve", self.reserve)
        rows = self.call("mabang/inventory/list", {"cursor": ""})["rows"]
        self.assertIn({"sku": "RU-DEMO-L", "available": 0, "revision": 2}, rows)


if __name__ == "__main__":
    unittest.main(verbosity=2)
