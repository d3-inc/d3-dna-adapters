<?php
// Lets an open Agent payments page see by itself that a connection, an ownership check
// or the wait for a new key is over. The browser asks again, so no PHP worker waits: a small host has two.

namespace D3\Dna;

final class SetupWatch
{
    const ACTION = 'd3_dna_watch';
    const EVERY_MS = ['connection' => 2000, 'ownership' => 10000, 'key' => 10000];

    public static function register(): void
    {
        add_action('wp_ajax_' . self::ACTION, [self::class, 'handle']);
    }

    public static function handle(): void
    {
        check_ajax_referer(self::ACTION);
        if (!current_user_can('manage_options')) wp_send_json(['waiting' => false], 403);

        $for = $_POST['for'] ?? '';
        if ($for === 'connection') wp_send_json(self::connection());
        wp_send_json($for === 'key' ? self::key() : self::ownership());
    }

    /** Whether to ask again, and if not, the address that shows how it ended. */
    public static function connection(): array
    {
        if (Connect::isUnderWay()) return ['waiting' => true];

        $error = Connect::lastError();
        return ['waiting' => false, 'next' => AdminHtml::pageUrl($error === null ? [] : ['connect' => $error])];
    }

    public static function key(): array
    {
        return NewKey::state() === NewKey::WAITING ? ['waiting' => true] : ['waiting' => false, 'next' => AdminHtml::pageUrl()];
    }

    public static function ownership(): array
    {
        $status = SiteStatus::read();
        if (isset($status['error'])) return ['waiting' => in_array($status['error'], ['unreachable', 'rate_limited'], true), 'next' => AdminHtml::pageUrl()];
        if ($status['ownership'] === 'checking') return ['waiting' => true, 'checked' => AgentPaymentsTable::lastChecked($status)];

        return ['waiting' => false, 'next' => AdminHtml::pageUrl()];
    }
}
