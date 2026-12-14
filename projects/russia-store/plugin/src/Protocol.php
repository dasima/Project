<?php

declare(strict_types=1);

namespace RuStore;

final class Protocol
{
    public const TRACKING_STATUSES = ['created', 'in_transit', 'delivered', 'exception'];

    public static function id(mixed $value): string
    {
        if (!is_string($value) || !preg_match('/\A[A-Za-z0-9_.:-]{1,120}\z/', $value)) {
            throw new \InvalidArgumentException('Invalid identifier.');
        }
        return $value;
    }

    public static function integer(mixed $value, int $min = 0, int $max = 999999999999): int
    {
        if (!is_int($value) || $value < $min || $value > $max) {
            throw new \InvalidArgumentException('Invalid integer.');
        }
        return $value;
    }

    public static function minor(string $decimal): int
    {
        if (!preg_match('/\A(\d{1,10})(?:\.(\d{1,2}))?\z/', $decimal, $match)) {
            throw new \InvalidArgumentException('Expected a two-decimal, nonnegative amount.');
        }
        return (int) $match[1] * 100 + (int) str_pad($match[2] ?? '', 2, '0');
    }

    public static function decimal(int $minor): string
    {
        self::integer($minor);
        return sprintf('%d.%02d', intdiv($minor, 100), $minor % 100);
    }

    public static function json(array $payload): string
    {
        return json_encode($payload, JSON_THROW_ON_ERROR | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    }

    public static function object(string $json): array
    {
        $data = json_decode($json, true, 24, JSON_THROW_ON_ERROR);
        if (!is_array($data) || array_is_list($data)) {
            throw new \InvalidArgumentException('Expected a JSON object.');
        }
        return $data;
    }

    public static function signature(string $secret, string $scope, string $timestamp, string $body): string
    {
        return hash_hmac('sha256', $scope . "\n" . $timestamp . "\n" . $body, $secret);
    }

    public static function signed(
        string $secret,
        string $scope,
        string $timestamp,
        string $body,
        string $signature,
        int $now
    ): bool {
        return strlen($secret) >= 32 && ctype_digit($timestamp) && strlen($timestamp) === 10
            && abs($now - (int) $timestamp) <= 300 && strlen($body) <= 262144
            && hash_equals(self::signature($secret, $scope, $timestamp, $body), $signature);
    }

    public static function payment(array $attempt, array $result, string $source): array
    {
        if ($source !== $attempt['channel'] || ($result['request_id'] ?? null) !== $attempt['request_id']
            || ($result['amount_minor'] ?? null) !== $attempt['amount_minor']
            || ($result['currency'] ?? null) !== $attempt['currency']) {
            throw new \InvalidArgumentException('Payment data differs from the stored attempt.');
        }
        $status = $result['status'] ?? null;
        if (!in_array($status, ['pending', 'paid', 'closed'], true)) {
            throw new \InvalidArgumentException('Unknown payment status.');
        }
        $externalId = Protocol::id($result['external_id'] ?? null);
        if (isset($attempt['external_id']) && $attempt['external_id'] !== $externalId) {
            throw new \InvalidArgumentException('Payment transaction changed.');
        }
        $current = $attempt['status'];
        if (($current === 'closed' && $status === 'pending') || $current === 'paid') {
            return $attempt;
        }
        $attempt['status'] = $status;
        $attempt['external_id'] = $externalId;
        return $attempt;
    }
}
