<?php
// What the plugin does to real WooCommerce orders. `wp eval-file cases.php <storage> <php>`, via run.sh.
use Automattic\WooCommerce\StoreApi\Utilities\OrderController;
use Automattic\WooCommerce\Utilities\OrderUtil;
use D3\Dna\PayLink;
use D3\Dna\PaySession;

// wp-cli runs this inside a function of its own.
global $failed, $passed, $mails, $pair, $ebook, $wpdb;
$failed = 0;
$passed = 0;

function same($name, $got, $want)
{
    global $failed, $passed;
    if ($got === $want) {
        $passed++;
        return;
    }

    $failed++;
    echo "  FAIL $name\n       got " . substr(json_encode($got), 0, 600) . "\n       want " . substr(json_encode($want), 0, 600) . "\n";
}

// Notices from this plugin's files count; WooCommerce's and WordPress's own do not.
set_error_handler(function ($level, $message, $file, $line) {
    if (strpos($file, '/plugins/d3-dna/') === false && strpos($file, '/cases/') === false) return false;
    if (error_reporting() & $level) same("no PHP notice: $message at " . basename($file) . ":$line", true, false);
    return true;
});

$mails = [];
add_filter('pre_wp_mail', function ($sent, $mail) use (&$mails) {
    $mails[] = $mail;
    return true;
}, 10, 2);

// ── DNA, as this shop sees it ────────────────────────────────────────────────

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

// ── Orders ───────────────────────────────────────────────────────────────────

function product($price = '12.49', $stock = null)
{
    $product = new WC_Product_Simple();
    $product->set_props(['name' => 'Ebook', 'regular_price' => $price, 'virtual' => true, 'downloadable' => true, 'manage_stock' => $stock !== null, 'stock_quantity' => $stock, 'status' => 'publish']);
    $file = new WC_Product_Download();
    $file->set_id('f1');
    $file->set_name('Ebook');
    $file->set_file('https://shop.example/ebook.pdf');
    $product->set_downloads([$file]);
    $product->save();
    return $product;
}

function order(array $props = [], $product = null, $quantity = 1)
{
    $order = wc_create_order(['status' => 'pending']);
    $order->add_product($product ?? $GLOBALS['ebook'], $quantity);
    $order->set_billing_email('buyer@example.com');
    $order->calculate_totals();
    $order->set_props($props);
    $order->save();
    return $order;
}

function fresh(WC_Order $order)
{
    wp_cache_flush();
    return wc_get_order($order->get_id());
}

function price(WC_Order $order, $key = null)
{
    return PayLink::price(fresh($order), $key ?? $order->get_order_key());
}

function session_for(WC_Order $order, $cents = 1249, $expires = null)
{
    return PaySession::create($order->get_id(), $cents, $expires ?? time() + 900);
}

/** Orders keep their notes as comments, whichever storage holds the order itself. */
function notes_with(WC_Order $order, $text)
{
    return count(array_filter(wc_get_order_notes(['order_id' => $order->get_id()]), function ($note) use ($text) {
        return stripos($note->content, $text) !== false;
    }));
}

function mails_with($text)
{
    return count(array_filter($GLOBALS['mails'], function ($mail) use ($text) {
        return stripos($mail['subject'] . ' ' . $mail['message'], $text) !== false;
    }));
}

$ebook = product();

same('this run is on the order storage it says', OrderUtil::custom_orders_table_usage_is_enabled(), $args[0] === 'yes');
same('and on the PHP it says', PHP_MAJOR_VERSION . PHP_MINOR_VERSION, substr($args[1], 3));

$pending = order();
$row = $wpdb->get_var($wpdb->prepare("SELECT post_type FROM {$wpdb->posts} WHERE ID = %d", $pending->get_id()));
same('and that is where an order goes', $row, $args[0] === 'yes' ? 'shop_order_placehold' : 'shop_order');

// ── What may be sold ─────────────────────────────────────────────────────────

same('pending order is priced', price($pending), 1249);
same('a failed order is priced', price(order(['status' => 'failed'])), 1249);
same('wrong key', price($pending, 'wc_order_wrong'), null);
same('empty key', price($pending, ''), null);
same('no such order', PayLink::price(false, 'wc_order_wrong'), null);
same('EUR order', price(order(['currency' => 'EUR'])), null);
same('cancelled order', price(order(['status' => 'cancelled'])), null);
same('order on hold for another payment', price(order(['status' => 'on-hold'])), null);
same('draft of a checkout', price(order(['status' => 'checkout-draft'])), null);
$paid = order();
$paid->payment_complete('card-1');
same('paid order', price($paid), null);
$reopened = fresh($paid);
$reopened->set_status('pending');
$reopened->save();
same('an order that was paid before and opened again', price($reopened), null);
same('zero total', price(order(['total' => 0])), null);
same('order of a signed-in customer', price(order(['customer_id' => 1])), null);
same('a float total rounds to its own cents', price(order(['total' => '1.15'])), 115);
$refund = wc_create_refund(['order_id' => $paid->get_id(), 'amount' => 1]);
$renewal = new class ($paid->get_id()) extends WC_Order {
    public function get_type()
    {
        return 'shop_subscription';
    }
    public function get_date_paid($context = 'view')
    {
        return null;
    }
};
$renewal->set_status('pending');
same('nor is what another plugin keeps as one', PayLink::price($renewal, $renewal->get_order_key()), null);
same('a refund is no order', PayLink::price(wc_get_order($refund->get_id()), ''), null);

