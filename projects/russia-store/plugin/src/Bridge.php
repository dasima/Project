<?php

declare(strict_types=1);

namespace RuStore;

final class Bridge
{
    public function target(string $target, string $channel): array
    {
        Protocol::id($channel);
        $config = Protocol::object(getenv('RU_STORE_TARGETS') ?: '{"erp":{}}');
        $values = $config[$target][$channel] ?? null;
        if (!is_array($values) || !isset($values['url'], $values['token'], $values['secret'])
            || !is_string($values['url']) || !is_string($values['token']) || !is_string($values['secret'])
            || strlen($values['token']) < 24 || strlen($values['secret']) < 32) {
            throw new \RuntimeException('Integration target is not configured.');
        }
        $url = parse_url($values['url']);
        if (!is_array($url) || empty($url['host'])
            || isset($url['user']) || isset($url['pass'])
            || isset($url['query']) || isset($url['fragment'])
            || ($url['scheme'] ?? '') !== 'https' && !$this->localDemoUrl($url)) {
            throw new \RuntimeException('Integration target must use HTTPS.');
        }
        return $values;
    }

    public function channel(string $target): string
    {
        return match ($target) {
            'payment' => getenv('RU_STORE_PAYMENT_CHANNEL') ?: 'legacy',
            'shipping' => getenv('RU_STORE_SHIPPING_CHANNEL') ?: 'legacy',
            'erp' => 'mabang',
            default => throw new \InvalidArgumentException('Unknown integration capability.'),
        };
    }

    public function send(string $target, string $channel, string $operation, array $payload): array
    {
        $values = $this->target($target, $channel);
        $response = wp_remote_post(rtrim($values['url'], '/') . '/' . $operation, [
            'timeout' => 7,
            'redirection' => 0,
            'limit_response_size' => 262144,
            'headers' => [
                'Authorization' => 'Bearer ' . $values['token'],
                'Content-Type' => 'application/json',
                'Accept' => 'application/json',
            ],
            'body' => Protocol::json($payload),
        ]);
        if (is_wp_error($response) || wp_remote_retrieve_response_code($response) !== 200) {
            throw new \RuntimeException('Integration endpoint unavailable: ' . $target . '/' . $operation);
        }
        return Protocol::object(wp_remote_retrieve_body($response));
    }

    public function redirect(array $target, mixed $value): string
    {
        $url = is_string($value) ? parse_url($value) : false;
        $allowed = $target['checkout_hosts'] ?? [];
        if (!is_array($url) || !is_array($allowed) || !in_array(strtolower($url['host'] ?? ''), $allowed, true)
            || isset($url['user']) || isset($url['pass'])
            || ($url['scheme'] ?? '') !== 'https' && !$this->localDemoUrl($url)) {
            throw new \RuntimeException('Checkout redirect host is not allowed.');
        }
        return $value;
    }

    private function localDemoUrl(array $url): bool
    {
        return getenv('RU_STORE_DEMO') === '1' && ($url['scheme'] ?? null) === 'http'
            && in_array($url['host'] ?? '', ['mock', '127.0.0.1', 'localhost'], true);
    }
}
