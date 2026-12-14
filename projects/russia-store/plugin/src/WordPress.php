<?php

declare(strict_types=1);

namespace RuStore;

final class WordPress
{
    public static function service(): Service
    {
        static $service;
        return $service ??= new Service(new Store(), new Bridge());
    }

    public static function register(): void
    {
        require_once __DIR__ . '/WooCommerce.php';
        add_filter('woocommerce_payment_gateways', static function (array $classes): array {
            $classes[] = Gateway::class;
            return $classes;
        });
        add_filter('woocommerce_shipping_methods', static function (array $classes): array {
            $classes['ru_store_shipping'] = Shipping::class;
            return $classes;
        });
        add_filter('woocommerce_cart_shipping_packages', static function (array $packages): array {
            foreach ($packages as &$package) {
                $package['ru_store_channel'] = self::service()->bridge->channel('shipping');
            }
            return $packages;
        });
        foreach (['product', 'product_variation'] as $type) {
            add_filter('woocommerce_' . $type . '_get_stock_status', [self::class, 'stockStatus'], 10, 2);
            add_filter('woocommerce_' . $type . '_get_stock_quantity', [self::class, 'stockQuantity'], 10, 2);
        }
        add_filter('woocommerce_can_reduce_order_stock', [self::class, 'nativeInventory'], 10, 2);
        add_filter('woocommerce_can_restore_order_stock', [self::class, 'nativeInventory'], 10, 2);
        add_filter('woocommerce_cancel_unpaid_order', static function ($allow, $order): bool {
            return $allow && !is_array($order->get_meta('_ru_store', true));
        }, 10, 2);
        add_action('action_scheduler_init', static function (): void {
            if (!as_has_scheduled_action('ru_store_tick', [], 'ru-store')) {
                as_schedule_recurring_action(time() + 60, 60, 'ru_store_tick', [], 'ru-store', true);
            }
        });
        add_action('ru_store_tick', static function (): void {
            self::service()->tick();
        });
        add_action('woocommerce_order_details_after_order_table', [self::class, 'displayTracking']);
        add_filter('woocommerce_order_actions', static function (array $actions, $order = null): array {
            if ($order instanceof \WC_Order && self::usesBridge($order)) {
                $actions['ru_store_ship'] = __('Create or retry bridge shipment', 'ru-store-connect');
                $actions['ru_store_reconcile'] = __('Recheck bridge status', 'ru-store-connect');
            }
            return $actions;
        }, 10, 2);
        add_action('woocommerce_order_action_ru_store_ship', static fn (\WC_Order $order) => self::adminAction($order, 'ship'));
        add_action('woocommerce_order_action_ru_store_reconcile', static fn (\WC_Order $order) => self::adminAction($order, 'reconcile'));
        add_action('rest_api_init', static function (): void {
            register_rest_route('ru-store/v1', '/events/(?P<kind>payment|shipping|erp)/(?P<channel>[a-z0-9_-]+)', [
                'methods' => 'POST',
                'permission_callback' => [self::class, 'authorize'],
                'callback' => [self::class, 'webhook'],
            ]);
        });
        if (defined('WP_CLI') && WP_CLI) {
            \WP_CLI::add_command('ru-store', Commands::class);
        }
    }

    public static function usesBridge(\WC_Order $order): bool
    {
        return $order->get_payment_method() === 'ru_store' || is_array($order->get_meta('_ru_store', true));
    }

    public static function nativeInventory($allow, \WC_Order $order): bool
    {
        return $allow && !self::usesBridge($order);
    }

    public static function stockStatus(string $current, \WC_Product $product): string
    {
        $qty = self::erpQuantity($product);
        return $qty === null ? $current : ($qty > 0 ? 'instock' : 'outofstock');
    }

    public static function stockQuantity($current, \WC_Product $product): mixed
    {
        return self::erpQuantity($product) ?? $current;
    }

    private static function erpQuantity(\WC_Product $product): ?int
    {
        $sku = $product->get_sku('edit');
        return $sku === '' || !$product->needs_shipping() ? null : self::service()->store->stock($sku);
    }

