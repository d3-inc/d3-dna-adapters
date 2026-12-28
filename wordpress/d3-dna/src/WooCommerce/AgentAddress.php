<?php
// Asks an agent that buys a download for no more than who pays and from which country.

namespace D3\Dna;

final class AgentAddress extends \WC_Countries
{
    const ENOUGH = ['first_name', 'last_name', 'country'];

    private static $usual = null;

    /** On rest_request_before_callbacks. */
    public static function begin($response, $handler, $request)
    {
        $isAgents = preg_match(AgentHint::CHECKOUTS, $request->get_route()) === 1;
        // Another plugin's own class has rules of its own.
        if ($isAgents && self::$usual === null && get_class(WC()->countries) === \WC_Countries::class) {
            self::$usual = WC()->countries;
            WC()->countries = new self();
            self::leaveOutRegion($request);
        }

        return $response;
    }

    /** On rest_request_after_callbacks: whatever runs next in this request has WooCommerce's own rules again. */
    public static function end($response)
    {
        if (self::$usual !== null) WC()->countries = self::$usual;
        self::$usual = null;
        return $response;
    }

    /** Asked each time, as WooCommerce asks before and after it loads the cart. */
    public function get_country_locale()
    {
        $locale = parent::get_country_locale();
        return self::isEnoughForCart() ? array_map([self::class, 'withLess'], $locale) : $locale;
    }

    /** By the product alone: a shop with shipping turned off still sends its parcels somewhere. */
    public static function isEnoughFor(\WC_Product $product): bool
    {
        return !wc_tax_enabled() && !$product->needs_shipping();
    }

    /** WooCommerce fills a region nobody gave with the shop's own, and then refuses it for a buyer in another country. */
    private static function leaveOutRegion($request): void
    {
        $address = $request->get_param('billing_address');
        if (!is_array($address) || !isset($address['address_country']) || isset($address['address_region'])) return;
        if (!self::isEnoughForItems($request->get_param('line_items'))) return;

        $request->set_param('billing_address', ['address_region' => ''] + $address);
    }

    private static function isEnoughForItems($items): bool
    {
        if (!is_array($items) || $items === []) return false;

        foreach ($items as $item) {
            $id = $item['item']['id'] ?? null;
            $product = is_scalar($id) ? wc_get_product((int) $id) : null;
            if (!$product instanceof \WC_Product || !self::isEnoughFor($product)) return false;
        }
        return true;
    }

    private static function isEnoughForCart(): bool
    {
        $items = WC()->cart instanceof \WC_Cart ? WC()->cart->get_cart_contents() : [];
        foreach ($items as $item) {
            if (!($item['data'] ?? null) instanceof \WC_Product || !self::isEnoughFor($item['data'])) return false;
        }

        return $items !== [];
    }

    private static function withLess($fields)
    {
        if (!is_array($fields)) return $fields;

        foreach ($fields as $name => $field) {
            if (is_array($field) && !in_array($name, self::ENOUGH, true)) $fields[$name]['required'] = false;
        }
        return $fields;
    }
}
