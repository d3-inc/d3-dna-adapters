<?php
// How to buy, in llms.txt: its example is sent as printed.
$section = llms_section();
$howTo = (string) strstr($section, '## Buy with USDC');
same('llms.txt keeps what WooCommerce says, first', strpos($section, '## Agentic capabilities'), 0);
same('and says how to buy, once', substr_count($section, '## Buy with USDC'), 1);
same('in under 40 lines', $howTo !== '' && substr_count(trim($howTo), "\n") < 39, true);
foreach ([
    'check that you have a wallet', 'Ask your user where the wallet is', 'Never search their computer', 'USDC', 'Base Sepolia', 'no other coin', 'If they have none', 'faucet.circle.com', 'only your user can read', 'tell them the network and the amount', 'each link of type `download`', 'the same key only to repeat', 'only if the checkout asks for more',
] as $part) {
    same("about the wallet it says: $part", strpos($howTo, $part) !== false, true);
}
same('before the first request', strpos($howTo, 'wallet') < strpos($howTo, '```sh'), true);
same('for a download, it asks for a name, an email and a country', array_keys(json_decode((printed_request($howTo) ?? ['body' => '{}'])['body'], true)['billing_address'] ?? []), ['first_name', 'last_name', 'address_country']);
same('the same each time, as WooCommerce looks for it in the file it serves', llms_section(), $section);
$printed = printed_request($howTo) ?? ['method' => null, 'url' => 'none', 'headers' => [], 'body' => ''];
same('its example is for the checkout', [$printed['method'], $printed['url']], ['POST', rest_url('wc/ucp/v1/checkout-sessions')]);
same('with a key of a length WooCommerce takes', preg_match('/^[A-Za-z0-9_-]{22,191}$/D', $printed['headers']['Idempotency-Key'] ?? ''), 1);
$bought = send_printed($printed);
same('sent as printed, it makes a checkout', [$bought['status'], $bought['json']['status'] ?? null], [201, 'ready_for_complete']);
$handed = ucp('POST', '/checkout-sessions/' . ($bought['json']['id'] ?? 'none') . '/complete', new stdClass());
same('and the next step it names gives a link an agent can pay', codes($handed), ['ESCALATION_REQUIRED', 'AGENT_PAYMENT_AVAILABLE']);

$cutShort = printed_request($howTo) ?? $printed;
$signal = ended(elsewhere('/dev/null', 'order', base64_encode(json_encode($cutShort))));
$again = send_printed($cutShort);
same('a first request the host killed holds its key, and llms.txt names that answer', [$signal, $again['status'], codes($again), strpos($howTo, 'HTTP 409 with `IDEMPOTENCY_CONFLICT`') !== false], [9, 409, ['IDEMPOTENCY_CONFLICT'], true]);
same('a new key gets the checkout at once, as it says', send_printed(['headers' => ['Idempotency-Key' => wp_generate_uuid4()] + $cutShort['headers']] + $cutShort)['status'], 201);
$ageKey = function ($seconds) use ($wpdb, $cutShort) {
    $wpdb->update($wpdb->prefix . 'wc_ucp_idempotency_keys', ['created_at' => gmdate('Y-m-d H:i:s', time() - $seconds)], ['idempotency_key' => $cutShort['headers']['Idempotency-Key']]);
};
$ageKey(290);
same('WooCommerce holds the old one for five minutes', send_printed($cutShort)['status'], 409);
$ageKey(301);
same('and no longer', send_printed($cutShort)['status'], 201);

$ids = wc_get_products(['limit' => -1, 'status' => 'publish', 'return' => 'ids']);
foreach ($ids as $id) wp_update_post(['ID' => $id, 'post_status' => 'draft']);
wc_delete_product_transients();
$free = product('0');
$gone = product('5.00', 0);
same('with nothing to sell, no example that would not work', strpos(llms_section(), 'USDC'), false);
$shirt = new WC_Product_Variable();
$size = new WC_Product_Attribute();
$size->set_name('Size');
$size->set_options(['S', 'M']);
$size->set_variation(true);
$shirt->set_props(['name' => 'Shirt', 'status' => 'publish', 'attributes' => [$size]]);
$shirt->save();
$variation = function ($which) use ($shirt) {
    $made = new WC_Product_Variation();
    $made->set_props(['parent_id' => $shirt->get_id(), 'regular_price' => '9.00', 'virtual' => true, 'status' => 'publish', 'attributes' => ['size' => $which]]);
    $made->save();
    return $made;
};
$any = $variation('');
same('nor one that leaves a choice open', strpos(llms_section(), 'USDC'), false);
$small = $variation('S');
$printed = printed_request(llms_section()) ?? ['method' => 'POST', 'url' => rest_url('none'), 'headers' => [], 'body' => '{}'];
same('a shop of products with options names one of them', send_printed($printed)['json']['status'] ?? null, 'ready_for_complete');
same('and that one', json_decode($printed['body'], true)['line_items'][0]['item']['id'] ?? null, (string) $small->get_id());
$shirt->delete(true);
$poster = product('5.00');
$poster->set_virtual(false);
$poster->set_downloadable(false);
$poster->save();
$printed = printed_request(llms_section()) ?? ['body' => '{}'];
$sent = json_decode($printed['body'], true);
same('goods the shop ships nowhere are no example', $sent, []);
$zone = new WC_Shipping_Zone();
$zone->set_zone_name('Canada');
$zone->add_location('CA', 'country');
$zone->save();
$method = $zone->add_shipping_method('free_shipping');
same('nor goods it ships to another country only', strpos(llms_section(), 'USDC'), false);
$zone->clear_locations();
$zone->add_location('US', 'country');
$zone->save();
update_option('woocommerce_free_shipping_' . $method . '_settings', ['requires' => 'min_amount', 'min_amount' => '100']);
same('nor where shipping is offered from a higher total only', strpos(llms_section(), 'USDC'), false);
$flat = $zone->add_shipping_method('flat_rate');
update_option('woocommerce_flat_rate_' . $flat . '_settings', ['cost' => '']);
same('nor by a rate with its price left empty', strpos(llms_section(), 'USDC'), false);
update_option('woocommerce_free_shipping_' . $method . '_settings', ['requires' => '']);
$printed = printed_request(llms_section()) ?? ['method' => 'POST', 'url' => rest_url('none'), 'headers' => [], 'body' => '{}'];
$sent = json_decode($printed['body'], true);
same('goods that ship come with an address to ship to', [$sent['line_items'][0]['item']['id'] ?? null, isset($sent['shipping_address'])], [(string) $poster->get_id(), true]);
same('and that works as printed too', send_printed($printed)['json']['status'] ?? null, 'ready_for_complete');
$zone->delete(true);
update_option('woocommerce_allowed_countries', 'specific');
update_option('woocommerce_specific_allowed_countries', ['CA']);
$poster->set_virtual(true);
$poster->save();
same('nor does a shop that sells to another country only', strpos(llms_section(), 'USDC'), false);
update_option('woocommerce_allowed_countries', 'all');
foreach ([$free, $gone, $poster] as $each) $each->delete(true);
foreach ($ids as $id) wp_update_post(['ID' => $id, 'post_status' => 'publish']);

update_option('woocommerce_currency', 'EUR');
same('no way to buy in a shop that sells in euros', strpos(llms_section(), 'USDC'), false);
update_option('woocommerce_currency', 'USD');
update_option('woocommerce_enable_guest_checkout', 'no');
same('nor where guests may not', strpos(llms_section(), 'USDC'), false);
update_option('woocommerce_enable_guest_checkout', 'yes');
