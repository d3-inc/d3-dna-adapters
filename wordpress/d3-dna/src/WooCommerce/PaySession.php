<?php
// A session id carries its own order, price and expiry, signed: pricing an order
// writes nothing to the shop, and no one can change what it says.

namespace D3\Dna;

final class PaySession
{
    const PRICE_HOLDS_S = 900;
    // DNA completes and reads a session after its price has lapsed.
    const KEPT_S = 3600;

    public static function create($order, $cents, $expires): string
    {
        $body = "wcp_{$order}_{$cents}_{$expires}_" . bin2hex(random_bytes(6));
        return $body . '_' . self::sign($body);
    }

    /** The order, cents and expiry of a session this shop made, or null for another's or one too old. */
    public static function read($id, $now): ?array
    {
        $session = self::parse($id);
        return $session !== null && self::isKept($session, $now) ? $session : null;
    }

    public static function isKept(array $session, $now): bool
    {
        return $session['expires'] + self::KEPT_S >= $now;
    }

    /** The same whatever its age: DNA may bring a payment for one that has run out. */
    public static function parse($id): ?array
    {
        if (!is_string($id) || preg_match('/^(wcp_([0-9]+)_([0-9]+)_([0-9]+)_[0-9a-f]{12})_([0-9a-f]{40})$/D', $id, $found) !== 1) return null;
        if (!hash_equals(self::sign($found[1]), $found[5])) return null;

        return ['order' => (int) $found[2], 'cents' => (int) $found[3], 'expires' => (int) $found[4]];
    }

    private static function sign($body): string
    {
        return substr(hash_hmac('sha256', 'd3-dna-session ' . $body, wp_salt('auth')), 0, 40);
    }
}
