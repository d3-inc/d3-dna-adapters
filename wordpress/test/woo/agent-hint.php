<?php
// What WooCommerce's answers tell an agent.
use D3\Dna\PayLink;

$payable = agent_order($ebook);
same('WooCommerce hands the payment to a person', [$payable['json']['status'], codes($payable)[0]], ['requires_escalation', 'ESCALATION_REQUIRED']);
same('and we say an agent can pay', codes($payable), ['ESCALATION_REQUIRED', 'AGENT_PAYMENT_AVAILABLE']);
$hint = $payable['json']['messages'][1];
same('as information, about the link', [$hint['type'], $hint['path'], $hint['content_type']], ['info', '$.continue_url', 'plain']);
same('it says to pay only an approved total', strpos($hint['content'], 'If your user has approved this total'), 0);
same('an empty object WooCommerce sent stays one', strpos($payable['text'], '"payment_handlers":{}') !== false, true);
same('a later read says it too, once', codes(ucp('GET', '/checkout-sessions/' . $payable['json']['id'])), ['ESCALATION_REQUIRED', 'AGENT_PAYMENT_AVAILABLE']);

$itsOrder = wc_get_order(PayLink::target(link_of($payable), '/checkout/order-pay')['order']);
same('the link it names can be priced', call('POST', '/checkout-sessions', create_body(link_of($payable)))['json']['totals'][0]['amount'], 1249);
$itsOrder->set_currency('EUR');
$itsOrder->save();
same('no price, no hint: another currency', codes(ucp('GET', '/checkout-sessions/' . $payable['json']['id'])), ['ESCALATION_REQUIRED']);
$itsOrder->set_currency('USD');
$itsOrder->set_customer_id(1);
$itsOrder->save();
same('no price, no hint: a signed-in customer\'s order', codes(ucp('GET', '/checkout-sessions/' . $payable['json']['id'])), ['ESCALATION_REQUIRED']);
$itsOrder->set_customer_id(0);
$itsOrder->save();
$itsSession = session_for($itsOrder);
same('paid through DNA', PayLink::complete(claims_for($itsOrder, $itsSession), $itsSession), 'completed');
$after = ucp('GET', '/checkout-sessions/' . $payable['json']['id']);
same('WooCommerce tells the agent it is done, and we add nothing', [$after['json']['status'], $after['json']['order']['id'], codes($after)], ['completed', (string) $itsOrder->get_id(), []]);
same('no hint on a cart that is free', codes(agent_order(product('0'))), ['ESCALATION_REQUIRED']);
same('nor before the order is placed', in_array('AGENT_PAYMENT_AVAILABLE', codes(ucp('POST', '/checkout-sessions', agent_body($ebook))), true), false);

$note = 'This shop also takes USDC from AI agents, without a browser. That option is not in payment_methods here: it is on the UCP checkout at '
    . rest_url('wc/ucp/v1/checkout-sessions') . ', described in ' . home_url('/.well-known/ucp') . '. An order placed here can only be paid with the methods listed here.';
$cart = store('GET', '/cart');
same('the Store API cart says where agents can pay', $cart['json']['agent_checkout'] ?? null, $note);
same('first, where it is read', array_key_first($cart['json']), 'agent_checkout');
same('and leaves the rest as it was', isset($cart['json']['items'], $cart['json']['payment_methods']), true);
same('other Store API answers do not', isset(store('GET', '/products')['json']['agent_checkout']), false);
same('nor its errors', isset(store('POST', '/cart/add-item', ['id' => 999999])['json']['agent_checkout']), false);
update_option('woocommerce_currency', 'EUR');
same('not in a shop that sells in euros', isset(store('GET', '/cart')['json']['agent_checkout']), false);
update_option('woocommerce_currency', 'USD');
update_option('woocommerce_price_num_decimals', '3');
same('nor with prices we cannot charge', isset(store('GET', '/cart')['json']['agent_checkout']), false);
update_option('woocommerce_price_num_decimals', '2');
update_option('woocommerce_enable_guest_checkout', 'no');
same('nor where WooCommerce sells to no agent: guests may not buy', isset(store('GET', '/cart')['json']['agent_checkout']), false);
update_option('woocommerce_enable_guest_checkout', 'yes');
update_option('woocommerce_feature_ucp_enabled', 'no');
same('nor with its agent checkout off', isset(store('GET', '/cart')['json']['agent_checkout']), false);
update_option('woocommerce_feature_ucp_enabled', 'yes');
same('and again once it is on', isset(store('GET', '/cart')['json']['agent_checkout']), true);
$inCart = store('POST', '/cart/add-item', ['id' => $ebook->get_id(), 'quantity' => 1]);
same('a cart with something in it says so too', isset($inCart['json']['agent_checkout']), true);
same('but a list in it stays a list', [array_keys(store('GET', '/cart/items')['json']), store('GET', '/cart/coupons')['json']], [[0], []]);
store('DELETE', '/cart/items');
