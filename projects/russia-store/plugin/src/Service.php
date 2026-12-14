<?php

declare(strict_types=1);

namespace RuStore;

final class Service
{
    public function __construct(public readonly Store $store, public readonly Bridge $bridge)
    {
    }

    public function start(int $orderId): string
    {
        return $this->store->order($orderId, function (\WC_Order $order, array $state): string {
            $attempt = $state['payment'] ?? null;
            $amount = $this->amount($order);
            if ($order->get_payment_method() !== 'ru_store' || !$order->needs_payment() || $amount === 0) {
                throw new \RuntimeException('Order is not payable through this gateway.');
            }
            $this->selectedShipping($order);
            if ($attempt === null) {
                $this->bridge->target('payment', $this->bridge->channel('payment'));
                $state['payment'] = $attempt = [
                    'request_id' => 'pay-' . wp_generate_uuid4(),
                    'channel' => $this->bridge->channel('payment'),
                    'status' => 'new',
                    'created_at' => time(),
                    'amount_minor' => $amount,
                    'currency' => $order->get_currency(),
                ];
                $state['lines'] = $this->lines($order);
                $this->store->queue($order->get_id());
                $this->store->save($order, $state);
            }
            if ($attempt['amount_minor'] !== $amount || $attempt['currency'] !== $order->get_currency()
                || in_array($attempt['status'], ['paid', 'closed'], true)) {
                throw new \RuntimeException('This payment attempt cannot take another payment.');
            }
            $this->reserve($order, $state);
            $target = $this->bridge->target('payment', $attempt['channel']);
            if (isset($attempt['checkout_url'])) {
                return $this->bridge->redirect($target, $attempt['checkout_url']);
            }
            $state['payment']['requested'] = true;
            $this->store->save($order, $state);
            $result = $this->bridge->send('payment', $attempt['channel'], 'payments/create', [
                'order_id' => $order->get_id(),
                'request_id' => $attempt['request_id'],
                'amount_minor' => $amount,
                'currency' => $attempt['currency'],
                'return_url' => $order->get_checkout_order_received_url(),
            ]);
            $state['payment'] = Protocol::payment($state['payment'], $result, $attempt['channel']);
            if ($state['payment']['status'] !== 'pending') {
                $this->store->save($order, $state);
                throw new \RuntimeException('Payment status is being reconciled.');
            }
            $state['payment']['checkout_url'] = $this->bridge->redirect($target, $result['checkout_url'] ?? null);
            $this->store->save($order, $state);
            return $state['payment']['checkout_url'];
        });
    }

    private function reserve(\WC_Order $order, array &$state): void
    {
        if (isset($state['reserved'])) {
            if ($state['reserved'] !== true) {
                throw new \RuntimeException('Order has insufficient stock.');
            }
            return;
        }
        $response = $this->erp('inventory/reserve', [
            'request_id' => $state['payment']['request_id'],
            'lines' => $state['lines'],
        ]);
        if (!in_array($response['status'] ?? null, ['reserved', 'unavailable'], true)) {
            throw new \RuntimeException('Invalid inventory reservation result.');
        }
        $state['reserved'] = $response['status'] === 'reserved';
        if (!$state['reserved']) {
            $state['payment']['status'] = 'closed';
        }
        $this->store->save($order, $state);
        if (!$state['reserved']) {
            throw new \RuntimeException('Order has insufficient stock.');
        }
    }

    public function quote(array $destination, array $lines): array
    {
        $channel = $this->bridge->channel('shipping');
        $currency = get_woocommerce_currency();
        $result = $this->bridge->send('shipping', $channel, 'shipping/quote', [
            'destination' => $destination,
            'lines' => $lines,
            'currency' => $currency,
        ]);
        if (($result['currency'] ?? null) !== $currency) {
            throw new \RuntimeException('Shipping quote currency does not match.');
        }
        $min = Protocol::integer($result['days_min'] ?? null, 1, 365);
        return [
            'channel' => $channel,
            'service' => Protocol::id($result['service'] ?? null),
            'amount' => Protocol::decimal(Protocol::integer($result['amount_minor'] ?? null)),
            'days_min' => $min,
            'days_max' => Protocol::integer($result['days_max'] ?? null, $min, 365),
        ];
    }

