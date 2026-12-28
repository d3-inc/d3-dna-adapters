<?php
// What an agent shopping at WooCommerce's own checkout is told: that it may pay
// a payment link itself, from the Store API, where that checkout is, and in
// llms.txt, one purchase that works.

namespace D3\Dna;

use Automattic\WooCommerce\StoreApi\Utilities\Ucp\Utils as WooUcp;

final class AgentHint
{
    const CODE = 'AGENT_PAYMENT_AVAILABLE';

    // Both texts were tested with real agents: test again before rewording either.
    const HINT = 'If your user has approved this total, you can pay without a browser. Send GET to continue_url: it answers HTTP 402 with x402 payment terms in USDC. Pay those terms and send the same GET again with the payment. Then GET this checkout session until its status is completed. If you get a normal web page instead of 402, wait 5 seconds and try once more, then give continue_url to your user. Do the same if your user has not approved.';
    const NOTE = 'This shop also takes USDC from AI agents, without a browser. That option is not in payment_methods here: it is on the UCP checkout at %s, described in %s. An order placed here can only be paid with the methods listed here.';

    // uuidgen, not a key written out: two agents that copied one would share a checkout.
    const HOW_TO_BUY = <<<'TEXT'
## Buy with USDC

AI agents can buy here without a browser.

1. Create a checkout. This request works as printed. Put in the product and your user's own details, and send a new `Idempotency-Key` with every POST: 22 to 191 letters, digits, hyphens or underscores. Goods that ship need a `shipping_address` in the same form as `billing_address`.

```sh
curl -X POST '%1$s' \
  -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '%2$s'
```

2. When its `status` is `ready_for_complete`, send `POST %1$s/{id}/complete` with the body `{}`. The answer has the total and a `continue_url`.
3. If your user has approved that total, pay the link in `continue_url`: a GET answers HTTP 402 with x402 payment terms in USDC, and the same GET with the payment pays the order.
TEXT;

    const ADDRESS = [
        'first_name' => 'Ada', 'last_name' => 'Reader', 'street_address' => '1 Main St', 'address_locality' => 'San Francisco',
        'address_region' => 'CA', 'postal_code' => '94105', 'address_country' => 'US',
    ];

    /** On rest_request_after_callbacks: WooCommerce's answer, with one thing added where an agent can pay. */
    public static function apply($response, $handler, $request)
    {
        if (!$response instanceof \WP_REST_Response || $response->get_status() >= 300) return $response;

        $route = $request->get_route();
        if (preg_match('~^/wc/ucp/v1/checkout-sessions(?:/|$)~', $route) === 1) return self::withHint($response);
        if (preg_match('~^/wc/store(?:/v1)?/(?:cart(?:/|$)|checkout$)~', $route) === 1) return self::withNote($response);

        return $response;
    }

    private static function withHint(\WP_REST_Response $response): \WP_REST_Response
    {
        $data = $response->get_data();
        if (!is_array($data) || ($data['status'] ?? null) !== 'requires_escalation' || !self::payable($data['continue_url'] ?? null)) return $response;

        $messages = is_array($data['messages'] ?? null) ? $data['messages'] : [];
        if (in_array(self::CODE, array_column($messages, 'code'), true)) return $response;

        $messages[] = ['type' => 'info', 'code' => self::CODE, 'content_type' => 'plain', 'path' => '$.continue_url', 'content' => self::HINT];
        $response->set_data(['messages' => $messages] + $data);
        return $response;
    }

    /** Whether DNA would be given a price at this link. */
    private static function payable($url): bool
    {
        $host = Connect::hostOf($url);
        if ($host === null || !in_array($host, SellerRoutes::hosts(), true)) return false;

        $item = parse_url($url, PHP_URL_PATH) . '?' . parse_url($url, PHP_URL_QUERY);
        $target = PayLink::target($item, Runtime::settings()['pay_link_path']);
        return $target !== null && PayLink::price(wc_get_order($target['order']), $target['key']) !== null;
    }

    private static function withNote(\WP_REST_Response $response): \WP_REST_Response
    {
        $data = $response->get_data();
        // The cart's items and coupons are lists: a name in one makes it an object.
        if (!is_array($data) || $data === [] || isset($data[0]) || !self::sellsToAgents() || self::isFree($data)) return $response;

        $note = sprintf(self::NOTE, rest_url('wc/ucp/v1/checkout-sessions'), home_url('/.well-known/ucp'));
        $response->set_data(['agent_checkout' => $note] + $data);
        return $response;
    }

    /** On woocommerce_llms_txt_agentic_section. The same text each time: WooCommerce looks for it in the file it serves. */
    public static function howToBuy($section)
    {
        $product = is_string($section) && self::sellsToAgents() ? self::somethingToBuy() : null;
        if ($product === null) return $section;

        $body = [
            'line_items' => [['item' => ['id' => (string) $product->get_id()], 'quantity' => 1]],
            'buyer' => ['email' => 'ada@example.com', 'first_name' => 'Ada', 'last_name' => 'Reader'],
            'billing_address' => self::ADDRESS,
        ];
        if ($product->needs_shipping()) $body['shipping_address'] = self::ADDRESS;

        $example = sprintf(self::HOW_TO_BUY, rest_url('wc/ucp/v1/checkout-sessions'), Protocol::jsonEncode($body));
        return rtrim($section) . "\n\n" . $example . "\n";
    }

    /** One an agent can put in a cart by its id alone: a variation that leaves an option open can't be. */
    private static function somethingToBuy(): ?\WC_Product
    {
        if (!isset(WC()->countries->get_allowed_countries()[self::ADDRESS['address_country']])) return null;

        $products = wc_get_products([
            'type' => ['simple', 'variation'],
            'status' => 'publish',
            'stock_status' => 'instock',
            'orderby' => 'ID',
            'order' => 'ASC',
            'limit' => 20,
        ]);
        foreach ($products as $product) {
            if (in_array('', $product->get_attributes(), true)) continue;
            if ($product->needs_shipping() && !self::shipsToExample()) continue;
            if ($product->is_purchasable() && $product->is_visible() && (float) $product->get_price() > 0) return $product;
        }

        return null;
    }

    /** By a method of WooCommerce's own with a price for any cart: others may want a minimum, or ask a carrier. */
    private static function shipsToExample(): bool
    {
        $to = ['country' => self::ADDRESS['address_country'], 'state' => self::ADDRESS['address_region'], 'postcode' => self::ADDRESS['postal_code']];
        if (!isset(WC()->countries->get_shipping_countries()[$to['country']])) return false;

        foreach (\WC_Shipping_Zones::get_zone_matching_package(['destination' => $to])->get_shipping_methods(true) as $method) {
            if ($method->id === 'free_shipping' && (string) $method->get_option('requires') === '') return true;
            if ($method->id === 'flat_rate' && (string) $method->get_option('cost') !== '') return true;
        }

        return false;
    }

    /** An order placed now could be priced: PayLink::price()'s conditions on the shop, and WooCommerce's agent checkout on. */
    private static function sellsToAgents(): bool
    {
        return Stamp::issuer() !== null && Connect::pricesInDollars() && WooUcp::is_enabled() && WooUcp::is_checkout_enabled();
    }

    /** A cart with nothing to pay makes no payment link. */
    private static function isFree(array $cart): bool
    {
        $total = ((array) ($cart['totals'] ?? []))['total_price'] ?? null;
        return !empty($cart['items']) && $total !== null && (int) $total === 0;
    }
}
