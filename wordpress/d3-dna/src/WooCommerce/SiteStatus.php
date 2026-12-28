<?php
// What DNA says about this shop: ownership, the rule, the payout wallet.

namespace D3\Dna;

final class SiteStatus
{
    const KEPT = 'd3_dna_status';
    const KEPT_S = 60;
    // While DNA checks the shop, and after a call that failed.
    const CHANGING_S = 10;
    const UNFINISHED_SHOWN = 5;

    public static function read(): array
    {
        return self::withKeyState(self::asked());
    }

    /** DNA's API knows a key before the part of DNA that answers for the shop's visitors does. */
    private static function withKeyState(array $status): array
    {
        if (isset($status['error'])) return $status;

        $key = NewKey::state();
        if ($key === NewKey::REFUSED) return ['error' => 'invalid_key', 'unfinished' => $status['unfinished']];
        return $status + ['key' => $key];
    }

    private static function asked(): array
    {
        $key = SiteApi::key();
        if ($key === null) return ['error' => 'other_dna'];

        $for = hash('sha256', $key . SiteApi::api());
        $kept = get_transient(self::KEPT);
        if (is_array($kept) && $kept['for'] === $for) return $kept['status'];

        $answer = SiteApi::call('GET', 'status', null, $key, 5);
        $status = is_array($answer) ? self::known($answer) : ['error' => $answer];
        $settled = ($status['ownership'] ?? null) === 'confirmed';
        set_transient(self::KEPT, ['for' => $for, 'status' => $status], $settled ? self::KEPT_S : self::CHANGING_S);
        return $status;
    }

    public static function forget(): void
    {
        delete_transient(self::KEPT);
    }

    /** Whether a new key is all that keeps agents from paying. */
    public static function isGettingReady(array $status): bool
    {
        return self::isHeldUpBy(NewKey::WAITING, $status);
    }

    /** Whether agents could pay, had DNA ever said that it knows the key. */
    public static function isUnconfirmed(array $status): bool
    {
        return self::isHeldUpBy(NewKey::UNCONFIRMED, $status);
    }

    private static function isHeldUpBy($key, array $status): bool
    {
        return ($status['key'] ?? null) === $key && self::limitInUse($status) !== null && ShopSetup::isReady() && function_exists('curl_init');
    }

    public static function limitToTest(array $status): ?string
    {
        return self::isGettingReady($status) ? null : self::limitInUse($status);
    }

    private static function limitInUse(array $status): ?string
    {
        $rule = $status['rule'] ?? null;
        if (($status['ownership'] ?? null) !== 'confirmed' || $rule === null) return null;

        $isInUse = $rule['mode'] === 'enforce' && !$rule['overridden'];
        return $isInUse && (float) $rule['limit_usd'] >= 0.01 ? $rule['limit_usd'] : null;
    }

    /** Only what the screen shows, each in the shape it expects. */
    private static function known(array $answer): array
    {
        $ownership = $answer['ownership'] ?? null;
        return [
            'organization' => self::text($answer['organization'] ?? null),
            'ownership' => in_array($ownership, ['checking', 'confirmed', 'taken'], true) ? $ownership : null,
            'checked_at' => strtotime(self::text($answer['checked_at'] ?? null)) ?: null,
            'rule' => self::knownRule($answer['rule'] ?? null),
            'payout' => self::knownPayout($answer['payout'] ?? null),
            'test_money' => ($answer['test_money'] ?? null) === true,
            'unfinished' => self::knownUnfinished($answer['unfinished'] ?? null),
        ];
    }

    private static function knownRule($rule): ?array
    {
        if (!is_array($rule) || !in_array($rule['mode'] ?? null, ['enforce', 'dry-run'], true) || !self::isAmount($rule['limit_usd'] ?? null)) return null;

        return [
            'mode' => $rule['mode'],
            'limit_usd' => $rule['limit_usd'],
            'url' => self::address($rule['url'] ?? null),
            'overridden' => is_array($rule['overridden_by'] ?? null),
            'overriding_url' => self::address($rule['overridden_by']['url'] ?? null),
        ];
    }

    private static function knownPayout($payout): ?array
    {
        if (!is_array($payout) || preg_match('/^[A-Za-z0-9]{1,128}$/D', self::text($payout['address'] ?? null)) !== 1) return null;

        return [
            'address' => $payout['address'],
            'network' => self::text($payout['network'] ?? null),
            'balance_usd' => self::isAmount($payout['balance_usd'] ?? null) ? $payout['balance_usd'] : null,
        ];
    }

    /** Orders that were paid but not completed here, or null from a DNA that does not say. */
    private static function knownUnfinished($unfinished): ?array
    {
        if (!is_array($unfinished) || !is_int($unfinished['count'] ?? null) || $unfinished['count'] < 1) return null;

        $orders = [];
        foreach (array_slice(is_array($unfinished['orders'] ?? null) ? $unfinished['orders'] : [], 0, self::UNFINISHED_SHOWN) as $order) {
            if (!is_array($order)) continue;

            $orders[] = [
                'path' => self::text($order['path'] ?? null),
                'amount_usd' => self::isAmount($order['amount_usd'] ?? null) ? $order['amount_usd'] : null,
                'transaction' => preg_match('/^\w{1,128}$/D', self::text($order['transaction'] ?? null)) === 1 ? $order['transaction'] : null,
                'paid_at' => strtotime(self::text($order['paid_at'] ?? null)) ?: null,
            ];
        }
        return ['count' => $unfinished['count'], 'orders' => $orders];
    }

    private static function address($value): ?string
    {
        return SiteApi::isSafeAddress($value) ? $value : null;
    }

    private static function isAmount($value): bool
    {
        return is_string($value) && preg_match('/^\d{1,12}(?:\.\d{1,18})?$/D', $value) === 1;
    }

    private static function text($value): string
    {
        return is_string($value) ? $value : '';
    }
}
