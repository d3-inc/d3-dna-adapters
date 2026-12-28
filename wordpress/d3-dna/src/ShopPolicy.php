<?php
// What a shop whose payment links agents pay does otherwise with a request than
// a site without: what DNA is asked, and when WordPress answers in its place.

namespace D3\Dna;

final class ShopPolicy
{
    const SELLER_CALLS = '~^/wp-json/d3-dna/v1/ucp/(?:checkout-sessions(?:/\w+(?:/(?:complete|cancel))?)?|orders/\d+)$~D';
    const DISCOVERY_FILES = ['/.well-known/ucp', '/llms.txt', '/.well-known/x402'];
    // The host is not proved yet, the link is too long to sign, or the shop gave no price.
    const NOT_FOR_SALE = [403, 414, 503];
    const RETRY_AFTER_S = 15;
    const RETRY_DETAIL = 'This payment could not be confirmed, so the money may or may not have moved. Wait, then send this same request again with the same signed payment: it is charged once at most. If that fails a few times, stop and tell your user. Do not sign another payment while the answer is unknown.';

    /** The path WooCommerce's payment links sit under, or null: unset, or no plain path below the root. */
    public static function payPath($raw): ?string
    {
        $path = '/' . trim((string) $raw, "/ \t");
        return preg_match('~^(?:/(?!\.\.?(?:/|$))[A-Za-z0-9._\~%-]+)+$~D', $path) === 1 ? $path : null;
    }

    /**
     * A local outcome on a shop whose payment links agents pay. A link left to
     * sampling shows no price, and a rule that blocks bots would block DNA's
     * own calls to the shop, so there DNA is asked instead. `$asksMore`: a
     * query or a form, which DNA never sends there and WordPress or a plugin may act on.
     */
    public static function shopOutcome(array $local, $path, $payPath, $asksMore = false): array
    {
        if ($payPath === null) return $local;

        $ask = ['kind' => 'sample', 'ruleId' => null, 'rate' => 1.0];
        if (preg_match(self::SELLER_CALLS, (string) $path) === 1) return $asksMore ? $local : $ask;

        return $local['kind'] !== 'block' && self::isUnder($path, $payPath) ? $ask : $local;
    }

    /**
     * `/checkout//order-pay/1` is the same link. One that climbs is not: a web
     * server or WordPress, which each read the path as it was sent, would serve
     * `<parent>/..%2fx` or `/category/x/../..<parent>` as another page.
     */
    private static function isUnder($path, $parent): bool
    {
        $read = Protocol::canonicalLocalPath($path) ?? (string) $path;
        if (strncmp($read, $parent . '/', strlen($parent) + 1) !== 0) return false;

        return preg_match('~(?:/|\\\\|%2f|%5c)(?:\.|%2e){2}(?:/|\\\\|%2f|%5c|$)~i', (string) $path) !== 1;
    }

    /**
     * Whether WordPress answers in place of DNA, on a shop whose payment links
     * agents pay. Its own discovery files win over DNA's, which know nothing of
     * its catalog, and a link DNA cannot sell right now is the page people see.
     * An agent is told when to ask again (`$late`) if only the price was slow.
     */
    public static function siteAnswers($path, $status, $paying, $payPath, $wantsPage = true, $late = false): bool
    {
        if ($payPath === null || $paying) return false;

        if (in_array(rtrim($path, '/'), self::DISCOVERY_FILES, true)) return $status !== 402 && ($status < 300 || $status > 399);

        if ($status === 503 && $late && !$wantsPage) return false;

        return self::isUnder($path, $payPath) && in_array($status, self::NOT_FOR_SALE, true);
    }

    /**
     * DNA did not answer an agent that pays an order, and may have taken the money by now.
     * A site that sells its pages this way keeps the answer it always had.
     */
    public static function withRetryAdvice(array $answer, $payPath): array
    {
        if ($payPath === null) return $answer;

        $answer['body'] = Protocol::jsonEncode((object) [
            'error' => 'payment_unavailable',
            'money_moved' => 'unknown',
            'retry' => 'same_payment',
            'detail' => self::RETRY_DETAIL,
        ]);
        $answer['headers'][] = ['retry-after', (string) self::RETRY_AFTER_S];
        return $answer;
    }

    /**
     * WooCommerce acts on `wc-ajax` without telling WordPress. The names left
     * out show the same page, and payment companies send some of them back.
     */
    public static function namesAnotherPage(array $given, array $publicVars): bool
    {
        $names = array_map('strval', array_keys($given));
        $routing = array_intersect($names, array_merge($publicVars, ['wc-ajax']));
        return array_diff($routing, ['lang', 'error', 'order', 'orderby']) !== [];
    }

    /** Whether a browser is asking. One that takes anything is not: most agents send the same. */
    public static function wantsPage(array $byName): bool
    {
        return stripos($byName['accept'] ?? '', 'text/html') !== false || strpos($byName['user-agent'] ?? '', 'Mozilla/') !== false;
    }

    /** DNA names its own checkout on every page it passes; a shop with a pay path has WooCommerce's. */
    public static function withoutDiscovery(array $headers, $payPath): array
    {
        if ($payPath === null) return $headers;

        return array_filter($headers, function ($name) {
            return !in_array(strtolower($name), ['link', 'x-agent-checkout'], true);
        }, ARRAY_FILTER_USE_KEY);
    }
}
