<?php

declare(strict_types=1);

namespace RuStore;

final class Gateway extends \WC_Payment_Gateway
{
    public function __construct()
    {
        $this->id = 'ru_store';
        $this->method_title = __('Bridge payment', 'ru-store-connect');
        $this->supports = ['products'];
        $this->form_fields = [
            'enabled' => ['title' => __('Enable', 'ru-store-connect'), 'type' => 'checkbox', 'default' => 'no'],
            'title' => ['title' => __('Title', 'ru-store-connect'), 'type' => 'text', 'default' => __('Online payment', 'ru-store-connect')],
        ];
        $this->init_settings();
        $this->enabled = $this->get_option('enabled', 'no');
        $this->title = $this->get_option('title', __('Online payment', 'ru-store-connect'));
        add_action('woocommerce_update_options_payment_gateways_' . $this->id, [$this, 'process_admin_options']);
    }

    public function is_available(): bool
    {
        try {
            $bridge = WordPress::service()->bridge;
            $bridge->target('payment', $bridge->channel('payment'));
            return parent::is_available();
        } catch (\Throwable) {
            return false;
        }
    }

    public function process_payment($order_id): array
    {
        try {
            return ['result' => 'success', 'redirect' => WordPress::service()->start((int) $order_id)];
        } catch (\Throwable $error) {
            wc_get_logger()->warning('Bridge checkout could not start.', [
                'source' => 'ru-store', 'order_id' => (int) $order_id, 'error_type' => get_class($error),
            ]);
            wc_add_notice(__('Please recheck your order, or contact support before attempting another payment.', 'ru-store-connect'), 'error');
            return ['result' => 'failure'];
        }
    }
}

final class Shipping extends \WC_Shipping_Method
{
    public function __construct($instance_id = 0)
    {
        $this->id = 'ru_store_shipping';
        $this->instance_id = absint($instance_id);
        $this->method_title = __('Bridge delivery', 'ru-store-connect');
        $this->supports = ['shipping-zones', 'instance-settings'];
        $this->instance_form_fields = [
            'title' => ['title' => __('Title', 'ru-store-connect'), 'type' => 'text', 'default' => __('Delivery', 'ru-store-connect')],
        ];
        $this->title = $this->get_option('title', __('Delivery', 'ru-store-connect'));
        add_action('woocommerce_update_options_shipping_' . $this->id, [$this, 'process_admin_options']);
    }

    public function calculate_shipping($package = []): void
    {
        $destination = array_intersect_key($package['destination'] ?? [], array_flip(['country', 'state', 'postcode', 'city']));
        if (empty($destination['country']) || empty($destination['postcode'])) {
            return;
        }
        $lines = [];
        foreach ($package['contents'] ?? [] as $item) {
            $product = $item['data'];
            if ($product->needs_shipping()) {
                $lines[] = ['sku' => $product->get_sku(), 'qty' => (int) $item['quantity']];
            }
        }
        if (!$lines) {
            return;
        }
        try {
            $quote = WordPress::service()->quote($destination, $lines);
            $this->add_rate([
                'id' => $this->get_rate_id($quote['service']),
                'label' => sprintf(__('%1$s (%2$d–%3$d days)', 'ru-store-connect'), $this->title, $quote['days_min'], $quote['days_max']),
                'cost' => $quote['amount'],
                'package' => $package,
                'meta_data' => ['ru_service' => $quote['service'], 'ru_channel' => $quote['channel']],
            ]);
        } catch (\Throwable $error) {
            wc_get_logger()->warning('Bridge shipping quote unavailable.', [
                'source' => 'ru-store', 'error_type' => get_class($error),
            ]);
        }
    }
}
