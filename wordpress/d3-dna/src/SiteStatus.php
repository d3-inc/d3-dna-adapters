<?php
// What DNA says about this shop: ownership, the rule, the payout wallet.

namespace D3\Dna;

final class SiteStatus
{
    const KEPT = 'd3_dna_status';
    const KEPT_S = 60;
    // While DNA checks the shop, and after a call that failed.
    const CHANGING_S = 10;

    /** DNA's answer, or `['error' => code]`. */
    public static function read(): array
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

    public static function forget()
    {
        delete_transient(self::KEPT);
    }

    /** Whether the checkout can be tested, and up to what price. */
    public static function limitToTest(array $status): ?string
    {
        $rule = $status['rule'] ?? null;
        return ($status['ownership'] ?? null) === 'confirmed' && $rule !== null && $rule['mode'] === 'enforce' && (float) $rule['limit_usd'] >= 0.01
            ? $rule['limit_usd']
            : null;
    }

    /** Only what the screen shows, each in the shape it expects. */
    private static function known(array $answer): array
    {
        $ownership = $answer['ownership'] ?? null;
        $rule = $answer['rule'] ?? null;
        $payout = $answer['payout'] ?? null;
        $isRule = is_array($rule) && in_array($rule['mode'] ?? null, ['enforce', 'dry-run'], true) && self::isAmount($rule['limit_usd'] ?? null);
        $isPayout = is_array($payout) && is_string($payout['address'] ?? null);

        return [
            'organization' => self::text($answer['organization'] ?? null),
            'ownership' => in_array($ownership, ['checking', 'confirmed', 'taken'], true) ? $ownership : null,
            'checked_at' => strtotime(self::text($answer['checked_at'] ?? null)) ?: null,
            'rule' => $isRule ? [
                'mode' => $rule['mode'],
                'limit_usd' => $rule['limit_usd'],
                'url' => SiteApi::isSafeAddress($rule['url'] ?? null) ? $rule['url'] : null,
            ] : null,
            'payout' => $isPayout ? [
                'address' => $payout['address'],
                'network' => self::text($payout['network'] ?? null),
                'balance_usd' => self::isAmount($payout['balance_usd'] ?? null) ? $payout['balance_usd'] : null,
            ] : null,
            'test_money' => ($answer['test_money'] ?? null) === true,
        ];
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