$last = product('12.49', 1);
$soldOut = order([], $last);
same('the last one in stock', price($soldOut), 1249);
$last->set_stock_quantity(0);
$last->save();
same('sold out since the order was made', price($soldOut), null);
$two = product('12.49', 3);
$twice = order([], $two, 2);
$twice->add_product($two, 2);
$twice->calculate_totals();
$twice->save();
same('two lines of one product count together', price($twice), null);
$gone = product();
$orphan = order([], $gone);
$gone->delete(true);
same('a product deleted since is not the agent\'s problem, as on the payment page', price($orphan), 1249);

update_option('woocommerce_price_num_decimals', '3');
same('a shop that prices in tenths of a cent', price($pending), null);
update_option('woocommerce_price_num_decimals', '2');

// ── A payment lands ──────────────────────────────────────────────────────────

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

$physical = new WC_Product_Simple();
$physical->set_props(['name' => 'Book', 'regular_price' => '12.49', 'manage_stock' => true, 'stock_quantity' => 5, 'status' => 'publish']);
$physical->save();
$shipped = order([], $physical);
$shippedSession = session_for($shipped);
same('an order to ship completes too', PayLink::complete(claims_for($shipped, $shippedSession), $shippedSession), 'completed');
same('and waits for the shop to send it', fresh($shipped)->get_status(), 'processing');
wp_cache_flush();
same('stock goes down once', wc_get_product($physical->get_id())->get_stock_quantity(), 4);

/** An order, its session, what happens in between, and what DNA is then told. */
function after(callable $change, array $over = [], $expires = null)
{
    $order = order();
    $session = session_for($order, 1249, $expires);
    $claims = claims_for($order, $session, $over);
    $change($order);
    $answer = PayLink::complete($claims, $session);
    return ['order' => fresh($order), 'claims' => $claims, 'session' => $session, 'answer' => $answer];
}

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

// ── DNA's deadline ───────────────────────────────────────────────────────────

$tooLate = after('__return_true', ['fulfil_by' => time() - 1]);
same('past the deadline the stamp is still good, and the order is not DNA\'s any more', $tooLate['answer'], 'canceled');
same('it stays unpaid, and the shop is told of the money', [$tooLate['order']->get_status(), notes_with($tooLate['order'], 'send it back')], ['pending', 1]);
same('a stamp that names no deadline is as good as late', after('__return_true', ['fulfil_by' => null])['answer'], 'canceled');
$inTime = after('__return_true');
same('an order paid in time is confirmed after the deadline', PayLink::complete(['fulfil_by' => time() - 1] + $inTime['claims'], $inTime['session']), 'completed');

// ── The shop stops part-way ──────────────────────────────────────────────────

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

$physical = wc_get_product($physical->get_id());
$physical->set_stock_quantity(500);
$physical->save();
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
    $state = [$answer, $after->get_status(), $after->get_transaction_id() === $claims['order'], (bool) $after->get_date_paid(), notes_with($order, PAYER) >= 1, notes_with($order, 'send it back')];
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
same('an order that was not says no such thing', notes_with($shipped, 'stopped part-way'), 0);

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

// ── Paid twice ───────────────────────────────────────────────────────────────

// Read before DNA's payment landed, as a request that waited on a card processor holds it.
$raced = order();
$stale = wc_get_order($raced->get_id());
$sessionR = session_for($raced);
$claimsR = claims_for($raced, $sessionR);
PayLink::complete($claimsR, $sessionR);
$mailsBefore = mails_with('paid twice');
$stale->payment_complete('card-123');
same('a second payment is flagged', notes_with($raced, 'paid twice'), 1);
same('and the shop gets an email', mails_with('paid twice') - $mailsBefore, 1);
fresh($raced)->payment_complete('card-123');
same('the same second payment, reported again, is not', [notes_with($raced, 'paid twice'), mails_with('paid twice') - $mailsBefore], [1, 1]);
same('DNA still hears its own payment landed', PayLink::complete($claimsR, $sessionR), 'completed');
$overlap = order();
$cardRequest = wc_get_order($overlap->get_id());
$overlapSession = session_for($overlap);
$overlapClaims = claims_for($overlap, $overlapSession);
$dnaFirst = function () use (&$dnaFirst, $overlapClaims, $overlapSession) {
    remove_action('woocommerce_pre_payment_complete', $dnaFirst, 99);
    PayLink::complete($overlapClaims, $overlapSession);
};
add_action('woocommerce_pre_payment_complete', $dnaFirst, 99);
$cardRequest->payment_complete('card-77');
same('two payments saved at the same moment are flagged', notes_with($overlap, 'card-77'), 1);

