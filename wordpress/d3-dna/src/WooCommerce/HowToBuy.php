<?php
// The part of llms.txt that shows an agent how to buy here with USDC: one request
// that works as printed, for a product this shop has.

namespace D3\Dna;

final class HowToBuy
{
    // uuidgen, not a key written out: two agents that copied one would share a checkout.
    const TEXT = <<<'TEXT'
## Buy with USDC

AI agents can buy here without a browser. You pay in USDC, on the network the HTTP 402 in step 3 names, such as Base (`eip155:8453`) or Base Sepolia (`eip155:84532`, test money). You need no other coin for fees.

Before you start, check that you have a wallet you may pay from, with enough USDC in it. If you don't:

- Ask your user where the wallet is and how you may use it. Never search their computer for a wallet or a key, and never ask for a private key in chat.
- If they have none, ask if they want to pay the link in step 2 themselves in a browser, or have you make a new wallet. For a new one, keep its key in a file only your user can read, and show only its address. Before they send anything, follow the steps below as far as the 402, so that you can tell them the network and the amount. Then wait until the USDC is there. On a test network it is free at https://faucet.circle.com.

1. Create a checkout. This request works as printed. Put in the product and your user's own details, and send a new `Idempotency-Key` with each new POST, and the same key only to repeat one whose answer you did not get: 22 to 191 letters, digits, hyphens or underscores. If this POST answers HTTP 409 with `IDEMPOTENCY_CONFLICT` after a server error or no answer, send it again with a new key: nothing is paid before step 3. %3$s

```sh
curl -X POST '%1$s' \
  -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '%2$s'
```

2. When its `status` is `ready_for_complete`, send `POST %1$s/{id}/complete` with the body `{}`. The answer has the total and a `continue_url`.
3. If your user has approved that total, pay the link in `continue_url`: a GET answers HTTP 402 with x402 payment terms in USDC, and the same GET with the payment pays the order.
4. Send `GET %1$s/{id}` until its `status` is `completed`, then tell your user. For a download, give them each link of type `download` in `links`.
TEXT;

    const SHIPS = 'Goods that ship need a `shipping_address` in the same form as `billing_address`.';
    const NAME_AND_COUNTRY = 'For a download, a name, an email and a country are enough: ask your user for more only if the checkout asks for more in its `messages`. Goods that ship need the full `billing_address`, and a `shipping_address` in the same form, with `street_address`, `address_locality`, `address_region` and `postal_code`.';

    const ADDRESS = [
        'first_name' => 'Ada', 'last_name' => 'Reader', 'street_address' => '1 Main St', 'address_locality' => 'San Francisco',
        'address_region' => 'CA', 'postal_code' => '94105', 'address_country' => 'US',
    ];

    /** On woocommerce_llms_txt_agentic_section. The same text each time: WooCommerce looks for it in the file it serves. */
    public static function addTo($section)
    {
        $product = is_string($section) && ShopSetup::sellsToAgents() ? self::somethingToBuy() : null;
        if ($product === null) return $section;

        $nameAndCountry = AgentAddress::isEnoughFor($product);
        $body = [
            'line_items' => [['item' => ['id' => (string) $product->get_id()], 'quantity' => 1]],
            'buyer' => ['email' => 'ada@example.com', 'first_name' => 'Ada', 'last_name' => 'Reader'],
            'billing_address' => $nameAndCountry ? array_intersect_key(self::ADDRESS, array_flip(['first_name', 'last_name', 'address_country'])) : self::ADDRESS,
        ];
        if ($product->needs_shipping()) $body['shipping_address'] = self::ADDRESS;

        $example = sprintf(self::TEXT, rest_url('wc/ucp/v1/checkout-sessions'), Protocol::jsonEncode($body), $nameAndCountry ? self::NAME_AND_COUNTRY : self::SHIPS);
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
}
