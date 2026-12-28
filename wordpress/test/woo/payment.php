<?php
// A payment lands, or comes too late for the order it was for.
use Automattic\WooCommerce\StoreApi\Utilities\OrderController;
use D3\Dna\PayLink;

$session = session_for($pending);
$claims = claims_for($pending, $session);
same('a good stamp completes', PayLink::complete($claims, $session), 'completed');
same('the download order is completed', fresh($pending)->get_status(), 'completed');
same('the DNA order id is the transaction id', fresh($pending)->get_transaction_id(), $claims['order']);
same('it says how it was paid', fresh($pending)->get_payment_method_title(), 'AI agent payment (DNA)');
same('the note tells the shop who paid, through which DNA, and where the money is', [notes_with($pending, PAYER), notes_with($pending, 'dna.example'), notes_with($pending, 'your D3 wallet')], [1, 1, 1]);
same('the buyer may download', count(fresh($pending)->get_downloadable_items()), 1);
same('the same stamp again', PayLink::complete($claims, $session), 'completed');
same('and one payment note only', [notes_with($pending, 'Payment via'), notes_with($pending, PAYER)], [1, 1]);
same('nobody is asked to send money back', mails_with('send it back'), 0);

$otherClaims = claims_for($pending, $session);
same('another DNA order on a paid order', PayLink::complete($otherClaims, $session), 'canceled');
same('the shop is told of the money', [notes_with($pending, $otherClaims['order']), mails_with($otherClaims['order'])], [1, 1]);
same('in its own wallet, for the shop to send back', notes_with($pending, 'The money is in your D3 wallet, so send it back from there'), 1);
same('nobody else is said to owe it', notes_with($pending, 'DNA owes'), 0);
same('asked again, the answer is the same', PayLink::complete($otherClaims, $session), 'canceled');
same('and the shop is told once', [notes_with($pending, $otherClaims['order']), mails_with($otherClaims['order'])], [1, 1]);
same('the first payment stands', fresh($pending)->get_transaction_id(), $claims['order']);

$physical = product_to_ship(5);
$shipped = order([], $physical);
$shippedSession = session_for($shipped);
same('an order to ship completes too', PayLink::complete(claims_for($shipped, $shippedSession), $shippedSession), 'completed');
same('and waits for the shop to send it', fresh($shipped)->get_status(), 'processing');
wp_cache_flush();
same('stock goes down once', wc_get_product($physical->get_id())->get_stock_quantity(), 4);

$cancelled = after(function ($order) {
    $order->update_status('cancelled');
});
same('cancelled after the price', $cancelled['answer'], 'canceled');
same('and it stays cancelled', $cancelled['order']->get_status(), 'cancelled');
same('unpaid', $cancelled['order']->get_date_paid(), null);
$cancelled['order']->update_status('pending');
same('money sent back is never taken again, even once the order could be paid', PayLink::complete($cancelled['claims'], $cancelled['session']), 'canceled');

$edited = after(function ($order) {
    $order->set_total('20.00');
    $order->save();
});
same('total edited after the price', $edited['answer'], 'canceled');
same('and left unpaid', $edited['order']->get_status(), 'pending');

$carded = after(function ($order) {
    $order->payment_complete('card-9');
});
same('paid by card after the price', $carded['answer'], 'canceled');
same('the card payment stands', $carded['order']->get_transaction_id(), 'card-9');

$slow = order();
$sessionS = session_for($slow);
$wait = function ($total) {
    usleep(2100000);
    return $total;
};
add_filter('woocommerce_order_get_total', $wait);
same('a payment whose time runs out while it is checked is refused', PayLink::complete(claims_for($slow, $sessionS, ['fulfil_by' => time() + 2]), $sessionS), 'canceled');
remove_filter('woocommerce_order_get_total', $wait);
same('and the order is not paid', fresh($slow)->get_date_paid(), null);