    public function ship(int $id): void
    {
        $this->store->order($id, function (\WC_Order $order, array $state) use ($id): void {
            if (!$order->is_paid() || empty($state['committed']) || empty($state['erp_sent'])
                || !in_array($order->get_status(), ['processing', 'completed'], true)) {
                throw new \RuntimeException('Only inventory-confirmed paid orders can ship.');
            }
            if (isset($state['shipment']['external_id'])) {
                return;
            }
            $address = $order->get_address('shipping');
            $method = $this->selectedShipping($order);
            $state['shipment'] ??= [
                'request_id' => 'ship-' . wp_generate_uuid4(),
                'channel' => Protocol::id($method->get_meta('ru_channel')),
            ];
            $shipment = $state['shipment'];
            $this->store->queue($id);
            $this->store->save($order, $state);
            $response = $this->bridge->send('shipping', $shipment['channel'], 'shipping/create', [
                'request_id' => $shipment['request_id'],
                'order_id' => $id,
                'service' => Protocol::id($method->get_meta('ru_service')),
                'destination' => $address,
                'lines' => $state['lines'],
            ]);
            $state['shipment'] = $this->tracking($shipment, $response, $shipment['channel']);
            $this->store->queue($id);
            $this->store->save($order, $state);
        });
    }

    private function tracking(array $shipment, array $data, string $channel): array
    {
        $revision = Protocol::integer($data['revision'] ?? null, 1);
        $external = Protocol::id($data['external_id'] ?? null);
        if ($shipment['channel'] !== $channel || $shipment['request_id'] !== ($data['request_id'] ?? null)
            || isset($shipment['external_id']) && $external !== $shipment['external_id']) {
            throw new \InvalidArgumentException('Shipment does not match the stored request.');
        }
        if ($revision <= ($shipment['revision'] ?? 0)) {
            return $shipment;
        }
        if (!in_array($data['status'] ?? null, Protocol::TRACKING_STATUSES, true)) {
            throw new \InvalidArgumentException('Unknown tracking state.');
        }
        $history = $shipment['history'] ?? [];
        $events = $data['history'] ?? [['occurred_at' => time(), 'status' => $data['status']]];
        if (!is_array($events) || !array_is_list($events) || count($events) > 100) {
            throw new \InvalidArgumentException('Invalid tracking history.');
        }
        foreach ($events as $event) {
            $occurred = Protocol::integer($event['occurred_at'] ?? null, 1, time() + 86400);
            if (!in_array($event['status'] ?? null, Protocol::TRACKING_STATUSES, true)) {
                throw new \InvalidArgumentException('Unknown tracking event.');
            }
            $history[$occurred . ':' . $event['status']] = ['occurred_at' => $occurred, 'status' => $event['status']];
        }
        uasort($history, static fn (array $first, array $second): int => $first['occurred_at'] <=> $second['occurred_at']);
        return array_replace($shipment, [
            'revision' => $revision,
            'external_id' => $external,
            'tracking_number' => Protocol::id($data['tracking_number'] ?? null),
            'status' => $data['status'],
            'history' => array_slice($history, -100, null, true),
            'updated_at' => gmdate(DATE_ATOM),
        ]);
    }

