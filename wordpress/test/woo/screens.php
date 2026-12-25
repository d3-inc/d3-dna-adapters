<?php
// WooCommerce > Agent payments and the checkout test, on the shop connect.php just connected.
use D3\Dna\AgentPaymentsPage;
use D3\Dna\CheckoutTest;
use D3\Dna\Connect;
use D3\Dna\PayLink;
use D3\Dna\Runtime;
use D3\Dna\Settings;
use D3\Dna\SiteStatus;

require_once ABSPATH . 'wp-admin/includes/template.php';

$reload = function () {
    $settings = new ReflectionProperty(Runtime::class, 'settings');
    $settings->setAccessible(true);
    $settings->setValue(null, null);
    SiteStatus::forget();
};
$page = function (array $query = []) use ($reload) {
    $reload();
    $_GET = $query;
    ob_start();
    AgentPaymentsPage::render();
    $_GET = [];
    return ob_get_clean();
};
$says = function ($html) {
    return preg_match('~class="notice notice-(\w+)"[^>]*><p><strong>(.*?)</strong>~', $html, $found) === 1 ? [$found[1], $found[2]] : null;
};
$status = [
    'site' => 'https://shop.example', 'organization' => 'Paper Lantern <b>', 'ownership' => 'confirmed', 'checked_at' => gmdate('c', time() - 10),
    'rule' => ['id' => 'r1', 'mode' => 'enforce', 'limit_usd' => '50.00', 'url' => 'https://dashboard.d3.com/rules/r1'],
    'payout' => ['address' => '0x1111111111111111111111111111111111111111', 'network' => 'eip155:84532', 'balance_usd' => '0.01'], 'test_money' => true,
];
$dna['status'] = 200;
$dna['answer'] = $status;
$dna['asked'] = [];

// ── The status ───────────────────────────────────────────────────────────────

$html = $page();
same('a shop that works', $says($html), ['success', 'Agents can pay on shop.example']);
foreach (['test money only', 'Paper Lantern &lt;b&gt;', '0x1111111111111111111111111111111111111111', '$0.01 in test USDC', 'Up to $50.00', 'href="https://dashboard.d3.com/rules/r1"', 'id="d3-dna-test"', 'Not tested', 'Disconnect from DNA', 'stay in DNA until you remove them there'] as $part) {
    same("it shows $part", strpos($html, $part) !== false, true);
}
same('and never the key', [strpos($html, SITE_KEY), strpos($html, 'Paper Lantern <b>')], [false, false]);
$asked = $dna['asked'][0];
same('DNA is asked with the shop\'s key', [$asked['url'], $asked['args']['method'], $asked['args']['headers']['authorization']], ['https://api.d3.com/v1/site-connect/status', 'GET', 'Bearer ' . SITE_KEY]);
SiteStatus::read();
SiteStatus::read();
same('once a minute at most', count($dna['asked']), 1);

foreach ([
    'checking' => [['ownership' => 'checking'], 'warning', 'Checking that this shop is yours'],
    'payments not switched on' => [['ownership' => null, 'rule' => ['mode' => 'dry-run'] + $status['rule']], 'warning', "Agents can't pay yet"],
    'taken' => [['ownership' => 'taken'], 'error', 'Another DNA account already proved that shop.example is theirs'],
    'no rule' => [['rule' => null], 'error', 'This shop has no payment rule'],
] as $name => list($change, $tone, $title)) {
    $dna['answer'] = $change + $status;
    $html = $page();
    same("$name: it says so", $says($html), [$tone, $title]);
    same("$name: no test yet", [strpos($html, 'id="d3-dna-test"'), CheckoutTest::start()['reason']], [false, 'not_confirmed']);
}
$dna['answer'] = ['payout' => null] + $status;
same('no wallet details is no error', $says($page())[0], 'success');
$dna['answer'] = ['rule' => ['url' => 'javascript:alert(1)', 'mode' => 'enforce', 'limit_usd' => '1'], 'payout' => ['address' => '<script>x']] + $status;
$html = $page();
same('nothing DNA says becomes code', [strpos($html, 'javascript:alert'), strpos($html, '<script>x')], [false, false]);

foreach ([
    'DNA is down' => [0, [], 'warning', "DNA couldn't be reached"],
    'a removed key' => [401, ['error' => ['code' => 'invalid_key']], 'error', "DNA doesn't accept this shop's key"],
    'a key made by hand' => [404, ['error' => ['code' => 'not_connected']], 'info', 'This shop uses a key entered by hand'],
    'nonsense' => [200, 'x', 'warning', "DNA couldn't be reached"],
] as $name => list($code, $answer, $tone, $title)) {
    $dna['status'] = $code;
    $dna['answer'] = $answer;
    same("$name: the page still opens", $says($page()), [$tone, $title]);
}
$dna['status'] = 200;
$dna['answer'] = $status;

