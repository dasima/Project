<?php

declare(strict_types=1);

foreach (['Protocol', 'Bridge', 'Store', 'Service'] as $unit) {
    require_once __DIR__ . '/../plugin/src/' . $unit . '.php';
}

use RuStore\Bridge;
use RuStore\Protocol;
use RuStore\Service;
use RuStore\Store;

// WooCommerce and WordPress I/O are test doubles. The plugin service and bridge are real.
const DB_NAME = 'test';

final class TestDatabase
{
    public string $prefix = 'wp_';
    public array $events = [];
    public function prepare(string $sql, mixed ...$args): array { return [$sql, $args]; }
    public function get_var(array $query): mixed
    {
        return str_contains($query[0], 'LOCK(') ? '1' : ($this->events[$query[1][0]] ?? null);
    }
    public function replace(string $table, array $row): int { return 1; }
    public function delete(string $table, array $where): int { return 1; }
    public function insert(string $table, array $row): int
    {
        $this->events[$row['event_hash']] = $row['fingerprint'];
        return 1;
    }
}

final class WC_Order_Item_Shipping
{
    public function get_method_id(): string { return 'ru_store_shipping'; }
    public function get_meta(string $name): string { return ['ru_service' => 'standard', 'ru_channel' => 'legacy'][$name]; }
}

final class WC_Order_Refund
{
    public function __construct(private readonly string $reason) {}
    public function get_reason(): string { return $this->reason; }
}

final class TestItem
{
    public function get_product(): self { return $this; }
    public function get_sku(): string { return 'RU-DEMO-M'; }
    public function needs_shipping(): bool { return true; }
    public function get_quantity(): int { return 1; }
}

final class WC_Order
{
    public array $state = [];
    public array $refunds = [];
    public string $status = 'pending';
    public int $captured = 0;

    public function get_id(): int { return 123; }
    public function get_payment_method(): string { return 'ru_store'; }
    public function get_status(): string { return $this->status; }
    public function update_status(string $status, string $reason): void { $this->status = $status; }
    public function needs_payment(): bool { return $this->status === 'pending'; }
    public function get_total(): string { return '150.00'; }
    public function get_currency(): string { return 'RUB'; }
    public function get_checkout_order_received_url(): string { return 'https://store.example/thanks'; }
    public function read_meta_data(bool $fresh): void {}
    public function get_meta(string $key, bool $single): array { return $this->state; }
    public function update_meta_data(string $key, array $state): void { $this->state = $state; }
    public function save_meta_data(): void {}
    public function get_items(): array { return [new TestItem()]; }
    public function get_shipping_methods(): array { return [new WC_Order_Item_Shipping()]; }
    public function get_address(string $type): array { return ['country' => 'RU', 'postcode' => '101000']; }
    public function is_paid(): bool { return $this->captured > 0; }
    public function get_date_paid(): ?int { return $this->captured ? time() : null; }
    public function payment_complete(string $external): void { ++$this->captured; $this->status = 'processing'; }
    public function get_refunds(): array { return $this->refunds; }
    public function get_remaining_refund_amount(): float { return 150.00 - 50.00 * count($this->refunds); }
}

function wc_get_order(int $id): ?WC_Order { return $id === 123 ? $GLOBALS['order'] : null; }
function wc_format_decimal(string|float $amount, int $decimals): string { return number_format((float) $amount, $decimals, '.', ''); }
function wp_generate_uuid4(): string { static $sequence = 0; return 'test-' . ++$sequence; }
function wp_remote_retrieve_response_code(array $response): int { return 200; }
function wp_remote_retrieve_body(array $response): string { return Protocol::json($response); }
function is_wp_error(mixed $result): bool { return false; }
function wc_create_refund(array $data): WC_Order_Refund
{
    return $GLOBALS['order']->refunds[] = new WC_Order_Refund($data['reason']);
}