    public static function authorize(\WP_REST_Request $request): bool|\WP_Error
    {
        try {
            ['kind' => $kind, 'channel' => $channel] = $request->get_url_params();
            $values = self::service()->bridge->target($kind, $channel);
            if (Protocol::signed(
                $values['secret'],
                $kind . ':' . $channel,
                $request->get_header('x-ru-timestamp'),
                $request->get_body(),
                $request->get_header('x-ru-signature'),
                time()
            )) {
                return true;
            }
        } catch (\Throwable) {
            // A missing or malformed target is indistinguishable from an unauthenticated request.
        }
        return new \WP_Error('ru_denied', 'Invalid webhook signature.', ['status' => 401]);
    }

    public static function webhook(\WP_REST_Request $request): \WP_REST_Response|\WP_Error
    {
        try {
            $body = $request->get_body();
            $data = Protocol::object($body);
            ['kind' => $kind, 'channel' => $channel] = $request->get_url_params();
            $applied = self::service()->receive($kind, $channel, $data, $body);
            return new \WP_REST_Response(['accepted' => true, 'duplicate' => !$applied], 200);
        } catch (\InvalidArgumentException|\JsonException) {
            return new \WP_Error('ru_event_invalid', 'Invalid or unmatched event.', ['status' => 422]);
        } catch (\Throwable) {
            return new \WP_Error('ru_temporarily_unavailable', 'Retry the same event.', ['status' => 503]);
        }
    }

    public static function displayTracking(\WC_Order $order): void
    {
        $state = $order->get_meta('_ru_store', true);
        $shipment = is_array($state) ? $state['shipment'] ?? [] : [];
        if (empty($shipment['tracking_number'])) {
            return;
        }
        echo '<p>' . esc_html__('Tracking number', 'ru-store-connect') . ' <strong>'
            . esc_html($shipment['tracking_number']) . '</strong> · '
            . esc_html(self::trackingStatus($shipment['status'])) . '</p>';
        if (!empty($shipment['history'])) {
            echo '<ul class="ru-store-tracking">';
            foreach (array_reverse($shipment['history']) as $event) {
                $time = wp_date(get_option('date_format') . ' ' . get_option('time_format'), $event['occurred_at']);
                echo '<li><time>' . esc_html($time) . '</time> · ' . esc_html(self::trackingStatus($event['status'])) . '</li>';
            }
            echo '</ul>';
        }
    }

    private static function trackingStatus(string $status): string
    {
        return match ($status) {
            'created' => __('Shipment created', 'ru-store-connect'),
            'in_transit' => __('In transit', 'ru-store-connect'),
            'delivered' => __('Delivered', 'ru-store-connect'),
            default => __('Shipping exception', 'ru-store-connect'),
        };
    }

    private static function adminAction(\WC_Order $order, string $operation): void
    {
        try {
            self::service()->{$operation}($order->get_id());
            $order->add_order_note(__('Bridge operation completed.', 'ru-store-connect'));
        } catch (\Throwable $error) {
            $order->add_order_note(__('Bridge operation requires attention. See WooCommerce logs.', 'ru-store-connect'));
            wc_get_logger()->warning('Manual bridge operation failed.', [
                'source' => 'ru-store', 'order_id' => $order->get_id(), 'error_type' => get_class($error),
            ]);
        }
    }
}

final class Commands
{
    /** Run due payment and logistics reconciliations. */
    public function tick(): void
    {
        WordPress::service()->tick();
    }

    /** Pull a paginated inventory snapshot from the ERP bridge. */
    public function stock(): void
    {
        \WP_CLI::success('Inventory rows processed: ' . WordPress::service()->importStock());
    }

    /** Reconcile one WooCommerce order. */
    public function reconcile(array $args): void
    {
        WordPress::service()->reconcile((int) $args[0]);
        \WP_CLI::success('Reconciliation processed.');
    }

    /** Create or retry a shipment for a paid order. */
    public function ship(array $args): void
    {
        WordPress::service()->ship((int) $args[0]);
        \WP_CLI::success('Shipment recorded.');
    }

    /** Refund ORDER_ID using AMOUNT_MINOR and a stable REQUEST_ID. */
    public function refund(array $args): void
    {
        if (count($args) !== 3 || !ctype_digit($args[1])) {
            \WP_CLI::error('Usage: wp ru-store refund ORDER_ID AMOUNT_MINOR REQUEST_ID');
        }
        WordPress::service()->refund((int) $args[0], (int) $args[1], $args[2]);
        \WP_CLI::success('Refund recorded.');
    }
}