    public function receive(string $kind, string $source, array $data, string $body): bool
    {
        return $this->store->event($kind . ':' . $source, Protocol::id($data['event_id'] ?? null), $body, function () use ($kind, $source, $data): void {
            if ($kind === 'erp') {
                $this->updateStock($data);
                return;
            }
            $id = Protocol::integer($data['order_id'] ?? null, 1);
            $this->store->order($id, function (\WC_Order $order, array $state) use ($kind, $source, $data, $id): void {
                if ($kind === 'payment' && isset($state['payment'])) {
                    if (empty($state['reserved'])) {
                        throw new \InvalidArgumentException('Order has no matching inventory reservation.');
                    }
                    $state['payment'] = Protocol::payment($state['payment'], $data, $source);
                } elseif ($kind === 'shipping' && isset($state['shipment'])) {
                    $state['shipment'] = $this->tracking($state['shipment'], $data, $source);
                } else {
                    throw new \InvalidArgumentException('Order has no matching integration request.');
                }
                $this->store->queue($id);
                $this->store->save($order, $state);
            });
        });
    }

    private function updateStock(array $data): void
    {
        $sku = $data['sku'] ?? null;
        if (!is_string($sku) || $sku === '' || strlen($sku) > 128 || trim($sku) !== $sku) {
            throw new \InvalidArgumentException('Invalid inventory SKU.');
        }
        $this->store->updateStock($sku, Protocol::integer($data['available'] ?? null), Protocol::integer($data['revision'] ?? null, 1));
    }

    public function importStock(): int
    {
        $cursor = '';
        $seen = [];
        $total = 0;
        do {
            $page = $this->erp('inventory/list', ['cursor' => $cursor]);
            if (!isset($page['rows']) || !is_array($page['rows']) || !array_is_list($page['rows'])
                || count($page['rows']) > 500) {
                throw new \RuntimeException('Invalid inventory page.');
            }
            foreach ($page['rows'] as $row) {
                $this->updateStock($row);
                ++$total;
            }
            $cursor = array_key_exists('next_cursor', $page) && $page['next_cursor'] !== null
                ? Protocol::id($page['next_cursor']) : '';
            if ($cursor !== '' && isset($seen[$cursor])) {
                throw new \RuntimeException('ERP repeated an inventory cursor.');
            }
            $seen[$cursor] = true;
        } while ($cursor !== '');
        return $total;
    }

    public function tick(): void
    {
        foreach ($this->store->due() as $id) {
            try {
                if (!wc_get_order((int) $id)) {
                    $this->store->finish((int) $id);
                    continue;
                }
                $this->reconcile((int) $id);
            } catch (\Throwable $error) {
                wc_get_logger()->warning('Order reconciliation failed.', [
                    'source' => 'ru-store', 'order_id' => (int) $id, 'error_type' => get_class($error),
                ]);
            }
        }
    }

    public function reconcile(int $id): void
    {
        $this->store->order($id, function (\WC_Order $order, array $state) use ($id): void {
            $this->store->queue($id, 180);
            $attempt = $state['payment'] ?? null;
            if ($attempt === null) {
                $this->store->finish($id);
                return;
            }
            if ($attempt['status'] === 'new' && empty($attempt['requested'])) {
                if (time() - $attempt['created_at'] < 1200) {
                    return;
                }
                $state['payment']['status'] = $attempt['status'] = 'closed';
                $this->store->save($order, $state);
            }
            if (in_array($attempt['status'], ['new', 'pending'], true)) {
                $reply = $this->bridge->send('payment', $attempt['channel'], 'payments/status', [
                    'request_id' => $attempt['request_id'],
                    'order_id' => $id,
                ]);
                if (($reply['status'] ?? null) === 'uncreated') {
                    if (time() - $attempt['created_at'] < 1200 || ($reply['creation_closed'] ?? false) !== true) {
                        return;
                    }
                    $state['payment']['status'] = $attempt['status'] = 'closed';
                } else {
                    $state['payment'] = $attempt = Protocol::payment($attempt, $reply, $attempt['channel']);
                }
                $this->store->save($order, $state);
            }
            if ($attempt['status'] === 'closed') {
                if (($state['reserved'] ?? null) !== false && empty($state['released'])) {
                    $this->release($order, $state);
                }
                if ($order->needs_payment()) {
                    $order->update_status('cancelled', 'Payment attempt closed by its channel.');
                }
                $this->store->finish($id);
                return;
            }
            if ($attempt['status'] !== 'paid') {
                return;
            }
            if ($order->get_status() === 'refunded' && empty($state['committed'])) {
                if (empty($state['released'])) {
                    $this->release($order, $state);
                }
                $this->store->finish($id);
                return;
            }
            $this->settle($order, $state);
            if (isset($state['shipment']['external_id'])) {
                $shipment = $state['shipment'];
                if ($shipment['status'] !== 'delivered') {
                    $reply = $this->bridge->send('shipping', $shipment['channel'], 'shipping/status', [
                        'request_id' => $shipment['request_id'],
                        'external_id' => $shipment['external_id'],
                    ]);
                    $state['shipment'] = $shipment = $this->tracking($shipment, $reply, $shipment['channel']);
                    $this->store->save($order, $state);
                }
                if (($state['erp_shipment_revision'] ?? 0) < $shipment['revision']) {
                    $reply = $this->erp('orders/shipment', [
                        'order_id' => $id,
                        'request_id' => $shipment['request_id'],
                        'tracking_number' => $shipment['tracking_number'],
                        'revision' => $shipment['revision'],
                        'status' => $shipment['status'],
                    ]);
                    if (($reply['status'] ?? null) !== 'accepted') {
                        throw new \RuntimeException('ERP shipment synchronization is unconfirmed.');
                    }
                    $state['erp_shipment_revision'] = $shipment['revision'];
                    $this->store->save($order, $state);
                }
                if ($shipment['status'] !== 'delivered') {
                    return;
                }
            }
            $this->store->finish($id);
        });
    }