function wp_remote_post(string $url, array $options): array
{
    $route = ltrim(parse_url($url, PHP_URL_PATH), '/');
    $data = Protocol::object($options['body']);
    $GLOBALS['requests'][] = [$route, $data];
    $GLOBALS['checkout'] = $route === 'legacy/payments/create' ? [
        'request_id' => $data['request_id'],
        'external_id' => 'legacy-123',
        'amount_minor' => $data['amount_minor'],
        'currency' => $data['currency'],
        'status' => 'pending',
        'checkout_url' => 'https://checkout.example/payment',
    ] : ($GLOBALS['checkout'] ?? []);
    return match ($route) {
        'legacy/payments/create', 'legacy/payments/status' => $GLOBALS['checkout'],
        'mabang/inventory/reserve' => ['status' => 'reserved'],
        'mabang/inventory/commit' => ['status' => 'committed'],
        'mabang/orders/upsert', 'mabang/orders/shipment' => ['status' => 'accepted'],
        'legacy/shipping/create' => [
            'request_id' => $data['request_id'], 'external_id' => 'shipment-123',
            'revision' => 1, 'status' => 'created', 'tracking_number' => '123',
        ],
        'legacy/payments/refund' => $data + ['status' => 'refunded'],
        default => throw new RuntimeException('Unexpected route ' . $route),
    };
}

function verify(bool $condition, string $label): void
{
    if (!$condition) {
        throw new RuntimeException($label);
    }
    echo "PASS {$label}\n";
}

function countCalls(string $operation): int
{
    return count(array_filter($GLOBALS['requests'], static fn (array $item): bool => $item[0] === $operation));
}

$wpdb = new TestDatabase();
$order = new WC_Order();
$requests = [];
$target = static fn (string $channel): array => [
    'url' => 'https://bridge.example/' . $channel, 'token' => str_repeat('x', 32),
    'secret' => str_repeat('s', 32), 'checkout_hosts' => ['checkout.example'],
];
putenv('RU_STORE_TARGETS=' . Protocol::json([
    'erp' => ['mabang' => $target('mabang')],
    'payment' => ['legacy' => $target('legacy'), 'direct' => $target('direct')],
    'shipping' => ['legacy' => $target('legacy'), 'direct' => $target('direct')],
]));
putenv('RU_STORE_PAYMENT_CHANNEL=legacy');
putenv('RU_STORE_SHIPPING_CHANNEL=legacy');

$service = new Service(new Store(), new Bridge());
verify($service->start(123) === 'https://checkout.example/payment', 'hosted checkout starts');
$service->start(123);
verify(countCalls('mabang/inventory/reserve') === 1 && countCalls('legacy/payments/create') === 1, 'checkout retry reuses request');

putenv('RU_STORE_PAYMENT_CHANNEL=direct');
putenv('RU_STORE_SHIPPING_CHANNEL=direct');
$paid = array_replace($checkout, ['event_id' => 'paid-1', 'order_id' => 123, 'status' => 'paid']);
$raw = Protocol::json($paid);
verify($service->receive('payment', 'legacy', $paid, $raw), 'historical channel callback accepted after switch');
verify(!$service->receive('payment', 'legacy', $paid, $raw), 'duplicate callback skipped');
$service->reconcile(123);
$service->reconcile(123);
verify($order->captured === 1 && countCalls('mabang/orders/upsert') === 1, 'payment and ERP order settled once');

$service->ship(123);
$service->ship(123);
verify(countCalls('legacy/shipping/create') === 1, 'shipment uses selected channel and is idempotent');
$shipment = array_replace($order->state['shipment'], [
    'event_id' => 'shipped-2', 'order_id' => 123, 'revision' => 2, 'status' => 'delivered',
    'history' => [['occurred_at' => time(), 'status' => 'delivered']],
]);
$service->receive('shipping', 'legacy', $shipment, Protocol::json($shipment));
$service->reconcile(123);
verify(countCalls('mabang/orders/shipment') === 1 && $order->state['shipment']['status'] === 'delivered', 'shipment revision synchronized to ERP');

$service->refund(123, 5000, 'refund-1');
$service->refund(123, 5000, 'refund-1');
verify(countCalls('legacy/payments/refund') === 1 && count($order->refunds) === 1, 'refund remains on original channel and is idempotent');
