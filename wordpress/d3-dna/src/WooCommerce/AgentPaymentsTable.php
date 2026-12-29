<?php
// The table on WooCommerce > Agent payments: which rows a shop sees, and what each says.

namespace D3\Dna;

final class AgentPaymentsTable
{
    const LIMIT_MS = 4000;
    const CLOSE_MS = 3000;

    /** `$last` is the last checkout test's result, `$canTest` whether another can run. */
    public static function render(array $status, ?array $last, bool $canTest): void
    {
        if (($status['ownership'] ?? null) === 'checking') $rows = self::rowsWhileChecking($status);
        elseif (SiteStatus::isGettingReady($status)) $rows = self::rowsWhileGettingReady($status);
        else $rows = self::rows($status, $last, $canTest);
        self::show($rows);
    }

    private static function rowsWhileChecking(array $status): array
    {
        return [self::connectionRow($status, 'Done'), self::ruleRow($status), self::ownershipRow($status)];
    }

    private static function rowsWhileGettingReady(array $status): array
    {
        return array_merge(self::rowsWhileChecking($status), [['Agent payments', "DNA is starting to use this shop's new key", '', 'Getting ready', 'warn']]);
    }

    private static function rowsWhileUnconfirmed(array $status): array
    {
        return array_merge(self::rowsWhileChecking($status), [['Agent payments', "DNA hasn't confirmed this shop's key", '', 'Not confirmed', 'warn']]);
    }

    private static function rows(array $status, ?array $last, bool $canTest): array
    {
        $rows = [self::connectionRow($status, 'Working')];
        if (SiteStatus::isUnconfirmed($status)) $rows = self::rowsWhileUnconfirmed($status);
        elseif (!isset($status['error'])) array_push($rows, self::ownershipRow($status), self::payoutRow($status), self::limitRow($status));
        if ($canTest || $last !== null) $rows[] = self::speedRow($last);
        return $rows;
    }

    /** Each row is a label, its text, a note under it, a state and that state's tone. The text and the note are HTML. */
    private static function show(array $rows): void
    {
        echo '<table class="widefat"><tbody>';
        foreach ($rows as list($label, $text, $note, $state, $tone)) {
            echo '<tr><th scope="row">' . esc_html($label) . '</th><td>' . $text . ($note === '' ? '' : '<p class="description">' . $note . '</p>') . '</td>';
            echo '<td class="d3-dna-state d3-dna-' . esc_attr($tone) . '">' . esc_html($state) . '</td></tr>';
        }
        echo '</tbody></table>';
    }

    private static function connectionRow(array $status, $done): array
    {
        $error = $status['error'] ?? null;
        if ($error !== null) {
            $states = ['invalid_key' => ['Refused', 'bad'], 'not_connected' => ['By hand', 'good'], 'other_dna' => ['By hand', 'good']];
            list($state, $tone) = $states[$error] ?? ['Unknown', 'warn'];
            return ['Connection', 'This shop has a DNA key', '', $state, $tone];
        }

        $name = $status['organization'];
        return ['Connection', $name === '' ? 'Connected to DNA' : 'Connected to your ' . esc_html($name) . ' organization', '', $done, 'good'];
    }

    private static function ruleRow(array $status): array
    {
        $rule = $status['rule'];
        return $rule === null
            ? ['Checkout rule', 'None', '', 'Missing', 'bad']
            : ['Checkout rule', 'Orders up to ' . AdminHtml::dollars($rule['limit_usd']), '', 'Done', 'good'];
    }

    private static function ownershipRow(array $status): array
    {
        $site = esc_html(Admin::siteHost());
        switch ($status['ownership']) {
            case 'confirmed':
                return ['Shop ownership', "Confirmed for $site", '', 'Confirmed', 'good'];
            case 'taken':
                return ['Shop ownership', 'Proved by another DNA account', '', 'Taken', 'bad'];
            case 'checking':
                $note = '<span id="d3-dna-checked">' . esc_html(self::lastChecked($status)) . '</span>';
                return ['Shop ownership', 'DNA is asking your shop to confirm its key', $note, 'Checking', 'warn'];
            default:
                return ['Shop ownership', 'DNA checks this once a payment rule is on', '', 'Not started', 'warn'];
        }
    }

    public static function lastChecked(array $status): string
    {
        $checked = $status['checked_at'];
        return $checked === null ? '' : 'Last checked ' . human_time_diff($checked, time()) . ' ago';
    }

    private static function payoutRow(array $status): array
    {
        $payout = $status['payout'];
        if ($payout === null) return ['Payout wallet', "DNA didn't give its details. Try again in a minute.", '', 'Unknown', 'warn'];

        $token = $status['test_money'] ? 'test USDC' : 'USDC';
        $balance = $payout['balance_usd'] === null ? '' : 'Balance ' . AdminHtml::dollars($payout['balance_usd']) . " in $token";
        return ['Payout wallet', '<code>' . AdminHtml::halved($payout['address']) . '</code>', $balance, 'Ready', 'good'];
    }

    private static function limitRow(array $status): array
    {
        $rule = $status['rule'];
        if ($rule === null) return ['Order limit', 'No payment rule', '', 'Off', 'bad'];

        $text = 'Up to ' . AdminHtml::dollars($rule['limit_usd']) . ' for one order ' . AdminHtml::link($rule['url'], 'Change in DNA');
        $isInUse = $rule['mode'] === 'enforce' && $status['ownership'] === 'confirmed' && ShopSetup::isReady();
        if (!$isInUse) return ['Order limit', $text, '', 'Not in use', 'warn'];
        return $rule['overridden'] ? ['Order limit', $text, '', 'Not for all agents', 'warn'] : ['Order limit', $text, '', 'On', 'good'];
    }

    private static function speedRow(?array $last): array
    {
        $note = 'The limit is 4 seconds. A slower shop makes agents try again.';
        $ms = in_array($last['reason'] ?? null, ['not_yet', 'shop_error'], true) ? null : $last['ms'] ?? null;
        if (($last['reason'] ?? null) === 'too_slow') return ['Shop speed', 'More than 4 seconds in the last test', $note, 'Too slow', 'bad'];
        $isUnsteady = ($last['reason'] ?? null) === 'unsteady';
        if ($isUnsteady && $ms === null) return ['Shop speed', 'It answered only some of the tries', $note, 'Unsteady', 'bad'];
        if ($ms === null) return ['Shop speed', 'Test your checkout to measure it', $note, 'Not tested', 'warn'];

        $text = number_format($ms / 1000, 1) . ' seconds' . (($last['tries'] ?? 1) > 1 ? ", the slowest of {$last['tries']} tries" : ' in the last test');
        if ($ms > self::LIMIT_MS) return ['Shop speed', $text, $note, 'Too slow', 'bad'];
        if ($isUnsteady) return ['Shop speed', $text, $note, 'Unsteady', 'bad'];
        if ($ms > self::CLOSE_MS) return ['Shop speed', $text, $note, 'Close to limit', 'warn'];
        return ['Shop speed', $text, $note, 'Good', 'good'];
    }
}
