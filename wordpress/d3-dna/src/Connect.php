<?php
// Connects a WooCommerce shop to DNA: the owner approves it on the DNA dashboard,
// and the shop swaps the one-time code it comes back with for a key of its own.

namespace D3\Dna;

use Automattic\WooCommerce\StoreApi\Utilities\Ucp\Utils as WooUcp;

final class Connect
{
    const RETURN_ACTION = 'd3_dna_connected';
    const PENDING = 'd3_dna_connect';
    // Long enough to make an account on the way.
    const PENDING_SECONDS = 3600;
    const ERRORS = ['code_invalid', 'site_mismatch', 'not_allowed', 'rate_limited'];

    private static $error = null;

    /** What stands between this shop and an agent's payment, first thing first; empty when it can connect. */
    public static function problems(): array
    {
        $found = [
            'plain_permalinks' => (string) get_option('permalink_structure') === '',
            'agent_checkout_off' => !WooUcp::is_enabled(),
            'guest_checkout_off' => get_option('woocommerce_enable_guest_checkout') !== 'yes',
            'currency' => get_woocommerce_currency() !== 'USD' || wc_get_price_decimals() !== 2,
            'no_salts' => !Settings::canSave(),
            // DNA sends the owner back to <site>/wp-admin/.
            'admin_elsewhere' => admin_url('admin-post.php') !== self::site() . '/wp-admin/admin-post.php',
            // It wins, so DNA would wait for a key this shop never sends.
            'key_elsewhere' => in_array('DNA_API_KEY', self::overridden(), true),
            'dna_address' => self::dashboard() === null || self::api() === null,
        ];
        $problems = array_keys($found, true, true);

        return $problems === [] && self::payPath() === null ? ['no_checkout_page'] : $problems;
    }

    /** The settings made in wp-config.php or the server's environment, which win over what connecting saves. */
    public static function overridden(): array
    {
        return array_values(array_filter(Settings::NAMES, function ($name) {
            $used = Runtime::setting($name);
            // An empty endpoint is a setting of its own: it turns DNA off.
            return $used !== null && $used !== Settings::get($name) && ($used !== '' || $name === 'DNA_ENDPOINT');
        }));
    }

