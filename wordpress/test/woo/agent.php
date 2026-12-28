<?php
// An agent at WooCommerce's own checkout, and at its Store API. Shared by cases.php and off.php.

function rest($method, $route, $body = null)
{
    $request = new WP_REST_Request($method, $route);
    $request->set_header('idempotency-key', wp_generate_uuid4());
    if ($body !== null) {
        $request->set_header('content-type', 'application/json');
        $request->set_body(json_encode($body));
    }
    $response = rest_do_request($request);
    $text = wp_json_encode($response->get_data(), JSON_UNESCAPED_SLASHES);
    return ['status' => $response->get_status(), 'text' => $text, 'json' => json_decode($text, true)];
}

function ucp($method, $path, $body = null)
{
    // Each request of an agent's is a PHP process of its own, which saves the session as it ends and loads it anew.
    if (WC()->session !== null) {
        WC()->customer->save();
        WC()->session->save_data();
    }
    WC()->session = WC()->customer = WC()->cart = null;
    unset($GLOBALS['wp_actions']['woocommerce_load_cart_from_session']);
    return rest($method, '/wc/ucp/v1' . $path, $body);
}

function store($method, $path, $body = null)
{
    add_filter('woocommerce_store_api_disable_nonce_check', '__return_true');
    return rest($method, '/wc/store/v1' . $path, $body);
}

function agent_body(WC_Product $product)
{
    return [
        'line_items' => [['item' => ['id' => (string) $product->get_id()], 'quantity' => 1]],
        'buyer' => ['email' => 'reader@example.com', 'first_name' => 'Ada', 'last_name' => 'Reader'],
        'billing_address' => [
            'first_name' => 'Ada', 'last_name' => 'Reader', 'street_address' => '1 Main St', 'address_locality' => 'San Francisco',
            'address_region' => 'CA', 'postal_code' => '94105', 'address_country' => 'US',
        ],
    ];
}

/** A checkout session taken as far as its payment. */
function agent_order(WC_Product $product)
{
    $created = ucp('POST', '/checkout-sessions', agent_body($product));
    return ucp('POST', '/checkout-sessions/' . ($created['json']['id'] ?? 'none') . '/complete', new stdClass());
}

function llms_section()
{
    return wc_get_container()->get(Automattic\WooCommerce\Internal\LlmsTxt\LlmsTxt::class)->get_status()['section'];
}

/** Runs the command llms.txt prints in a real shell, as printed, with curl standing in: what it was given. */
function printed_request($section)
{
    if (preg_match('~```sh\n(curl .+?)\n```~s', $section, $found) !== 1) return null;

    $shell = "curl() { for a in \"\$@\"; do printf '%s\\0' \"\$a\"; done; }\nuuidgen() { echo " . wp_generate_uuid4() . "; }\n";
    $given = explode("\0", rtrim((string) shell_exec($shell . $found[1]), "\0"));
    $request = ['headers' => []];
    foreach ($given as $i => $word) {
        if ($word === '-X') $request['method'] = $given[$i + 1];
        if ($word === '-d') $request['body'] = $given[$i + 1];
        if (strpos($word, 'http') === 0) $request['url'] = $word;
        if ($word === '-H') {
            list($name, $value) = explode(': ', $given[$i + 1], 2);
            $request['headers'][$name] = $value;
        }
    }
    return $request;
}

function send_printed(array $printed)
{
    $request = WP_REST_Request::from_url($printed['url']);
    if (!$request) return ['status' => 0, 'json' => null];

    $request->set_method($printed['method']);
    foreach ($printed['headers'] as $name => $value) $request->set_header($name, $value);
    $request->set_body($printed['body']);
    $response = rest_do_request($request);
    return ['status' => $response->get_status(), 'json' => json_decode(wp_json_encode($response->get_data()), true)];
}

function codes(array $answer)
{
    return array_column($answer['json']['messages'] ?? [], 'code');
}

function link_of(array $answer)
{
    $url = wp_parse_url($answer['json']['continue_url'] ?? '');
    return ($url['path'] ?? '') . '?' . ($url['query'] ?? '');
}
