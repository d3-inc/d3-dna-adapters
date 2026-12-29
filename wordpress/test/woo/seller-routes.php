<?php
// The five calls DNA makes over HTTP.
use D3\Dna\PayLink;

$sold = order();
$item = '/checkout/order-pay/' . $sold->get_id() . '/?pay_for_order=true&key=' . $sold->get_order_key();
$created = call('POST', '/checkout-sessions', create_body($item));
$json = $created['json'];
same('create answers 201', $created['status'], 201);
same('ready, in dollars', [$json['status'], $json['currency']], ['ready_for_complete', 'USD']);
$name = $json['ucp']['payment_handlers']['com.d3.dna.stamp'][0]['config']['pay_once'] ?? null;
same('it names the purchase DNA takes one payment for', preg_match('/^[A-Za-z0-9_]{1,200}$/D', (string) $name), 1);
$again = call('POST', '/checkout-sessions', create_body('/checkout/order-pay/' . $sold->get_id() . '/?key=' . $sold->get_order_key() . '&utm_source=x'))['json'];
same('by the same name through any link to it', [$again['id'] === $json['id'], $again['ucp']['payment_handlers']['com.d3.dna.stamp'][0]['config']['pay_once']], [false, $name]);
$otherOrder = order();
$other = call('POST', '/checkout-sessions', create_body('/checkout/order-pay/' . $otherOrder->get_id() . '/?key=' . $otherOrder->get_order_key()))['json'];
same('and another order by another', $other['ucp']['payment_handlers']['com.d3.dna.stamp'][0]['config']['pay_once'] === $name, false);
same('the name gives nothing of the order\'s key away', strpos($name, substr($sold->get_order_key(), 9)), false);
same('one total, in cents', $json['totals'], [['type' => 'total', 'amount' => 1249]]);
same('it says what is bought', $json['line_items'][0]['item']['title'], 'Payment for order ' . $sold->get_id());
same('it takes DNA\'s stamp', $json['ucp']['payment_handlers']['com.d3.dna.stamp'][0]['id'], 'd3_stamp');
$left = strtotime($json['expires_at']) - time();
same('the price holds for 15 minutes', $left > 890 && $left <= 900, true);
same('creating writes nothing', [count(wc_get_order_notes(['order_id' => $sold->get_id()])), fresh($sold)->get_meta(PayLink::ORDER_META)], [0, '']);
$read = call('GET', '/checkout-sessions/' . $json['id']);
same('get gives the same session', [$read['status'], $read['json']], [200, $json]);

foreach ([
    'a wrong key' => create_body('/checkout/order-pay/' . $sold->get_id() . '/?key=wc_order_wrong'),
    'no such order' => create_body('/checkout/order-pay/99999999/?key=wc_order_wrong'),
    'another page' => create_body('/shop/?key=x'),
    'two of it' => create_body($item, 2),
    'no items' => ['line_items' => []],
    'an item that is a list' => create_body([$item]),
    'text for a body' => '"x"',
    'a broken body' => '{',
    'no body' => null,
] as $name => $body) {
    $answer = call('POST', '/checkout-sessions', $body);
    same("create refuses $name", [$answer['status'] >= 500, isset($answer['json']['id']), isset($answer['json']['totals'])], [false, false, false]);
}
same(
    'a wrong key and a missing order read the same',
    call('POST', '/checkout-sessions', create_body('/checkout/order-pay/' . $sold->get_id() . '/?key=wc_order_wrong'))['json'],
    call('POST', '/checkout-sessions', create_body('/checkout/order-pay/99999999/?key=wc_order_wrong'))['json']
);

$_SERVER['HTTP_HOST'] = 'www.shop.example';
same('asked by a name DNA\'s stamp could not be checked for, nothing is sold', isset(call('POST', '/checkout-sessions', create_body($item))['json']['totals']), false);
$_SERVER['HTTP_HOST'] = 'SHOP.example';
same('its own name in any case is fine', call('POST', '/checkout-sessions', create_body($item))['status'], 201);
$_SERVER['HTTP_HOST'] = HOST;

$cancel = call('POST', '/checkout-sessions/' . $json['id'] . '/cancel');
same('cancel says so', [$cancel['status'], $cancel['json']['status']], [200, 'canceled']);
same('and writes nothing: the price still stands', call('GET', '/checkout-sessions/' . $json['id'])['json']['status'], 'ready_for_complete');