foreach (['permalink_structure' => '', 'woocommerce_feature_ucp_enabled' => 'no', 'woocommerce_enable_guest_checkout' => 'no', 'woocommerce_currency' => 'EUR'] as $option => $value) {
    $was = get_option($option);
    update_option($option, $value);
    $html = $page();
    same("$option changed later: agents can't pay, and it says so", [$says($html), strpos($html, 'id="d3-dna-test"')], [['error', "Agents can't pay on this shop now"], false]);
    update_option($option, $was);
}
$checkout = wc_get_page_id('checkout');
$slug = get_post($checkout)->post_name;
wp_update_post(['ID' => $checkout, 'post_name' => 'pay-here']);
same('a checkout page that moved', $says($page()), ['error', "DNA isn't charging on your payment page"]);
wp_update_post(['ID' => $checkout, 'post_name' => $slug]);

putenv('DNA_API_KEY=set-elsewhere');
putenv('DNA_ENDPOINT=https://dna.example/v1/decision');
$dna['asked'] = [];
$html = $page();
same('a key of another DNA is not sent to d3.com', [$says($html), $dna['asked']], [['info', 'This shop uses its own DNA address'], []]);
same('and cannot be disconnected here', [strpos($html, D3\Dna\AgentPaymentsPage::DISCONNECT_ACTION), strpos($html, 'remove <code>DNA_API_KEY</code> there') !== false], [false, true]);
putenv('DNA_API_KEY');
putenv('DNA_ENDPOINT');

wp_set_current_user($shopper);
same('a shop manager sees nothing', $page(), '');
wp_set_current_user($owner);

// ── Test my checkout ─────────────────────────────────────────────────────────

$orders = function () {
    return wc_get_orders(['created_via' => CheckoutTest::VIA, 'limit' => -1, 'return' => 'ids']);
};
$hooks = [];
$webhook = new WC_Webhook();
$webhook->set_props(['name' => 'ERP', 'topic' => 'order.created', 'status' => 'active', 'delivery_url' => 'https://erp.example', 'user_id' => $owner]);
$webhook->save();
$webhook->enqueue();
$heard = function ($hook, $arg) use (&$hooks) {
    $hooks[] = $arg;
};
add_action('woocommerce_webhook_process_delivery', $heard, 1, 2);
order();
same('the shop\'s webhook works', count($hooks), 1);
$hooks = [];
$mails = [];
$stock = product('5.00', 3);
$dna['asked'] = [];
$dna['status'] = 200;
$reload();
SiteStatus::read();
$dna['status'] = 202;
$dna['answer'] = ['id' => 'test_1'];

same('it starts, and does not wait', CheckoutTest::start(), ['state' => 'running']);
$sent = end($dna['asked']);
$id = $orders()[0];
$test = wc_get_order($id);
same('DNA gets the link and the price', [$sent['url'], $sent['body']], ['https://api.d3.com/v1/site-connect/tests', ['pay_url' => $test->get_checkout_payment_url(), 'price_usd' => '1.00']]);
same('of an order an agent could pay', PayLink::price($test, $test->get_order_key()), 100);
same('with no customer and no product', [$test->get_customer_id(), $test->get_billing_email(), count($test->get_items())], [0, '', 0]);
same('a clean-up is planned, for a browser that closes', WC()->queue()->get_next(CheckoutTest::CLEAN_UP, [$id], 'd3-dna') !== null, true);

$dna['status'] = 200;
$dna['answer'] = ['state' => 'running', 'reason' => null, 'price_usd' => null, 'ms' => null];
same('still running', [CheckoutTest::read(), $orders()], [['state' => 'running'], [$id]]);
$dna['status'] = 0;
same('one lost answer is no result', [CheckoutTest::read(), $orders()], [['state' => 'running'], [$id]]);
$dna['status'] = 200;
$dna['answer'] = ['state' => 'passed', 'reason' => null, 'price_usd' => '1.00', 'ms' => 3900];
same('passed', CheckoutTest::read()['state'], 'passed');
same('and the order is gone', [$orders(), wc_get_order($id)], [[], false]);
same('no email, no webhook, no stock', [$mails, $hooks, (int) wc_get_product($stock->get_id())->get_stock_quantity(), (int) wc_get_held_stock_quantity(wc_get_product($stock->get_id()))], [[], [], 3, 0]);
if (class_exists('Automattic\WooCommerce\Internal\Admin\Schedulers\OrdersScheduler')) Automattic\WooCommerce\Internal\Admin\Schedulers\OrdersScheduler::import($id);
same('not in the sales reports', (int) $wpdb->get_var($wpdb->prepare("SELECT COUNT(*) FROM {$wpdb->prefix}wc_order_stats WHERE order_id = %d", $id)), 0);
same('asking again gives the same result', CheckoutTest::read()['state'], 'passed');