    private function settle(\WC_Order $order, array &$state): void
    {
        $attempt = $state['payment'];
        if ($this->amount($order) !== $attempt['amount_minor'] || $order->get_currency() !== $attempt['currency']) {
            throw new \RuntimeException('The captured payment no longer matches the WooCommerce order.');
        }
        if (!$order->get_date_paid()) {
            $order->payment_complete($attempt['external_id']);
            if (!$order->get_date_paid()) {
                throw new \RuntimeException('WooCommerce payment persistence failed.');
            }
        }
        if (empty($state['committed'])) {
            $response = $this->erp('inventory/commit', [
                'request_id' => $attempt['request_id'],
                'lines' => $state['lines'],
            ]);
            if (($response['status'] ?? null) !== 'committed') {
                throw new \RuntimeException('Paid order has unconfirmed inventory and is blocked from shipment.');
            }
            $state['committed'] = true;
            $this->store->save($order, $state);
        }
        if (empty($state['erp_sent']) && $order->get_status() !== 'refunded') {
            $response = $this->erp('orders/upsert', [
                'request_id' => $attempt['request_id'],
                'order_id' => $order->get_id(),
                'currency' => $attempt['currency'],
                'amount_minor' => $attempt['amount_minor'],
                'lines' => $state['lines'],
                'destination' => $order->get_address('shipping'),
            ]);
            if (($response['status'] ?? null) !== 'accepted') {
                throw new \RuntimeException('ERP order synchronization is unconfirmed.');
            }
            $state['erp_sent'] = true;
            $this->store->save($order, $state);
        }
    }