$status = order();
$statusSession = session_for($status);
PayLink::complete(claims_for($status, $statusSession), $statusSession);
$byStatus = fresh($status);
$byStatus->set_transaction_id('card-88');
$byStatus->update_status('on-hold');
same('a gateway that only sets a status and its own id is flagged too', notes_with($status, 'card-88'), 1);

$noId = order();
$noIdSession = session_for($noId);
PayLink::complete(claims_for($noId, $noIdSession), $noIdSession);
fresh($noId)->payment_complete();
same('a payment with no id may be no payment: the shop is asked to check', [notes_with($noId, 'check whether a second payment'), notes_with($noId, 'was paid twice')], [1, 0]);

$byCard = order();
$byCard->payment_complete('card-1');
fresh($byCard)->payment_complete('card-2');
same('two card payments are not ours to flag', notes_with($byCard, 'paid twice'), 0);

// ── The five calls ───────────────────────────────────────────────────────────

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
    same("create refuses $name", [$answer['status'] >= 500, isset($answer['json']['id'], $answer['json']['totals'])], [false, false]);
}
same('a wrong key and a missing order read the same',
    call('POST', '/checkout-sessions', create_body('/checkout/order-pay/' . $sold->get_id() . '/?key=wc_order_wrong'))['json'],
    call('POST', '/checkout-sessions', create_body('/checkout/order-pay/99999999/?key=wc_order_wrong'))['json']);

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
same('an order nobody paid through DNA is not shown', call('GET', '/orders/' . $byCard->get_id(), null, ['X-D3-Status-Auth' => status_token('ord_x')])['status'], 404);

foreach ([$created, $read, $done, $cancel, $own, call('GET', '/checkout-sessions/wcp_1_1_1_1_1'), call('POST', $complete)] as $i => $answer) {
    same("answer $i is never cached", strpos($answer['headers']['Cache-Control'] ?? '', 'no-store') !== false, true);
}

// ── What an agent is told ────────────────────────────────────────────────────

require '/cases/agent.php';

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

// ── How to buy, in llms.txt ──────────────────────────────────────────────────

$section = llms_section();
$howTo = (string) strstr($section, '## Buy with USDC');
same('llms.txt keeps what WooCommerce says, first', strpos($section, '## Agentic capabilities'), 0);
same('and says how to buy, once', substr_count($section, '## Buy with USDC'), 1);
same('in under 40 lines', $howTo !== '' && substr_count(trim($howTo), "\n") < 39, true);
same('the same each time, as WooCommerce looks for it in the file it serves', llms_section(), $section);
$printed = printed_request($howTo) ?? ['method' => null, 'url' => 'none', 'headers' => [], 'body' => ''];
same('its example is for the checkout', [$printed['method'], $printed['url']], ['POST', rest_url('wc/ucp/v1/checkout-sessions')]);
same('with a key of a length WooCommerce takes', preg_match('/^[A-Za-z0-9_-]{22,191}$/D', $printed['headers']['Idempotency-Key'] ?? ''), 1);
$bought = send_printed($printed);
same('sent as printed, it makes a checkout', [$bought['status'], $bought['json']['status'] ?? null], [201, 'ready_for_complete']);
$handed = ucp('POST', '/checkout-sessions/' . ($bought['json']['id'] ?? 'none') . '/complete', new stdClass());
same('and the next step it names gives a link an agent can pay', codes($handed), ['ESCALATION_REQUIRED', 'AGENT_PAYMENT_AVAILABLE']);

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

// ── Connecting to DNA ────────────────────────────────────────────────────────

require '/cases/connect.php';

$keyList['answers'] = false;
forget_keys();
$late = order();
$lateSession = session_for($late);
$lateToken = token(claims_for($late, $lateSession));
same('nothing is sold while a payment could not be confirmed', isset(call('POST', '/checkout-sessions', create_body('/checkout/order-pay/' . $late->get_id() . '/?key=' . $late->get_order_key()))['json']['totals']), false);
same('DNA\'s keys cannot be read: asked again, not refused', call('POST', "/checkout-sessions/$lateSession/complete", complete_body($lateToken))['status'], 503);
$keyList['answers'] = true;
forget_keys(['_asked']);
same('and completed once they can', call('POST', "/checkout-sessions/$lateSession/complete", complete_body($lateToken))['json']['status'], 'completed');

echo sprintf("%d passed, %d failed\n", $passed, $failed);
exit($failed === 0 ? 0 : 1);