$dna['answer'] = $status;
$html = $page(['tested' => '1']);
same('the page tells the result', [$says($html), strpos($html, 'was asked for $1.00') !== false], [['success', 'Your checkout works for agents'], true]);
same('and how fast the shop was', [strpos($html, '3.9 seconds in the last test') !== false, strpos($html, 'Close to limit') !== false], [true, true]);

$run = function (array $result) use (&$dna, $status, $reload) {
    $dna['status'] = 200;
    $dna['answer'] = $status;
    $reload();
    SiteStatus::read();
    $dna['answer'] = ['id' => 'test_2'];
    CheckoutTest::start();
    $dna['answer'] = $result;
    return CheckoutTest::read();
};
foreach (CheckoutTest::REASONS as $reason) {
    same("failed, $reason", $run(['state' => 'failed', 'reason' => $reason, 'price_usd' => null, 'ms' => null])['reason'], $reason);
    $dna['answer'] = $status;
    same("$reason: it says what to do, and the order is gone", [$says($page(['tested' => '1'])), $orders()], [['error', AgentPaymentsPage::TEST_FAILURES[$reason][0]], []]);
}
same('a reason we do not know', $run(['state' => 'failed', 'reason' => '<b>'])['reason'], 'bad_answer');

$dna['answer'] = $status;
$reload();
SiteStatus::read();
$dna['status'] = 429;
$dna['answer'] = ['error' => ['code' => 'rate_limited']];
same('refused by DNA: the order is gone', [CheckoutTest::start()['reason'], $orders()], ['rate_limited', []]);

$dna['status'] = 200;
$dna['answer'] = ['rule' => ['limit_usd' => '0.019'] + $status['rule']] + $status;
$reload();
SiteStatus::read();
$dna['answer'] = ['id' => 'test_3'];
CheckoutTest::start();
same('never above the limit', end($dna['asked'])['body']['price_usd'], '0.01');
$left = $orders()[0];
do_action(CheckoutTest::CLEAN_UP, $left);
same('the clean-up removes what a closed browser left', $orders(), []);

CheckoutTest::start();
$paid = wc_get_order($orders()[0]);
$paid->payment_complete('tx');
do_action(CheckoutTest::CLEAN_UP, $paid->get_id());
same('but never an order that was paid', count($orders()), 1);
$paid->delete(true);
$real = order();
CheckoutTest::remove($real->get_id());
same('nor any other order', fresh($real) instanceof WC_Order, true);
same('starting is for administrators', has_action('wp_ajax_nopriv_' . CheckoutTest::START_ACTION), false);

remove_action('woocommerce_webhook_process_delivery', $heard, 1);
$webhook->delete(true);

// ── The first screen, and a key entered by hand ──────────────────────────────

$kept = get_option(Settings::OPTION);
Settings::forget();
$html = $page();
same('a shop that is not connected', [$says($html), strpos($html, 'Connect to DNA') !== false, strpos($html, ' disabled')], [null, true, false]);
$was = get_option('woocommerce_currency');
update_option('woocommerce_currency', 'EUR');
$html = $page();
same('one that cannot', [$says($html), strpos($html, ' disabled') !== false], [['error', "This shop can't connect yet"], true]);
update_option('woocommerce_currency', $was);
same('a failed connection', $says($page(['connect' => 'code_invalid'])), ['error', "The shop wasn't connected"]);
same('and one with made-up words', strpos($page(['connect' => 'made_up']), 'made_up'), false);

foreach (['', 'short', "a key\nx", ['x'], null] as $bad) same('not a key: ' . json_encode($bad), Connect::saveKey($bad), 'bad_key');
same('a key by hand', [Connect::saveKey(' dna_by_hand_1 '), Settings::get('DNA_API_KEY'), Settings::get('DNA_HOSTS'), Settings::get('DNA_PAY_LINK_PATH')], [null, 'dna_by_hand_1', 'shop.example', '/checkout/order-pay']);
wp_set_current_user($shopper);
same('not by a shop manager', Connect::saveKey('dna_by_hand_2'), 'not_allowed');
wp_set_current_user($owner);
update_option(Settings::OPTION, $kept);
(function () { self::$values = null; })->bindTo(null, Settings::class)();
$reload();
$dna['answer'] = $goodAnswer;