$unsaved = order();
$sessionU = session_for($unsaved);
$claimsU = claims_for($unsaved, $sessionU, ['amount_usd' => '0.010000']);
$lose = function ($sql) {
    return strpos($sql, 'INSERT') === 0 && strpos($sql, PayLink::REFUSED_META) !== false ? 'DO 0' : $sql;
};
add_filter('query', $lose);
same('a refusal the database lost is not given', PayLink::complete($claimsU, $sessionU), 'busy');
remove_filter('query', $lose);
same('nor is the shop told to refund it yet', notes_with($unsaved, 'send it back'), 0);
same('until it is kept', [PayLink::complete($claimsU, $sessionU), notes_with($unsaved, 'send it back')], ['canceled', 1]);

$a = order();
$b = order();
$sessionA = session_for($a);
$sessionB = session_for($b);
same('a stamp for another session decides nothing here', PayLink::complete(claims_for($a, $sessionA), $sessionB), 'busy');
same('and nobody is told to refund it', [notes_with($a, 'send it back'), notes_with($b, 'send it back')], [0, 0]);
same('a stamp that names both', PayLink::complete(claims_for($a, $sessionB), $sessionB), 'canceled');
same('a stamp with another key', PayLink::complete(claims_for($b, $sessionB, ['query' => 'key=wc_order_wrong']), $sessionB), 'canceled');
same('a stamp for another amount', PayLink::complete(claims_for($b, $sessionB, ['amount_usd' => '0.010000']), $sessionB), 'canceled');
same('each refusal is told', notes_with($b, 'send it back'), 3);
same('neither is paid', [fresh($a)->get_status(), fresh($b)->get_status()], ['pending', 'pending']);

$locked = order();
$sessionL = session_for($locked);
$claimsL = claims_for($locked, $sessionL);
$wpdb->insert($wpdb->options, ['option_name' => OrderController::ORDER_LOCK_OPTION_PREFIX . $locked->get_id(), 'option_value' => number_format(microtime(true) + 60, 6, '.', ''), 'autoload' => 'no']);
same('order locked by another request', PayLink::complete($claimsL, $sessionL), 'busy');
same('nothing changed', fresh($locked)->get_status(), 'pending');
$wpdb->delete($wpdb->options, ['option_name' => OrderController::ORDER_LOCK_OPTION_PREFIX . $locked->get_id()]);
same('and the next try completes it', PayLink::complete($claimsL, $sessionL), 'completed');

same('price expired but the id is under an hour old', after('__return_true', [], time() - 3500)['answer'], 'completed');
same('an id over an hour past its price', after('__return_true', [], time() - 3700)['answer'], 'canceled');
$old = after('__return_true');
$oldSession = session_for($old['order'], 1249, time() - 9000);
same('a paid order is confirmed however old the id', PayLink::complete(['quote_ref' => $oldSession] + $old['claims'], $oldSession), 'completed');

$stuck = order();
$sessionS = session_for($stuck);
$claimsS = claims_for($stuck, $sessionS);
$refuse = function () {
    return [];
};
add_filter('woocommerce_valid_order_statuses_for_payment_complete', $refuse);
same('WooCommerce did not take it: ask again', PayLink::complete($claimsS, $sessionS), 'busy');
remove_filter('woocommerce_valid_order_statuses_for_payment_complete', $refuse);
same('and then it does', PayLink::complete($claimsS, $sessionS), 'completed');

$tooLate = after('__return_true', ['fulfil_by' => time() - 1]);
same('past the deadline the stamp is still good, and the order is not DNA\'s any more', $tooLate['answer'], 'canceled');
same('it stays unpaid, and the shop is told of the money', [$tooLate['order']->get_status(), notes_with($tooLate['order'], 'send it back')], ['pending', 1]);
same('a stamp that names no deadline is as good as late', after('__return_true', ['fulfil_by' => null])['answer'], 'canceled');
$inTime = after('__return_true');
same('an order paid in time is confirmed after the deadline', PayLink::complete(['fulfil_by' => time() - 1] + $inTime['claims'], $inTime['session']), 'completed');
