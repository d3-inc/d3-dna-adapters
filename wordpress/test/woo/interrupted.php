<?php
// The shop stops part-way through a payment, and DNA asks again.
use D3\Dna\PayLink;

/** Ends the request at the nth write to the database, as a killed process would. Whether it got that far. */
function dies_at_write($nth, callable $work)
{
    $writes = 0;
    $die = function ($sql) use (&$writes, $nth) {
        // WooCommerce catches an Exception and carries on; nothing catches this.
        if (preg_match('/^\s*(INSERT|UPDATE|DELETE|REPLACE)/i', $sql) && strpos($sql, '_order_lock_') === false && ++$writes === $nth) throw new Error('killed');
        return $sql;
    };
    add_filter('query', $die);
    try {
        $work();
        return false;
    } catch (Error $error) {
        if ($error->getMessage() !== 'killed') throw $error;
        return true;
    } finally {
        remove_filter('query', $die);
    }
}

$physical = product_to_ship(500);
$wrong = [];
$deaths = 0;
for ($nth = 1; $nth < 200; $nth++) {
    $order = order([], $physical);
    $session = session_for($order);
    $claims = claims_for($order, $session);
    $died = dies_at_write($nth, function () use ($claims, $session) {
        PayLink::complete($claims, $session);
    });
    if (!$died) break;

    $deaths++;
    wp_cache_flush();
    $answer = PayLink::complete($claims, $session);
    $after = fresh($order);
    $state = [
        $answer,
        $after->get_status(),
        $after->get_transaction_id() === $claims['order'],
        (bool) $after->get_date_paid(),
        notes_with($order, PAYER) >= 1,
        notes_with($order, 'send it back'),
    ];
    if ($state !== ['completed', 'processing', true, true, true, 0]) $wrong[$nth] = $state;
}
same('the shop can die at any write and the next try still completes the order', $wrong, []);
same('and it did die at many', $deaths > 5, true);

$cut = order([], $physical);
$cutSession = session_for($cut);
$cutClaims = claims_for($cut, $cutSession);
$kill = function () {
    throw new Error('killed');
};
add_action('woocommerce_order_status_processing', $kill, 1);
try {
    PayLink::complete($cutClaims, $cutSession);
} catch (Error $error) {
    if ($error->getMessage() !== 'killed') throw $error;
}
remove_action('woocommerce_order_status_processing', $kill, 1);
$noAmount = order();
$noAmountClaims = claims_for($noAmount, session_for($noAmount));
unset($noAmountClaims['amount_usd']);
$noAmount->payment_complete($noAmountClaims['order']);
same('a payment already on its order completes with no amount named', PayLink::complete($noAmountClaims, $noAmountClaims['quote_ref']), 'completed');
same('and the note makes none up', [notes_with($noAmount, 'paid $0.00'), notes_with($noAmount, 'paid an amount in USDC')], [0, 1]);
same('an order that was cut short completes', PayLink::complete($cutClaims, $cutSession), 'completed');
same('and the shop is told to look at its stock and emails', notes_with($cut, 'stopped part-way'), 1);
same('once', [PayLink::complete($cutClaims, $cutSession), notes_with($cut, 'stopped part-way')], ['completed', 1]);
$uncut = after('__return_true');
same('and that the emails are on their way', notes_with($cut, 'are sent within'), 1);
same('an order paid before this version is not promised any', [notes_with($noAmount, 'are sent within'), notes_with($noAmount, 'downloads and emails')], [0, 1]);
same('an order that was not says no such thing', notes_with($uncut['order'], 'stopped part-way'), 0);

$untold = order(['status' => 'cancelled']);
$untoldSession = session_for($untold);
$untoldClaims = claims_for($untold, $untoldSession);
add_filter('pre_wp_mail', $kill, 1);
try {
    PayLink::complete($untoldClaims, $untoldSession);
} catch (Error $error) {
    if ($error->getMessage() !== 'killed') throw $error;
}
remove_filter('pre_wp_mail', $kill, 1);
same('cut short while it told the shop to refund, it tells it on the next try', [PayLink::complete($untoldClaims, $untoldSession), mails_with($untoldClaims['order'])], ['canceled', 1]);

$half = order();
$halfSession = session_for($half);
$halfClaims = claims_for($half, $halfSession);
$half->update_meta_data(PayLink::ORDER_META, $halfClaims['order']);
$half->update_meta_data(PayLink::SESSION_META, $halfSession);
$half->save_meta_data();
same('refused at the deadline, when only a part of the payment was saved', PayLink::complete(['fulfil_by' => time() - 1] + $halfClaims, $halfSession), 'canceled');
fresh($half)->payment_complete('card-55');
same('a person who pays later does not turn that refusal round', PayLink::complete($halfClaims, $halfSession), 'canceled');
same('nor does its session read as paid', PayLink::paidOrder($halfSession), null);
same('and nobody is told it was paid twice', notes_with($half, 'was paid twice') + notes_with($half, 'It was paid twice'), 0);

$deleted = order();
$deletedSession = session_for($deleted);
$deletedClaims = claims_for($deleted, $deletedSession);
$deleted->delete(true);
same('an order deleted since is refused, and the shop gets an email', [PayLink::complete($deletedClaims, $deletedSession), mails_with($deletedClaims['order'])], ['canceled', 1]);
same('the same note again tells nobody twice', [PayLink::complete($deletedClaims, $deletedSession), mails_with($deletedClaims['order'])], ['canceled', 1]);
