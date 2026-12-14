<?php

declare(strict_types=1);

namespace RuStore;

final class Store
{
    public static function install(): void
    {
        global $wpdb;
        require_once ABSPATH . 'wp-admin/includes/upgrade.php';
        $charset = $wpdb->get_charset_collate();
        dbDelta("CREATE TABLE {$wpdb->prefix}ru_store_stock (
            sku_hash char(64) NOT NULL,
            qty bigint NOT NULL,
            revision bigint NOT NULL,
            PRIMARY KEY  (sku_hash)
        ) {$charset};");
        dbDelta("CREATE TABLE {$wpdb->prefix}ru_store_events (
            event_hash char(64) NOT NULL,
            fingerprint char(64) NOT NULL,
            PRIMARY KEY  (event_hash)
        ) {$charset};");
        dbDelta("CREATE TABLE {$wpdb->prefix}ru_store_jobs (
            order_id bigint NOT NULL,
            due bigint NOT NULL,
            PRIMARY KEY  (order_id),
            KEY due (due)
        ) {$charset};");
    }

    public function lock(string $scope, callable $work): mixed
    {
        global $wpdb;
        $name = 'ru:' . substr(hash('sha256', DB_NAME . ':' . $wpdb->prefix . ':' . $scope), 0, 60);
        if ((string) $wpdb->get_var($wpdb->prepare('SELECT GET_LOCK(%s, 3)', $name)) !== '1') {
            throw new \RuntimeException('An integration operation is currently busy.');
        }
        try {
            return $work();
        } finally {
            $wpdb->get_var($wpdb->prepare('SELECT RELEASE_LOCK(%s)', $name));
        }
    }

    public function stock(string $sku): ?int
    {
        global $wpdb;
        $quantity = $wpdb->get_var($wpdb->prepare(
            "SELECT qty FROM {$wpdb->prefix}ru_store_stock WHERE sku_hash = %s",
            hash('sha256', $sku)
        ));
        return $quantity === null ? null : (int) $quantity;
    }

    public function updateStock(string $sku, int $qty, int $revision): void
    {
        global $wpdb;
        $table = $wpdb->prefix . 'ru_store_stock';
        $saved = $wpdb->query($wpdb->prepare(
            "INSERT INTO {$table} (sku_hash, qty, revision) VALUES (%s, %d, %d) AS incoming
             ON DUPLICATE KEY UPDATE qty = IF(incoming.revision > {$table}.revision, incoming.qty, {$table}.qty),
             revision = GREATEST({$table}.revision, incoming.revision)",
            hash('sha256', $sku),
            $qty,
            $revision
        ));
        if ($saved === false) {
            throw new \RuntimeException('Cannot persist inventory.');
        }
    }

    public function event(string $scope, string $id, string $body, callable $work): bool
    {
        global $wpdb;
        $key = hash('sha256', $scope . ':' . $id);
        $fingerprint = hash('sha256', $body);
        $table = $wpdb->prefix . 'ru_store_events';
        return $this->lock('event:' . $key, static function () use ($wpdb, $table, $key, $fingerprint, $work): bool {
            $seen = $wpdb->get_var($wpdb->prepare("SELECT fingerprint FROM {$table} WHERE event_hash = %s", $key));
            if ($seen !== null) {
                if (!hash_equals($seen, $fingerprint)) {
                    throw new \InvalidArgumentException('Event ID reused with a different body.');
                }
                return false;
            }
            $work();
            if ($wpdb->insert($table, ['event_hash' => $key, 'fingerprint' => $fingerprint]) !== 1) {
                throw new \RuntimeException('Cannot persist webhook receipt.');
            }
            return true;
        });
    }

    public function order(int $id, callable $work): mixed
    {
        return $this->lock('order:' . $id, static function () use ($id, $work): mixed {
            $order = wc_get_order($id);
            if (!$order instanceof \WC_Order) {
                throw new \InvalidArgumentException('Order not found.');
            }
            $order->read_meta_data(true);
            $state = $order->get_meta('_ru_store', true);
            return $work($order, is_array($state) ? $state : []);
        });
    }

    public function save(\WC_Order $order, array $state): void
    {
        $order->update_meta_data('_ru_store', $state);
        $order->save_meta_data();
    }

    public function queue(int $id, int $delay = 0): void
    {
        global $wpdb;
        if ($wpdb->replace($wpdb->prefix . 'ru_store_jobs', ['order_id' => $id, 'due' => time() + $delay]) === false) {
            throw new \RuntimeException('Cannot schedule order reconciliation.');
        }
    }

    public function due(): array
    {
        global $wpdb;
        return $wpdb->get_col($wpdb->prepare(
            "SELECT order_id FROM {$wpdb->prefix}ru_store_jobs WHERE due <= %d ORDER BY due, order_id LIMIT 20",
            time()
        ));
    }

    public function finish(int $id): void
    {
        global $wpdb;
        $wpdb->delete($wpdb->prefix . 'ru_store_jobs', ['order_id' => $id]);
    }
}
