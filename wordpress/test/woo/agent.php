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

function codes(array $answer)
{
    return array_column($answer['json']['messages'] ?? [], 'code');
}

function link_of(array $answer)
{
    $url = wp_parse_url($answer['json']['continue_url'] ?? '');
    return ($url['path'] ?? '') . '?' . ($url['query'] ?? '');
}
