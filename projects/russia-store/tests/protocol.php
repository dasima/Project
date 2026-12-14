<?php

declare(strict_types=1);

require_once __DIR__ . '/../plugin/src/Protocol.php';
require_once __DIR__ . '/../plugin/src/Bridge.php';

use RuStore\Bridge;
use RuStore\Protocol;

function verify(bool $valid, string $message): void
{
    if (!$valid) {
        throw new RuntimeException($message);
    }
    echo "PASS {$message}\n";
}

function rejects(callable $callback): bool
{
    try {
        $callback();
        return false;
    } catch (InvalidArgumentException|RuntimeException|JsonException) {
        return true;
    }
}

$now = 1796850000;
$secret = str_repeat('w', 32);
$body = '{"event_id":"callback-1"}';
$signature = Protocol::signature($secret, 'payment:legacy', (string) $now, $body);
verify(Protocol::signed($secret, 'payment:legacy', (string) $now, $body, $signature, $now), 'valid signature');
verify(!Protocol::signed($secret, 'payment:direct', (string) $now, $body, $signature, $now), 'route-bound signature');
verify(!Protocol::signed($secret, 'payment:legacy', (string) $now, $body . ' ', $signature, $now), 'modified body rejected');
verify(!Protocol::signed($secret, 'payment:legacy', (string) $now, $body, $signature, $now + 301), 'expired signature rejected');
verify(Protocol::minor('123.4') === 12340 && Protocol::decimal(12340) === '123.40', 'integer money conversion');
verify(rejects(static fn () => Protocol::minor('1.005')), 'fractional minor units rejected');
verify(rejects(static fn () => Protocol::object('[1,2]')), 'JSON arrays rejected');

$attempt = ['channel' => 'legacy', 'request_id' => 'pay-1', 'amount_minor' => 12340, 'currency' => 'RUB', 'status' => 'pending'];
$paid = ['request_id' => 'pay-1', 'amount_minor' => 12340, 'currency' => 'RUB', 'external_id' => 'leg-1', 'status' => 'paid'];
$confirmed = Protocol::payment($attempt, $paid, 'legacy');
verify($confirmed['status'] === 'paid', 'matching captured payment accepted');
verify(Protocol::payment($confirmed, array_replace($paid, ['status' => 'closed']), 'legacy') === $confirmed, 'late close cannot undo paid');
verify(rejects(static fn () => Protocol::payment($attempt, $paid, 'direct')), 'historical payment uses original channel');
verify(rejects(static fn () => Protocol::payment($attempt, array_replace($paid, ['currency' => 'CNY']), 'legacy')), 'mismatched currency rejected');
verify(rejects(static fn () => Protocol::payment($attempt, array_replace($paid, ['amount_minor' => 100]), 'legacy')), 'mismatched amount rejected');

$bridge = new Bridge();
$hosts = ['checkout_hosts' => ['checkout.example']];
verify($bridge->redirect($hosts, 'https://checkout.example/payment') === 'https://checkout.example/payment', 'allowed HTTPS checkout');
verify(rejects(static fn () => $bridge->redirect($hosts, 'https://checkout.example.other/payment')), 'unlisted checkout host rejected');
verify(rejects(static fn () => $bridge->redirect($hosts, 'http://checkout.example/payment')), 'clear-text production checkout rejected');