    /** The address to open, or '' when this user or this shop cannot connect. */
    public static function start(): string
    {
        if (!current_user_can('manage_options') || self::problems() !== []) return '';

        $pending = ['user' => get_current_user_id(), 'verifier' => self::secret(), 'state' => self::secret(), 'site' => self::site(), 'pay_path' => self::payPath()];
        set_transient(self::PENDING, $pending, self::PENDING_SECONDS);

        return self::dashboard() . '/connect/wordpress?' . http_build_query([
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

    /** On admin_post_d3_dna_connected. Redirects, so the code does not stay in the address bar. */
    public static function handleReturn()
    {
        $result = self::finish(wp_unslash($_GET)) ? 'done' : self::error();
        wp_safe_redirect(add_query_arg('connect', $result, admin_url('tools.php?page=' . Admin::PAGE)));
        exit;
    }

    /** Forgets the key. The rule and the key stay in DNA. False when a key set elsewhere is still used. */
    public static function disconnect(): bool
    {
        if (!current_user_can('manage_options')) return false;

        delete_transient(self::PENDING);
        Settings::forget();
        return !in_array('DNA_API_KEY', self::overridden(), true);
    }

    private static function exchange(array $query): ?string
    {
        if (!current_user_can('manage_options')) return 'not_allowed';

        $pending = get_transient(self::PENDING);
        $state = $query['state'] ?? null;
        $code = $query['code'] ?? null;
        if (!is_array($pending) || $pending['user'] !== get_current_user_id() || !is_string($state) || !is_string($code) || $code === '' || !hash_equals($pending['state'], $state)) return 'state_invalid';
        // Deleting is the claim: of two requests with one state, one goes on.
        if (!delete_transient(self::PENDING)) return 'state_invalid';

        $api = self::api();
        if ($api === null) return 'dna_address';

        $response = wp_remote_post($api . '/v1/site-connect/exchange', [
            'timeout' => 20,
            'redirection' => 0,
            'limit_response_size' => 65536,
            'headers' => ['content-type' => 'application/json', 'accept' => 'application/json'],
            'body' => wp_json_encode(['code' => $code, 'verifier' => $pending['verifier'], 'site' => $pending['site']]),
        ]);
        if (is_wp_error($response)) return 'unreachable';

        $answer = json_decode(wp_remote_retrieve_body($response), true);
        if (wp_remote_retrieve_response_code($response) !== 200) {
            $said = $answer['error']['code'] ?? null;
            return in_array($said, self::ERRORS, true) ? $said : 'bad_answer';
        }

        $settings = is_array($answer) ? self::settingsFrom($answer, $pending) : null;
        if ($settings === null) return 'bad_answer';

        return Settings::save($settings) ? null : 'not_saved';
    }

    /** DNA's answer as settings, or null when it is not one for this shop. */
    private static function settingsFrom(array $answer, array $pending): ?array
    {
        $key = $answer['api_key'] ?? null;
        $hosts = $answer['hosts'] ?? null;
        $path = $answer['pay_path'] ?? null;
        $endpoint = $answer['endpoint'] ?? null;
        if (!is_string($key) || preg_match('/^[\x21-\x7e]+$/D', $key) !== 1) return null;
        if (!is_array($hosts) || !in_array(Runtime::hostOf($pending['site']), $hosts, true)) return null;
        foreach ($hosts as $host) {
            if (!is_string($host) || preg_match('/^[a-z0-9.-]+(?::\d+)?$/D', $host) !== 1) return null;
        }
        if (!is_string($path) || Protocol::payLinkPath($path) !== $pending['pay_path']) return null;
        if (!is_string($endpoint) || !self::isSafeAddress($endpoint)) return null;

        return ['DNA_API_KEY' => $key, 'DNA_HOSTS' => implode(',', $hosts), 'DNA_PAY_LINK_PATH' => $pending['pay_path'], 'DNA_ENDPOINT' => $endpoint];
    }

    /** The path WooCommerce's payment links sit under, whatever the shop calls its checkout page. */
    private static function payPath(): ?string
    {
        if (wc_get_page_id('checkout') <= 0) return null;

        return Protocol::payLinkPath(wp_parse_url(wc_get_endpoint_url('order-pay', '', wc_get_checkout_url()), PHP_URL_PATH));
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

    private static function site(): string
    {
        $home = wp_parse_url(home_url());
        return ($home['scheme'] ?? 'https') . '://' . Runtime::hostOf(home_url());
    }

    private static function dashboard(): ?string
    {
        return self::address('DNA_CONNECT_URL', 'https://dashboard.d3.com');
    }

    private static function api(): ?string
    {
        return self::address('DNA_API_URL', 'https://api.d3.com');
    }

    private static function address($name, $default): ?string
    {
        $address = rtrim(Runtime::setting($name) ?? $default, '/');
        return self::isSafeAddress($address) ? $address : null;
    }

    /** https, or http to this machine: a secret goes there. */
    private static function isSafeAddress($address): bool
    {
        $parts = wp_parse_url($address);
        $host = $parts['host'] ?? '';
        if ($host === '' || isset($parts['user'])) return false;

        return ($parts['scheme'] ?? '') === 'https'
            || (($parts['scheme'] ?? '') === 'http' && preg_match('/^(?:.+\.)?localhost$/Di', $host) === 1);
    }

    private static function secret(): string
    {
        return self::base64url(random_bytes(32));
    }

    private static function base64url($bytes): string
    {
        return rtrim(strtr(base64_encode($bytes), '+/', '-_'), '=');
    }
}
