<?php
// Connects a WooCommerce shop to DNA: the owner approves it on the DNA dashboard,
// and the shop swaps the one-time code it comes back with for a key of its own.

namespace D3\Dna;

final class Connect
{
    const START_ACTION = 'd3_dna_connect';
    const RETURN_ACTION = 'd3_dna_connected';
    const PENDING = 'd3_dna_connect';
    // Long enough to make an account on the way.
    const PENDING_SECONDS = 3600;
    const EXCHANGING = 'd3_dna_exchanging';

    private static $error = null;

    public static function problems(): array
    {
        return array_merge(ShopSetup::problems(), array_keys([
            'no_salts' => !Settings::canSave(),
            // DNA sends the owner back to <site>/wp-admin/.
            'admin_elsewhere' => admin_url('admin-post.php') !== ShopSetup::scheme() . '://' . Admin::siteHost() . '/wp-admin/admin-post.php',
            // It wins, so DNA would wait for a key this shop never sends.
            'key_elsewhere' => Runtime::isSetBySite('DNA_API_KEY'),
            'dna_address' => SiteApi::dashboard() === null || SiteApi::api() === null,
        ], true, true));
    }

    public static function saveKey($key): ?string
    {
        $key = is_string($key) ? trim($key) : '';
        if (!current_user_can('manage_options')) return 'not_allowed';
        if (!self::isKey($key)) return 'bad_key';

        SiteStatus::forget();
        $saved = Settings::save([
            'DNA_API_KEY' => $key,
            'DNA_HOSTS' => ShopSetup::host(),
            'DNA_PAY_LINK_PATH' => ShopSetup::payPath(),
            'DNA_ENDPOINT' => null,
            Settings::KEY_FROM => null,
        ]);
        Admin::updateLoader();
        return $saved ? null : 'not_saved';
    }

    /** The address to open, or '' when this user or this shop cannot connect. */
    public static function start(): string
    {
        if (!current_user_can('manage_options') || self::problems() !== []) return '';

        $pending = [
            'user' => get_current_user_id(),
            'verifier' => self::secret(),
            'state' => self::secret(),
            'site' => ShopSetup::site(),
            'pay_path' => ShopSetup::payPath(),
        ];
        set_transient(self::PENDING, $pending, self::PENDING_SECONDS);

        return SiteApi::dashboard() . '/connect/wordpress?' . http_build_query([
            'site' => $pending['site'],
            'challenge' => self::base64url(hash('sha256', $pending['verifier'], true)),
            'state' => $pending['state'],
            'pay_path' => $pending['pay_path'],
            'limit' => self::highestPrice(),
        ]);
    }

    /** Takes the owner back from the dashboard: `$query` is what the browser came with, and error() says what went wrong. */
    public static function finish(array $query): bool
    {
        self::$error = self::exchange($query);
        return self::$error === null;
    }

    public static function error(): ?string
    {
        return self::$error;
    }

    /** Forgets the key. The rule and the key stay in DNA. False when a key set elsewhere is still used. */
    public static function disconnect(): bool
    {
        if (!current_user_can('manage_options')) return false;

        delete_transient(self::PENDING);
        delete_transient(self::EXCHANGING);
        Stamp::keepLast(ShopSetup::stampHosts());
        CheckoutTest::forget();
        SiteStatus::forget();
        Settings::forget();
        return !Runtime::isSetBySite('DNA_API_KEY');
    }

    private static function exchange(array $query): ?string
    {
        if (!current_user_can('manage_options')) return 'not_allowed';

        $pending = get_transient(self::PENDING);
        if (!is_array($pending) || !self::answers($query, $pending)) return 'state_invalid';
        // Before the claim, or a disconnect between the two would be missed.
        set_transient(self::EXCHANGING, 1, self::PENDING_SECONDS);
        // Deleting is the claim: of two requests with one state, one goes on.
        if (!delete_transient(self::PENDING)) return 'state_invalid';

        $answer = SiteApi::call('POST', 'exchange', ['code' => $query['code'], 'verifier' => $pending['verifier'], 'site' => $pending['site']]);
        if (!is_array($answer)) return $answer;

        $settings = self::settingsFrom($answer, $pending);
        if ($settings === null) return 'bad_answer';

        SiteStatus::forget();
        $saved = Settings::save($settings);
        // Checked after saving: a disconnect either took this away first, or forgets what was saved.
        if (!delete_transient(self::EXCHANGING)) {
            Settings::forget();
            return 'state_invalid';
        }

        Admin::updateLoader();
        return $saved ? null : 'not_saved';
    }

    /** Whether the browser came back from the connection this user started. */
    private static function answers(array $query, array $pending): bool
    {
        $state = $query['state'] ?? null;
        $code = $query['code'] ?? null;
        return $pending['user'] === get_current_user_id()
            && is_string($code) && $code !== ''
            && is_string($state) && hash_equals($pending['state'], $state);
    }

    /** DNA's answer as settings, or null when it is not one for this shop. */
    private static function settingsFrom(array $answer, array $pending): ?array
    {
        $key = $answer['api_key'] ?? null;
        $hosts = $answer['hosts'] ?? null;
        $path = $answer['pay_path'] ?? null;
        $endpoint = $answer['endpoint'] ?? null;
        if (!is_string($key) || !self::isKey($key)) return null;
        if (!is_array($hosts) || !in_array(Runtime::hostOf($pending['site']), $hosts, true)) return null;
        foreach ($hosts as $host) {
            if (!is_string($host) || preg_match('/^[a-z0-9.-]+(?::\d+)?$/D', $host) !== 1) return null;
        }
        if (!is_string($path) || ShopPolicy::payPath($path) !== $pending['pay_path']) return null;
        if (!SiteApi::isSafeAddress($endpoint, SiteApi::isLocal())) return null;

        return [
            'DNA_API_KEY' => $key,
            'DNA_HOSTS' => implode(',', $hosts),
            'DNA_PAY_LINK_PATH' => $pending['pay_path'],
            'DNA_ENDPOINT' => $endpoint,
            Settings::KEY_FROM => SiteApi::api(),
        ];
    }

    private static function isKey($key): bool
    {
        return preg_match('/^[\x21-\x7e]{8,512}$/D', $key) === 1;
    }

    private static function secret(): string
    {
        return self::base64url(random_bytes(32));
    }

    private static function base64url($bytes): string
    {
        return rtrim(strtr(base64_encode($bytes), '+/', '-_'), '=');
    }

    /** The highest published price, or '': only a suggestion for the limit the owner sets. */
    private static function highestPrice(): string
    {
        global $wpdb;
        $price = $wpdb->get_var(
            "SELECT MAX(l.max_price) FROM {$wpdb->prefix}wc_product_meta_lookup l
            JOIN {$wpdb->posts} p ON p.ID = l.product_id
            WHERE p.post_type = 'product' AND p.post_status = 'publish'"
        );
        return (float) $price > 0 ? number_format((float) $price, 2, '.', '') : '';
    }
}
