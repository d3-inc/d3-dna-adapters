<?php
// What an agent needs to give for a download, and how it gets the file once its user paid.
use D3\Dna\AgentAddress;
use D3\Dna\AgentDownloads;
use D3\Dna\PayLink;

$brief = function (array $products, $country = 'US', array $more = []) {
    $body = agent_body($products[0]);
    foreach ($products as $i => $product) $body['line_items'][$i] = ['item' => ['id' => (string) $product->get_id()], 'quantity' => 1];
    $body['billing_address'] = $more + ['first_name' => 'Ada', 'last_name' => 'Reader', 'address_country' => $country];
    return $body;
};
$opened = function (array $body) {
    return ucp('POST', '/checkout-sessions', $body)['json'];
};
$required = function () {
    return array_keys(array_filter(WC()->countries->get_country_locale()['default'], function ($field) {
        return $field['required'] ?? false;
    }));
};
$usual = $required();

// ── The address ──────────────────────────────────────────────────────────────

foreach (['US', 'DE', 'GB', 'JP', 'AE'] as $country) {
    $made = $opened($brief([$ebook], $country));
    same("a download to $country: name, email and country are enough", $made['status'] ?? null, 'ready_for_complete');
    $done = ucp('POST', '/checkout-sessions/' . ($made['id'] ?? 'none') . '/complete', new stdClass());
    same("$country: and WooCommerce makes the order", codes($done), ['ESCALATION_REQUIRED', 'AGENT_PAYMENT_AVAILABLE']);
}
$paidOrder = wc_get_order(PayLink::target(link_of($done), '/checkout/order-pay')['order']);
$billing = $paidOrder->get_address('billing');
same('the order has what was given', [$billing['first_name'], $billing['country'], $billing['address_1'], $billing['state']], ['Ada', 'AE', '', '']);
same('after it, WooCommerce asks a person for all it did', [$required(), get_class(WC()->countries)], [$usual, 'WC_Countries']);
$later = $opened(['line_items' => $brief([$ebook])['line_items']]);
$given = $brief([$ebook], 'DE');
unset($given['line_items']);
same('the address can come later, without the products', ucp('PUT', '/checkout-sessions/' . $later['id'], $given)['json']['status'] ?? null, 'ready_for_complete');
update_option('woocommerce_calc_taxes', 'yes');
$whole = ['street_address' => '1 King St', 'address_locality' => 'Toronto', 'address_region' => 'ON', 'postal_code' => 'M5H 1A1'];
$canada = $opened($brief([$ebook], 'CA', $whole));
$moved = $brief([$ebook], 'CA', ['street_address' => '2 King St'] + $whole);
unset($moved['line_items'], $moved['billing_address']['address_region']);
same('a region given before stays, when an update leaves it out', [$canada['status'] ?? null, ucp('PUT', '/checkout-sessions/' . $canada['id'], $moved)['json']['status'] ?? null], ['ready_for_complete', 'ready_for_complete']);
update_option('woocommerce_calc_taxes', 'no');
$france = ['street_address' => '1 Rue de Rivoli', 'address_locality' => 'Paris', 'postal_code' => '75001'];
$parcel = $brief([$ebook], 'FR', $france);
$parcel['shipping_address'] = $parcel['billing_address'];
$opened($parcel);
same('nor does a parcel abroad go to the shop\'s own region', [WC()->customer->get_shipping_country(), WC()->customer->get_shipping_state()], ['FR', '']);
$usualRules = WC()->countries;
WC()->countries = new class extends WC_Countries {
};
same('where another plugin has its own address rules, they stand, and nothing says otherwise', [$opened($brief([$ebook]))['status'] ?? null, AgentAddress::isEnoughFor($ebook)], ['incomplete', false]);
WC()->countries = $usualRules;
$inside = function ($response, $handler, $request) {
    if (strpos($request->get_route(), '/ucp/') !== false) rest_do_request(new WP_REST_Request('GET', '/wp/v2/types'));
    return $response;
};
add_filter('rest_request_before_callbacks', $inside, 20, 3);
same('also when another plugin asks WordPress something meanwhile', $opened($brief([$ebook]))['status'] ?? null, 'ready_for_complete');
remove_filter('rest_request_before_callbacks', $inside, 20);
$taxId = function ($fields) {
    return $fields + ['tax_id' => ['label' => 'Tax ID', 'required' => true]];
};
add_filter('woocommerce_default_address_fields', $taxId);
WC()->countries = new WC_Countries();
same('a field the shop added is still asked for', $opened($brief([$ebook]))['status'] ?? null, 'incomplete');
remove_filter('woocommerce_default_address_fields', $taxId);
WC()->countries = new WC_Countries();
$nameless = $brief([$ebook]);
unset($nameless['billing_address']['last_name'], $nameless['buyer']['last_name']);
same('without a name it is not', $opened($nameless)['status'] ?? null, 'incomplete');
$mailless = $brief([$ebook]);
unset($mailless['buyer']['email']);
same('nor without an email', $opened($mailless)['status'] ?? null, 'incomplete');
$countryless = $brief([$ebook]);
unset($countryless['billing_address']['address_country']);
same('a country left out is the shop\'s own, as WooCommerce has it', $opened($countryless)['status'] ?? null, 'ready_for_complete');
$book = product_to_ship(9);
same('goods that ship need the whole address', $opened($brief([$book]))['status'] ?? null, 'incomplete');
same('also beside a download', $opened($brief([$ebook, $book]))['status'] ?? null, 'incomplete');
update_option('woocommerce_ship_to_countries', 'disabled');
same('and in a shop with shipping turned off', $opened($brief([$book]))['status'] ?? null, 'incomplete');
delete_option('woocommerce_ship_to_countries');
update_option('woocommerce_calc_taxes', 'yes');
same('a shop that charges tax needs it for a download', $opened($brief([$ebook]))['status'] ?? null, 'incomplete');
update_option('woocommerce_calc_taxes', 'no');
$refused = new WP_REST_Request('POST', '/wc/ucp/v1/checkout-sessions');
rest_do_request($refused);
same('a request WooCommerce refuses leaves its rules as they were', [$required(), get_class(WC()->countries)], [$usual, 'WC_Countries']);
$book->delete(true);

