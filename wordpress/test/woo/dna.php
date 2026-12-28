<?php
// DNA as this shop sees it: its signing keys, the notes it signs, and the calls it makes.
use D3\Dna\PaySession;

const ISSUER = 'https://dna.example';
const HOST = 'shop.example';
const API = '/d3-dna/v1/ucp';
const PAYER = '0x1111111111111111111111111111111111111111';

$_SERVER['HTTP_HOST'] = HOST;
$pair = sodium_crypto_sign_keypair();
$keyList = ['answers' => true, 'asked' => 0];
function forget_keys(array $names = ['', '_asked'])
{
    foreach ($names as $end) delete_transient('d3_dna_keys_' . md5(ISSUER) . $end);
}
// This run signs with a pair of its own, and the shop may still hold the last run's.
forget_keys();

function base64url($bytes)
{
    return rtrim(strtr(base64_encode($bytes), '+/', '-_'), '=');
}
add_filter('pre_http_request', function ($answer, $args, $url) use (&$keyList, $pair) {
    if ($url !== ISSUER . '/.well-known/d3-dna-keys.json') return $answer;

    $keyList['asked']++;
    if (!$keyList['answers']) return new WP_Error('http_request_failed', 'timed out');
    $key = ['kty' => 'OKP', 'crv' => 'Ed25519', 'kid' => 'k1', 'x' => base64url(sodium_crypto_sign_publickey($pair))];
    return ['headers' => [], 'body' => json_encode(['keys' => [$key]]), 'response' => ['code' => 200, 'message' => 'OK'], 'cookies' => []];
}, 10, 3);

function token(array $claims, $typ = 'dna-stamp+jwt', $kid = 'k1')
{
    global $pair;
    $signed = base64url(json_encode(['alg' => 'EdDSA', 'typ' => $typ, 'kid' => $kid])) . '.' . base64url(json_encode($claims));
    return $signed . '.' . base64url(sodium_crypto_sign_detached($signed, sodium_crypto_sign_secretkey($pair)));
}

/** The claims DNA signs for an order it took money for. */
function claims_for(WC_Order $order, $session, array $over = [])
{
    static $n = 0;
    return $over + [
        'iss' => ISSUER, 'aud' => HOST, 'host' => HOST, 'method' => 'GET',
        'path' => '/checkout/order-pay/' . $order->get_id(),
        'query' => 'pay_for_order=true&key=' . $order->get_order_key(),
        'order' => 'ord_' . ++$n . bin2hex(random_bytes(4)),
        'amount_usd' => number_format((PaySession::read($session, 0)['cents'] ?? 0) / 100, 2, '.', '') . '0000',
        'rail' => 'x402', 'funds' => 'taken', 'payer' => PAYER, 'quote_ref' => $session,
        'iat' => time(), 'exp' => time() + 300, 'fulfil_by' => time() + 900,
    ];
}

function status_token($dnaOrder, array $over = [])
{
    return token($over + ['iss' => ISSUER, 'aud' => HOST, 'order' => $dnaOrder, 'iat' => time(), 'exp' => time() + 30], 'dna-status+jwt');
}

function call($method, $path, $body = null, array $headers = [])
{
    $request = new WP_REST_Request($method, API . $path);
    foreach ($headers as $name => $value) $request->set_header($name, $value);
    if ($body !== null) {
        $request->set_header('content-type', 'application/json');
        $request->set_body(is_string($body) ? $body : json_encode($body));
    }
    $response = rest_do_request($request);
    return ['status' => $response->get_status(), 'headers' => $response->get_headers(), 'json' => json_decode(json_encode($response->get_data()), true)];
}

function create_body($item, $quantity = 1)
{
    return ['line_items' => [['item' => ['id' => $item], 'quantity' => $quantity]]];
}

function complete_body($token)
{
    return ['payment' => ['instruments' => [['id' => 'd3_stamp_1', 'handler_id' => 'd3_stamp', 'type' => 'd3_stamp', 'credential' => ['type' => 'd3_stamp', 'token' => $token]]]]];
}
