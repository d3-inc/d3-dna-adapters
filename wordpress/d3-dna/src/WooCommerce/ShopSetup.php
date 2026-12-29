<?php
// Whether this shop is set up to sell to agents, and where: its currency, its
// checkout page and its address, against what DNA was told.

namespace D3\Dna;

use Automattic\WooCommerce\StoreApi\Utilities\Ucp\Utils as WooUcp;

final class ShopSetup
{
    /** Whether DNA has a key to work with here, saved by connecting or set by the site. */
    public static function hasKey(): bool
    {
        return (string) Runtime::settings()['api_key'] !== '';
    }

    /** What in the shop's own settings stands between it and an agent's payment, first thing first. */
    public static function problems(): array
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

    /** An order placed now could be priced: PayLink::price()'s conditions on the shop, and WooCommerce's agent checkout on. */
    public static function sellsToAgents(): bool
    {
        return Stamp::issuer() !== null && self::pricesInDollars() && WooUcp::is_enabled() && WooUcp::is_checkout_enabled();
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
            'DNA_HOSTS' => $hosts !== [] && !in_array(self::host(), $hosts, true),
        ], true, true);
    }

    /** Whether this side is ready to be paid; the other side is SiteStatus. */
    public static function isReady(): bool
    {
        return Runtime::settings()['endpoint'] !== null && self::problems() === [] && !self::checkoutMoved();
    }

    /** The path WooCommerce's payment links sit under, whatever the shop calls its checkout page. */
    public static function payPath(): ?string
    {
        if (wc_get_page_id('checkout') <= 0) return null;

        return ShopPolicy::payPath(wp_parse_url(wc_get_endpoint_url('order-pay', '', wc_get_checkout_url()), PHP_URL_PATH));
    }

    public static function site(): string
    {
        return self::scheme() . '://' . self::host();
    }

    /** The shop's own name, as DNA and browsers send it. */
    public static function host(): ?string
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

    public static function scheme(): string
    {
        return wp_parse_url(home_url(), PHP_URL_SCHEME) ?: 'https';
    }

    /** The names a stamp may be addressed to: the shop's own address, and the hosts its rules are for. */
    public static function stampHosts(): array
    {
        return array_values(array_unique(array_filter(array_merge([self::host()], Runtime::siteHosts()))));
    }
}
