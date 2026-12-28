<?php
// Asks an agent that buys a download for no more than who pays and from which country.

namespace D3\Dna;

final class AgentAddress extends \WC_Countries
{
    // Not a field the shop asks for besides, such as a phone or a tax number.
    const NOT_NEEDED = ['address_1', 'address_2', 'city', 'state', 'postcode'];

    private static $usual = null;
    private static $request = null;

    /** On rest_request_before_callbacks. */
    public static function begin($response, $handler, $request)
    {
        $isAgents = preg_match(AgentHint::CHECKOUTS, $request->get_route()) === 1;
        if ($isAgents && self::$usual === null && self::hasUsualRules()) {
            self::$usual = WC()->countries;
            self::$request = $request;
            WC()->countries = new self();
        }

        return $response;
    }

    /** On rest_request_after_callbacks: whatever runs next in this request has WooCommerce's own rules again. */
    public static function end($response, $handler, $request)
    {
        // Not after one another plugin makes inside it.
        if (self::$usual === null || $request !== self::$request) return $response;

        WC()->countries = self::$usual;
        self::$usual = self::$request = null;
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
        return self::hasUsualRules() && !wc_tax_enabled() && !$product->needs_shipping();
    }

    /** Another plugin's own class has rules of its own. */
    private static function hasUsualRules(): bool
    {
        return in_array(get_class(WC()->countries), [\WC_Countries::class, self::class], true);
    }

    /**
     * On woocommerce_customer_default_location_array. WooCommerce gives a buyer without a
     * region the shop's own, whatever their country, and puts it on the order.
     */
    public static function withoutRegionAbroad($location)
    {
        if (self::$request === null || WC()->session === null || !is_array($location)) return $location;

        $buyer = WC()->session->get('customer');
        $country = is_array($buyer) ? $buyer['country'] ?? '' : '';
        return $country === '' || $country === ($location['country'] ?? '') ? $location : ['state' => ''] + $location;
    }

    /** On woocommerce_cart_loaded_from_session: the region of one country is refused in the next. */
    public static function leaveOutRegion(): void
    {
        if (self::$request === null) return;

        $before = ['billing_address' => WC()->customer->get_billing_country(), 'shipping_address' => WC()->customer->get_shipping_country()];
        foreach ($before as $name => $countryBefore) {
            $address = self::$request->get_param($name);
            $country = is_array($address) ? $address['address_country'] ?? null : null;
            if (!is_string($country) || isset($address['address_region']) || strtoupper($country) === $countryBefore) continue;

            self::$request->set_param($name, ['address_region' => ''] + $address);
        }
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
            if (is_array($field) && in_array($name, self::NOT_NEEDED, true)) $fields[$name]['required'] = false;
        }
        return $fields;
    }
}
