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
    const EXCHANGING = 'd3_dna_exchanging';

    private static $error = null;

    /** What in the shop's own settings stands between it and an agent's payment, first thing first. */
    public static function shopProblems(): array
    {
        $found = array_keys([
            'plain_permalinks' => (string) get_option('permalink_structure') === '',
            'agent_checkout_off' => !WooUcp::is_enabled(),
            'guest_checkout_off' => get_option('woocommerce_enable_guest_checkout') !== 'yes',
            'currency' => !self::pricesInDollars(),
        ], true, true);

        return $found === [] && self::payPath() === null ? ['no_checkout_page'] : $found;
    }

    /** The only prices DNA charges as they are. */
    public static function pricesInDollars(): bool
    {
        return get_woocommerce_currency() === 'USD' && wc_get_price_decimals() === 2;
    }

    public static function problems(): array
    {
        return array_merge(self::shopProblems(), array_keys([
            'no_salts' => !Settings::canSave(),
            // DNA sends the owner back to <site>/wp-admin/.
            'admin_elsewhere' => admin_url('admin-post.php') !== self::scheme() . '://' . Admin::siteHost() . '/wp-admin/admin-post.php',
            // It wins, so DNA would wait for a key this shop never sends.
            'key_elsewhere' => Runtime::isSetBySite('DNA_API_KEY'),
            'dna_address' => SiteApi::dashboard() === null || SiteApi::api() === null,
        ], true, true));
    }

    /** By a renamed checkout page, or a copy of the site at another address. */
    public static function checkoutMoved(): bool
    {
        return self::movedSettings() !== [];
    }

    public static function movedSettings(): array
    {
        $hosts = Runtime::siteHosts();
        return array_keys([
            'DNA_PAY_LINK_PATH' => Runtime::settings()['pay_link_path'] !== self::payPath(),
            'DNA_HOSTS' => $hosts !== [] && !in_array(self::shopHost(), $hosts, true),
        ], true, true);
    }

    /** Whether this side is ready to be paid; the other side is SiteStatus. */
    public static function isReady(): bool
    {
        return Runtime::settings()['endpoint'] !== null && self::shopProblems() === [] && !self::checkoutMoved();
    }

    public static function saveKey($key): ?string
    {
        $key = is_string($key) ? trim($key) : '';
        if (!current_user_can('manage_options')) return 'not_allowed';
        if (!self::isKey($key)) return 'bad_key';

        SiteStatus::forget();
        $saved = Settings::save([
            'DNA_API_KEY' => $key,
            'DNA_HOSTS' => self::shopHost(),
            'DNA_PAY_LINK_PATH' => self::payPath(),
            'DNA_ENDPOINT' => null,
            Settings::KEY_FROM => null,
        ]);
        Admin::updateLoader();
        return $saved ? null : 'not_saved';
    }

    /** The settings made in wp-config.php or the server's environment, which win over what connecting saves. */
    public static function overridden(): array
    {
        return array_values(array_filter(Settings::NAMES, [Runtime::class, 'isSetBySite']));
    }

    /** The address to open, or '' when this user or this shop cannot connect. */
    public static function start(): string
    {
        if (!current_user_can('manage_options') || self::problems() !== []) return '';

        $pending = [
            'user' => get_current_user_id(),
            'verifier' => self::secret(),
            'state' => self::secret(),
            'site' => self::site(),
            'pay_path' => self::payPath(),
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

    /** Redirects, so the code does not stay in the address bar. */
    public static function handleReturn(): void
    {
        $done = self::finish(wp_unslash($_GET));
        wp_safe_redirect(AgentPaymentsPage::url($done ? [] : ['connect' => self::error()]));
        exit;
    }

    /** Forgets the key. The rule and the key stay in DNA. False when a key set elsewhere is still used. */
    public static function disconnect(): bool
    {
        if (!current_user_can('manage_options')) return false;

        delete_transient(self::PENDING);
        delete_transient(self::EXCHANGING);
        Stamp::keepLast(SellerRoutes::hosts());
        CheckoutTest::forget();
        SiteStatus::forget();
        Settings::forget();
        return !Runtime::isSetBySite('DNA_API_KEY');
    }

    private static function exchange(array $query): ?string
    {
        if (!current_user_can('manage_options')) return 'not_allowed';

        $pending = get_transient(self::PENDING);
        $state = $query['state'] ?? null;
        $code = $query['code'] ?? null;
        if (!is_array($pending) || $pending['user'] !== get_current_user_id()) return 'state_invalid';
        if (!is_string($code) || $code === '') return 'state_invalid';
        if (!is_string($state) || !hash_equals($pending['state'], $state)) return 'state_invalid';
        // Before the claim, or a disconnect between the two would be missed.
        set_transient(self::EXCHANGING, 1, self::PENDING_SECONDS);
        // Deleting is the claim: of two requests with one state, one goes on.
        if (!delete_transient(self::PENDING)) return 'state_invalid';

        $answer = SiteApi::call('POST', 'exchange', ['code' => $code, 'verifier' => $pending['verifier'], 'site' => $pending['site']]);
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

    /** The path WooCommerce's payment links sit under, whatever the shop calls its checkout page. */
    public static function payPath(): ?string
    {
        if (wc_get_page_id('checkout') <= 0) return null;

        return ShopPolicy::payPath(wp_parse_url(wc_get_endpoint_url('order-pay', '', wc_get_checkout_url()), PHP_URL_PATH));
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

    public static function site(): string
    {
        return self::scheme() . '://' . self::shopHost();
    }

    /** The shop's own name, as DNA and browsers send it. */
    public static function shopHost(): ?string
    {
        return self::hostOf(home_url());
    }

    /** As browsers and DNA write it: WordPress keeps `café.example` as it was typed. */
    public static function hostOf($url): ?string
    {
        $host = Runtime::hostOf($url);
        try {
            return $host === null ? null : \WpOrg\Requests\IdnaEncoder::encode($host);
        } catch (\Throwable $e) {
            return $host;
        }
    }

    private static function scheme(): string
    {
        return wp_parse_url(home_url(), PHP_URL_SCHEME) ?: 'https';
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
}