// ── The file ─────────────────────────────────────────────────────────────────

$its = '/checkout-sessions/' . $done['json']['id'];
$files = function ($answer = null) use ($its) {
    return array_values(array_filter(($answer ?? ucp('GET', $its))['json']['links'] ?? [], function ($link) {
        return $link['type'] === 'download';
    }));
};
same('no file before it is paid', [$files(), $files($done)], [[], []]);
$paidSession = session_for($paidOrder);
PayLink::complete(claims_for($paidOrder, $paidSession), $paidSession);
$read = ucp('GET', $its);
$given = $files($read);
same('once paid, the session gives the file', [$read['json']['status'], count($given), $given[0]['title'] ?? null], ['completed', 1, 'Download Ebook']);
wp_parse_str((string) wp_parse_url($given[0]['url'] ?? '', PHP_URL_QUERY), $asks);
same('by WooCommerce\'s own link for that order', [strpos($given[0]['url'] ?? '', home_url('/?')), (int) ($asks['download_file'] ?? 0), ($asks['order'] ?? null) === fresh($paidOrder)->get_order_key()], [0, $ebook->get_id(), true]);
same('which does not carry the buyer\'s email', strpos($given[0]['url'] ?? 'reader@', 'reader'), false);
same('no other answer carries it: WooCommerce keeps those', $files(ucp('POST', $its . '/complete', new stdClass())), []);
same('nor another session', $files(ucp('GET', '/checkout-sessions/' . $opened($brief([$ebook]))['id'])), []);
same('nor one with a letter changed', ucp('GET', $its . 'x')['json']['links'] ?? [], []);

$elsewhere = function ($list) {
    foreach (['https://other.example/?order=' . wc_get_orders(['limit' => 1])[0]->get_order_key(), home_url('/?file=1'), ''] as $url) {
        $list[] = ['download_url' => $url, 'download_name' => 'x', 'downloads_remaining' => '', 'access_expires' => null];
    }
    return $list;
};
add_filter('woocommerce_order_get_downloadable_items', $elsewhere);
same('a link another plugin put there is left out', count($files()), 1);
remove_filter('woocommerce_order_get_downloadable_items', $elsewhere);
update_option('woocommerce_downloads_require_login', 'yes');
same('a guest\'s download needs no account, so its link stays', count($files()), 1);
$paidOrder->set_customer_id(1);
$paidOrder->save();
same('no link where a download needs an account', $files(), []);
$paidOrder->set_customer_id(0);
$paidOrder->save();
update_option('woocommerce_downloads_require_login', 'no');
$allowed = "UPDATE {$wpdb->prefix}woocommerce_downloadable_product_permissions SET downloads_remaining = %s, access_expires = %s WHERE order_id = %d";
$wpdb->query($wpdb->prepare($allowed, '0', gmdate('Y-m-d', time() + 5 * DAY_IN_SECONDS), $paidOrder->get_id()));
same('nor once it was downloaded as often as it may be', $files(), []);
$wpdb->query($wpdb->prepare($allowed, '3', gmdate('Y-m-d', time() - 2 * DAY_IN_SECONDS), $paidOrder->get_id()));
same('nor once its time is over', $files(), []);
$wpdb->query($wpdb->prepare($allowed, '3', gmdate('Y-m-d', time() + 5 * DAY_IN_SECONDS), $paidOrder->get_id()));
same('and before that it is there', count($files()), 1);
$wpdb->query($wpdb->prepare($allowed, '3', gmdate('Y-m-d'), $paidOrder->get_id()));
same('its last day included', count($files()), 1);
$writes = new WP_REST_Request('POST', '/wc/ucp/v1' . $its);
$kept = AgentDownloads::addTo(new WP_REST_Response($read['json'] + ['links' => []]), [], $writes)->get_data();
same('no answer to a POST gets one, whatever it says', count($kept['links']), count($read['json']['links']));
$paidOrder = fresh($paidOrder);
$when = $paidOrder->get_date_paid();
$paidOrder->set_date_paid(null);
$paidOrder->save();
same('nor one that has no payment', $files(), []);
$paidOrder->set_date_paid($when);
$paidOrder->save();
foreach (['refunded', 'cancelled', 'on-hold'] as $later) {
    fresh($paidOrder)->update_status($later);
    same("nor once the order is $later", $files(), []);
}