$claims = claims_for($sold, $json['id']);
$complete = '/checkout-sessions/' . $json['id'] . '/complete';
$token = token($claims);
$forged = $token;
$at = strrpos($token, '.') + 5;
$forged[$at] = $forged[$at] === 'A' ? 'B' : 'A';
foreach ([
    'one letter changed' => $forged,
    'an expired one' => token(['iat' => time() - 900, 'exp' => time() - 600] + $claims),
    'one for another shop' => token(['aud' => 'other.example', 'host' => 'other.example'] + $claims),
    'one from another DNA' => token(['iss' => 'https://other.example'] + $claims),
    'a status token' => status_token($claims['order']),
    'none' => '',
    'one that is a list' => [$token],
] as $name => $bad) {
    $answer = call('POST', $complete, complete_body($bad));
    same("a stamp we cannot check is asked for again: $name", $answer['status'], 503);
}
same('no body is asked for again', call('POST', $complete)['status'], 503);
same('and nothing in the shop changes', [fresh($sold)->get_status(), count(wc_get_order_notes(['order_id' => $sold->get_id()]))], ['pending', 0]);

$keyList['asked'] = 0;
foreach (range(1, 5) as $i) call('POST', $complete, complete_body(token($claims, 'dna-stamp+jwt', "unknown-$i")));
same('unknown key ids do not make the shop call DNA each time', $keyList['asked'] <= 1, true);

$done = call('POST', $complete, complete_body($token));
same('complete says completed', [$done['status'], $done['json']['status'], $done['json']['order']['id']], [200, 'completed', (string) $sold->get_id()]);
$read = call('GET', '/checkout-sessions/' . $json['id']);
same('get says completed too', [$read['json']['status'], $read['json']['order']['id']], ['completed', (string) $sold->get_id()]);
same('a second agent with the same session is refused', call('POST', $complete, complete_body(token(claims_for($sold, $json['id']))))['json']['status'], 'canceled');
$unreadable = order();
$signedBefore = preg_replace('/.{40}$/', str_repeat('0', 40), session_for($unreadable));
same('a session from before the shop changed its secret keys: asked again', PayLink::complete(claims_for($unreadable, $signedBefore, ['amount_usd' => '12.490000']), $signedBefore), 'busy');
same('until the deadline, when the shop is told', [PayLink::complete(claims_for($unreadable, $signedBefore, ['amount_usd' => '12.490000', 'fulfil_by' => time() - 1]), $signedBefore), notes_with($unreadable, 'send it back')], ['canceled', 1]);
same('no session of ours', call('GET', '/checkout-sessions/wcp_1_1_1_1_1')['status'], 404);
same('a refused order gives no order id', isset(call('POST', $complete, complete_body(token(claims_for($sold, $json['id']))))['json']['order']), false);

$orderPath = '/orders/' . $sold->get_id();
$own = call('GET', $orderPath, null, ['X-D3-Status-Auth' => status_token($claims['order'])]);
same('DNA reads the order it paid', [$own['status'], $own['json']['checkout_id'], $own['json']['line_items'][0]['status']], [200, $json['id'], 'fulfilled']);
foreach ([
    'nobody' => [],
    'an expired token' => ['X-D3-Status-Auth' => status_token($claims['order'], ['iat' => time() - 900, 'exp' => time() - 600])],
    'a stamp' => ['X-D3-Status-Auth' => $token],
    'a token for another DNA order' => ['X-D3-Status-Auth' => status_token('ord_other')],
] as $name => $headers) {
    same("the order is not shown to $name", call('GET', $orderPath, null, $headers)['status'], 404);
}
$byCard = order();
$byCard->payment_complete('card-1');
same('an order nobody paid through DNA is not shown', call('GET', '/orders/' . $byCard->get_id(), null, ['X-D3-Status-Auth' => status_token('ord_x')])['status'], 404);

foreach ([$created, $read, $done, $cancel, $own, call('GET', '/checkout-sessions/wcp_1_1_1_1_1'), call('POST', $complete)] as $i => $answer) {
    same("answer $i is never cached", strpos($answer['headers']['Cache-Control'] ?? '', 'no-store') !== false, true);
}