    public function refund(int $id, int $amount, string $key): void
    {
        Protocol::id($key);
        Protocol::integer($amount, 1);
        $this->store->order($id, function (\WC_Order $order, array $state) use ($id, $amount, $key): void {
            $payment = $state['payment'] ?? [];
            if (($payment['status'] ?? null) !== 'paid' || !$order->get_date_paid()) {
                throw new \RuntimeException('No captured bridge payment.');
            }
            $record = $state['refunds'][$key] ?? null;
            if ($record !== null && $record['amount'] !== $amount) {
                throw new \InvalidArgumentException('Refund request ID already has a different amount.');
            }
            foreach ($state['refunds'] ?? [] as $previousKey => $previous) {
                if ((string) $previousKey !== $key && $previous['status'] !== 'done') {
                    throw new \RuntimeException('Complete the outstanding refund using its original request ID.');
                }
            }
            if (($record['status'] ?? null) === 'done') {
                return;
            }
            if ($record === null) {
                if ($amount > Protocol::minor(wc_format_decimal($order->get_remaining_refund_amount(), 2))) {
                    throw new \InvalidArgumentException('Refund exceeds the remaining balance.');
                }
                $record = ['amount' => $amount, 'status' => 'pending', 'request_id' => 'refund-' . wp_generate_uuid4()];
                $state['refunds'][$key] = $record;
                $this->store->save($order, $state);
            }
            if ($record['status'] === 'pending') {
                $result = $this->bridge->send('payment', $payment['channel'], 'payments/refund', [
                    'request_id' => $record['request_id'],
                    'external_id' => $payment['external_id'],
                    'amount_minor' => $amount,
                    'currency' => $payment['currency'],
                ]);
                if (($result['status'] ?? null) !== 'refunded' || ($result['amount_minor'] ?? null) !== $amount
                    || ($result['request_id'] ?? null) !== $record['request_id']) {
                    throw new \RuntimeException('Refund is not confirmed. Retry using the original request ID.');
                }
                $record['status'] = 'confirmed';
                $state['refunds'][$key] = $record;
                $this->store->save($order, $state);
            }
            $reason = 'Bridge refund ' . $record['request_id'];
            $existing = array_filter($order->get_refunds(), static fn (\WC_Order_Refund $refund): bool => $refund->get_reason() === $reason);
            if (!$existing) {
                $refund = wc_create_refund([
                    'order_id' => $id,
                    'amount' => Protocol::decimal($amount),
                    'reason' => $reason,
                    'refund_payment' => false,
                    'restock_items' => false,
                ]);
                if (is_wp_error($refund)) {
                    throw new \RuntimeException('External refund succeeded, but WooCommerce refund recording needs a retry.');
                }
            }
            $state['refunds'][$key]['status'] = 'done';
            $this->store->queue($id);
            $this->store->save($order, $state);
        });
    }

    private function release(\WC_Order $order, array &$state): void
    {
        $result = $this->erp('inventory/release', ['request_id' => $state['payment']['request_id']]);
        if (($result['status'] ?? null) !== 'released') {
            throw new \RuntimeException('Inventory release is unconfirmed.');
        }
        $state['released'] = true;
        $this->store->save($order, $state);
    }

    private function selectedShipping(\WC_Order $order): \WC_Order_Item_Shipping
    {
        $methods = $order->get_shipping_methods();
        $method = reset($methods);
        if (count($methods) !== 1 || !$method instanceof \WC_Order_Item_Shipping
            || $method->get_method_id() !== 'ru_store_shipping') {
            throw new \RuntimeException('The order requires one bridge shipping package.');
        }
        Protocol::id($method->get_meta('ru_service'));
        $this->bridge->target('shipping', Protocol::id($method->get_meta('ru_channel')));
        return $method;
    }

    private function erp(string $operation, array $payload): array
    {
        return $this->bridge->send('erp', $this->bridge->channel('erp'), $operation, $payload);
    }

    private function amount(\WC_Order $order): int
    {
        return Protocol::minor(wc_format_decimal($order->get_total(), 2));
    }

    private function lines(\WC_Order $order): array
    {
        $lines = [];
        foreach ($order->get_items() as $item) {
            $product = $item->get_product();
            if (!$product || !$product->needs_shipping() || $product->get_sku() === '') {
                throw new \RuntimeException('All items require a shippable ERP SKU.');
            }
            $sku = $product->get_sku();
            $key = hash('sha256', $sku);
            $lines[$key] ??= ['sku' => $sku, 'qty' => 0];
            $lines[$key]['qty'] += Protocol::integer($item->get_quantity(), 1, 100000);
        }
        if (!$lines) {
            throw new \RuntimeException('Order has no shippable ERP items.');
        }
        return array_values($lines);
    }
}
