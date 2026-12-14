<?php
/**
 * Plugin Name: Russia Store Connect
 * Description: WooCommerce bridge for payment, fulfillment and ERP.
 * Version: 0.1.0
 * Requires PHP: 8.4
 * Requires Plugins: woocommerce
 * Text Domain: ru-store-connect
 */

declare(strict_types=1);

if (!defined('ABSPATH')) {
    exit;
}

require_once __DIR__ . '/src/Protocol.php';
require_once __DIR__ . '/src/Bridge.php';
require_once __DIR__ . '/src/Store.php';
require_once __DIR__ . '/src/Service.php';
require_once __DIR__ . '/src/WordPress.php';

register_activation_hook(__FILE__, [RuStore\Store::class, 'install']);

add_action('before_woocommerce_init', static function (): void {
    if (class_exists(Automattic\WooCommerce\Utilities\FeaturesUtil::class)) {
        Automattic\WooCommerce\Utilities\FeaturesUtil::declare_compatibility('custom_order_tables', __FILE__, true);
    }
});

add_action('plugins_loaded', static function (): void {
    if (class_exists(WooCommerce::class)) {
        load_plugin_textdomain('ru-store-connect', false, dirname(plugin_basename(__FILE__)) . '/languages');
        RuStore\WordPress::register();
    }
}, 20);
