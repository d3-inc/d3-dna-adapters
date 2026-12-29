<?php
// WooCommerce > Agent payments and the checkout test, on the shop connect.php just connected.
use D3\Dna\AgentPaymentsNotices;
use D3\Dna\AgentPaymentsPage;
use D3\Dna\CheckoutTest;
use D3\Dna\Connect;
use D3\Dna\NewKey;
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
    // As in a shop that connected a while ago.
    NewKey::forget();
};
$reread = function () {
    (function () {
        self::$values = null;
    })->bindTo(null, Settings::class)();
};
$page = function (array $query = [], $before = null) use ($reload) {
    $reload();
    if ($before !== null) $before();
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
    'rule' => ['overridden_by' => null, 'id' => 'r1', 'mode' => 'enforce', 'limit_usd' => '50.00', 'url' => 'https://dashboard.d3.com/rules/r1'],
    'payout' => ['address' => '0x1111111111111111111111111111111111111111', 'network' => 'eip155:84532', 'balance_usd' => '0.01'], 'test_money' => true,
];
$dna['status'] = 200;
$dna['answer'] = $status;
$dna['asked'] = [];

// ── The status ───────────────────────────────────────────────────────────────

$html = $page();
same('a shop that works', $says($html), ['success', 'Agents can pay on shop.example']);
foreach (['test money only', 'Paper Lantern &lt;b&gt;', '0x1111111111111111111111111111111111111111', '$0.01 in test USDC', 'Up to $50.00', 'href="https://dashboard.d3.com/rules/r1"', 'id="d3-dna-test"', 'Not tested', 'Disconnect from DNA', 'stay in DNA until you remove them there'] as $part) {
    same("it shows $part", strpos(str_replace('<wbr>', '', $html), $part) !== false, true);
}
same('and lets a phone break the wallet in half', strpos($html, '0x1111111111111111111<wbr>111111111111111111111') !== false, true);
same('and no lines to paste, whose placeholder would replace the key it saved', [strpos($html, 'your key from'), strpos($html, 'wp-config.php lines below')], [false, false]);
same('and never the key', [strpos($html, SITE_KEY), strpos($html, 'Paper Lantern <b>')], [false, false]);
$scripts = wp_scripts();
$settings = implode('', (array) $scripts->get_data(AgentPaymentsPage::ASSETS, 'before'));
$script = $scripts->registered[AgentPaymentsPage::ASSETS];
same('the test button gets its script, at this version', [$script->src, $script->ver, in_array(AgentPaymentsPage::ASSETS, $scripts->queue, true)], [plugins_url('d3-dna/assets/agent-payments.js'), explode(':', Runtime::DNA_ADAPTER)[1], true]);
same('and the address, nonce and actions it calls', array_keys((array) json_decode(preg_replace('~^.*?= |;\s*$~s', '', $settings), true)), ['url', 'nonce', 'start', 'read', 'done']);
$screen = new ReflectionProperty(AgentPaymentsPage::class, 'screen');
$screen->setAccessible(true);
$screen->setValue(null, 'woocommerce_page_d3-dna');
AgentPaymentsPage::addStyle('woocommerce_page_wc-settings');
same('other screens get no style', wp_style_is(AgentPaymentsPage::ASSETS), false);
AgentPaymentsPage::addStyle('woocommerce_page_d3-dna');
same('this one does', [wp_style_is(AgentPaymentsPage::ASSETS), wp_styles()->registered[AgentPaymentsPage::ASSETS]->src], [true, plugins_url('d3-dna/assets/agent-payments.css')]);
$asked = $dna['asked'][0];
same('DNA is asked with the shop\'s key', [$asked['url'], $asked['args']['method'], $asked['args']['headers']['authorization']], ['https://api.d3.com/v1/site-connect/status', 'GET', 'Bearer ' . SITE_KEY]);
SiteStatus::read();
SiteStatus::read();
same('once a minute at most', count($dna['asked']), 1);

$GLOBALS['without_curl'] = true;
same('without curl no agent gets a price, whatever DNA says', $says($page()), ['error', "DNA can't run"]);
$GLOBALS['without_curl'] = false;

foreach ([
    'checking' => [['ownership' => 'checking'], 'warning', 'Checking that this shop is yours'],
    'payments not switched on' => [['ownership' => null, 'rule' => ['mode' => 'dry-run'] + $status['rule']], 'warning', "Agents can't pay yet"],
    'taken' => [['ownership' => 'taken'], 'error', 'Another DNA account already proved that shop.example is theirs'],
    'another rule first' => [['rule' => ['overridden_by' => ['id' => 'r2', 'url' => 'https://dashboard.d3.com/rules/r2']] + $status['rule']], 'error', 'Another rule in DNA answers agents first'],
    'no rule' => [['rule' => null], 'error', 'This shop has no payment rule'],
] as $name => list($change, $tone, $title)) {
    $dna['answer'] = $change + $status;
    $html = $page();
    same("$name: it says so", $says($html), [$tone, $title]);
    same("$name: no test yet", [strpos($html, 'id="d3-dna-test"'), CheckoutTest::start()['reason']], [false, 'not_confirmed']);
}
$dna['answer'] = ['ownership' => 'taken'] + $status;
same('a shop another account proved can be connected with that account', strpos($page(), 'Connect again') !== false, true);
$dna['answer'] = ['ownership' => null, 'rule' => null] + $status;
same('with no rule, it says what the ownership check waits for', strpos($page(), 'once a payment rule is on') !== false, true);
$dna['answer'] = ['rule' => ['overridden_by' => ['id' => 'r2', 'url' => 'https://dashboard.d3.com/rules/r2']] + $status['rule']] + $status;
$html = $page();
same('it claims nothing about agents that rule leaves alone', strpos($html, "Agents that rule answers can't pay until you change it.") !== false, true);
same('it links to the rule in the way, and does not call ours on', [strpos($html, 'href="https://dashboard.d3.com/rules/r2"') !== false, strpos($html, 'Not for all agents</td>') !== false], [true, true]);
$dna['answer'] = $status;
putenv('DNA_API_URL=http://api.example');
same('an address DNA cannot be asked at is not called an outage', $says($page()), ['error', "This shop can't reach DNA"]);
putenv('DNA_API_URL');
$_GET = ['page' => 'd3-dna'];
same('a reload shows the status, not the last result', array_diff(['tested', 'connect', 'disconnected'], wp_removable_query_args()), []);
$_GET = ['page' => 'another'];
same('and other pages keep their addresses', in_array('tested', wp_removable_query_args(), true), false);
$_GET = [];
$page();
$dna['status'] = 401;
$dna['answer'] = ['error' => ['code' => 'invalid_key']];
same('a key DNA refuses for a test', CheckoutTest::start(), ['state' => 'failed', 'reason' => 'invalid_key']);
$dna['asked'] = [];
SiteStatus::read();
same('makes the page ask for the status again', count($dna['asked']), 1);
$dna['status'] = 200;
$dna['answer'] = ['payout' => null] + $status;
same('no wallet details is no error', $says($page())[0], 'success');
$dna['answer'] = ['rule' => ['url' => 'javascript:alert(1)', 'mode' => 'enforce', 'limit_usd' => '1'], 'payout' => ['address' => '<script>x']] + $status;
$html = $page();
same('nothing DNA says becomes code', [strpos($html, 'javascript:alert'), strpos($html, "DNA didn't give its details") !== false], [false, true]);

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
same('the limit is on while agents can pay', strpos($page(), '>On</td>') !== false, true);
$checkout = wc_get_page_id('checkout');
$slug = get_post($checkout)->post_name;
wp_update_post(['ID' => $checkout, 'post_name' => 'pay-here']);
$html = $page();
same('a checkout page that moved', $says($html), ['error', "DNA isn't charging on your payment page"]);
putenv('DNA_HOSTS=shop.example,other.example');
same('hosts set elsewhere that are right do not keep it from connecting again', strpos($page(), 'Connect again') !== false, true);
putenv('DNA_HOSTS');
putenv('DNA_PAY_LINK_PATH=/old/order-pay');
$fix = $page();
same('a path set elsewhere: it names that alone, and the rule', [strpos($fix, 'Connect again'), strpos($fix, 'to <code>DNA_HOSTS'), strpos($fix, 'Set <code>DNA_PAY_LINK_PATH</code>') !== false, strpos($fix, 'payment rule in DNA') !== false], [false, false, true, true]);
putenv('DNA_PAY_LINK_PATH');
same('and the limit is not called on', strpos($html, '>On</td>'), false);
same('nor is it tested', CheckoutTest::start()['reason'], 'not_confirmed');
wp_update_post(['ID' => $checkout, 'post_name' => $slug]);
$home = get_option('home');
update_option('home', 'https://staging.example');
$html = $page();
same('a copy of the shop at another address does not say agents can pay', [$says($html), strpos($html, 'https://staging.example/checkout/order-pay') !== false], [['error', "DNA isn't charging on your payment page"], true]);
update_option('home', $home);

$connected = get_option(Settings::OPTION);
putenv('DNA_API_KEY=set-elsewhere');
putenv('DNA_ENDPOINT=https://dna.example/v1/decision');
$dna['asked'] = [];
$html = $page();
same('a key of another DNA is not sent to d3.com', [$says($html), $dna['asked']], [['info', 'This shop uses its own DNA address'], []]);
Connect::saveKey('typed_in_key_1');
putenv('DNA_API_KEY');
$page();
same('nor is one typed in on the page', $dna['asked'], []);
putenv('DNA_API_KEY=set-elsewhere');
$html = $page();
same('and cannot be disconnected here', [strpos($html, D3\Dna\AgentPaymentsPage::DISCONNECT_ACTION), strpos($html, 'remove <code>DNA_API_KEY</code> there') !== false], [false, true]);
putenv('DNA_ENDPOINT');
Settings::forget();
$html = $page();
update_option('woocommerce_currency', 'EUR');
same('nor is a shop that never let agents pay told they can\'t', $says($page()), ['info', "Agent payments aren't set up"]);
update_option('woocommerce_currency', 'USD');
same('a key in wp-config.php and no pay path: it names the line to add', [$says($html), strpos($html, "define(&#039;DNA_PAY_LINK_PATH&#039;, &#039;/checkout/order-pay&#039;);") !== false], [['info', "Agent payments aren't set up"], true]);
$dna['status'] = 401;
$dna['answer'] = ['error' => ['code' => 'invalid_key']];
putenv('DNA_PAY_LINK_PATH=/checkout/order-pay');
$html = $page();
same('a refused key there is not for this page to replace', [strpos($html, 'Connect the shop'), strpos($html, 'Replace <code>DNA_API_KEY</code>') !== false], [false, true]);
putenv('DNA_PAY_LINK_PATH');
putenv('DNA_API_KEY');
$dna['status'] = 200;
$dna['answer'] = $status;
update_option(Settings::OPTION, $connected);
$reread();

putenv('DNA_ENABLED=false');
$html = $page();
same('DNA turned off: no test and nothing on', [$says($html), strpos($html, 'id="d3-dna-test"'), strpos($html, '>On</td>')], [['error', 'DNA is turned off'], false, false]);
putenv('DNA_ENABLED');

$links = function () use ($reload) {
    $reload();
    return apply_filters('plugin_action_links_d3-dna/d3-dna.php', ['deactivate' => 'Deactivate']);
};
$linked = function ($text) {
    return [sprintf('<a href="%s">%s</a>', esc_url(admin_url('admin.php?page=d3-dna')), $text), 'Deactivate'];
};
same('the Plugins page links to the settings of a shop with a key', array_values($links()), $linked('Settings'));
wp_set_current_user($shopper);
same('a shop manager sees nothing', $page(), '');
same('nor a link to it', $links(), ['deactivate' => 'Deactivate']);
wp_set_current_user($owner);
$kept = get_option(Settings::OPTION);
Settings::forget();
same('and to the setup of one without', array_values($links()), $linked('Connect to DNA'));
update_option(Settings::OPTION, $kept);
$reread();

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
$second = null;
$click = function ($early, $args, $url) use (&$second, $orders) {
    if ($second === null && strpos($url, '/tests') !== false) $second = [CheckoutTest::start(), CheckoutTest::read(), count($orders())];
    return $early;
};
add_filter('pre_http_request', $click, 4, 3);

same('it starts, and does not wait', CheckoutTest::start(), ['state' => 'running']);
remove_filter('pre_http_request', $click, 4);
same('another start before DNA has answered joins it, and leaves its order alone', $second, [['state' => 'running'], ['state' => 'running'], 1]);
$sent = end($dna['asked']);
$id = $orders()[0];
$test = wc_get_order($id);
same('DNA gets the link and the price', [$sent['url'], $sent['body']], ['https://api.d3.com/v1/site-connect/tests', ['pay_url' => $test->get_checkout_payment_url(), 'price_usd' => '1.00']]);
same('a second click joins the test that runs', [CheckoutTest::start(), end($dna['asked'])['url'] === $sent['url'], $orders()], [['state' => 'running'], true, [$id]]);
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
$inStock = wc_get_product($stock->get_id());
same('no email, no webhook, no stock', [$mails, $hooks, (int) $inStock->get_stock_quantity(), (int) wc_get_held_stock_quantity($inStock)], [[], [], 3, 0]);
if (class_exists('Automattic\WooCommerce\Internal\Admin\Schedulers\OrdersScheduler')) Automattic\WooCommerce\Internal\Admin\Schedulers\OrdersScheduler::import($id);
same('not in the sales reports', (int) $wpdb->get_var($wpdb->prepare("SELECT COUNT(*) FROM {$wpdb->prefix}wc_order_stats WHERE order_id = %d", $id)), 0);
same('asking again gives the same result', CheckoutTest::read()['state'], 'passed');

$dna['answer'] = $status;
$html = $page(['tested' => '1']);
same('the page tells the result', [$says($html), strpos($html, 'was asked for $1.00') !== false], [['success', 'Your checkout works for agents'], true]);
same('and how fast the shop was', [strpos($html, '3.9 seconds in the last test') !== false, strpos($html, 'Close to limit') !== false], [true, true]);

$dna['answer'] = $status;
$reload();
SiteStatus::read();
$dna['answer'] = ['id' => 'test_lost'];
CheckoutTest::start();
$ended = "UPDATE {$wpdb->options} SET option_value = JSON_SET(option_value, '$.until', 1) WHERE option_name = %s";
$wpdb->query($wpdb->prepare($ended, CheckoutTest::STATE));
$writes = 0;
$readOnly = function ($sql) use (&$writes) {
    if (strpos($sql, 'UPDATE') !== 0 || strpos($sql, CheckoutTest::STATE) === false) return $sql;
    if (++$writes > 5) throw new RuntimeException('it tries for ever');
    return 'DO 0';
};
add_filter('query', $readOnly);
try {
    $said = CheckoutTest::read()['reason'];
} catch (RuntimeException $e) {
    $said = $e->getMessage();
}
remove_filter('query', $readOnly);
same('a lost test ends where the database saves nothing', $said, 'not_found');
same('a test that is lost does not end with the last one\'s result', CheckoutTest::read()['reason'], 'not_found');
same('and the page says so', CheckoutTest::lastResult()['reason'] ?? null, 'not_found');
$dna['answer'] = ['id' => 'test_a'];
CheckoutTest::start();
$newer = null;
$tab = function ($early, $args, $url) use (&$newer, &$dna) {
    if ($newer !== null || strpos($url, '/tests/test_a') === false) return $early;
    $newer = 'on its way';
    CheckoutTest::read();
    $dna['answer'] = ['id' => 'test_b'];
    $newer = CheckoutTest::start();
    $dna['answer'] = ['state' => 'passed', 'price_usd' => '1.00', 'ms' => 5];
    return $early;
};
add_filter('pre_http_request', $tab, 4, 3);
$dna['answer'] = ['state' => 'passed', 'price_usd' => '1.00', 'ms' => 5];
same('a slow tab with an ended test leaves the newer one running', [CheckoutTest::read(), json_decode((string) $wpdb->get_var($wpdb->prepare("SELECT option_value FROM {$wpdb->options} WHERE option_name = %s", CheckoutTest::STATE)), true)['id'] ?? null, count($orders())], [['state' => 'running'], 'test_b', 1]);
remove_filter('pre_http_request', $tab, 4);
CheckoutTest::forget();
same('a disconnected shop keeps no test and no order of one', [CheckoutTest::lastResult(), $orders()], [null, []]);
$raw = json_encode(['until' => time() + 60, 'mark' => 'another-request', 'id' => 'test_c', 'order' => 0]);
$elsewhereStarts = function ($early, $args, $url) use (&$raw, $wpdb) {
    if ($raw !== null && strpos($url, '/status') !== false) $wpdb->insert($wpdb->options, ['option_name' => CheckoutTest::STATE, 'option_value' => $raw, 'autoload' => 'no']);
    $raw = null;
    return $early;
};
add_filter('pre_http_request', $elsewhereStarts, 4, 3);
$dna['answer'] = $status;
$reload();
$dna['asked'] = [];
same('a test another request began since this one looked is joined', [CheckoutTest::start(), count($dna['asked']), $orders()], [['state' => 'running'], 1, []]);
remove_filter('pre_http_request', $elsewhereStarts, 4);
$wpdb->delete($wpdb->options, ['option_name' => CheckoutTest::STATE]);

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
foreach (CheckoutTest::REASONS as $fromDna) {
    $reason = $fromDna === 'unreachable' ? 'shop_error' : $fromDna;
    same("failed, $fromDna", $run(['state' => 'failed', 'reason' => $fromDna, 'price_usd' => null, 'ms' => null])['reason'], $reason);
    $dna['answer'] = $status;
    same("$reason: it says what to do, and the order is gone", [$says($page(['tested' => '1'])), $orders()], [['error', AgentPaymentsNotices::TEST_FAILURES[$reason][0]], []]);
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
$wpdb->delete($wpdb->options, ['option_name' => CheckoutTest::STATE]);

CheckoutTest::start();
$paid = wc_get_order($orders()[0]);
$paid->payment_complete('tx');
do_action(CheckoutTest::CLEAN_UP, $paid->get_id());
same('but never an order that was paid', count($orders()), 1);
$paid->delete(true);
$real = order();
CheckoutTest::remove($real->get_id());
same('nor any other order', fresh($real) instanceof WC_Order, true);
$die = function () {
    return function ($said) {
        throw new RuntimeException((string) $said);
    };
};
add_filter('wp_doing_ajax', '__return_true');
add_filter('wp_die_ajax_handler', $die);
$ajax = function ($action, $nonce) {
    $_REQUEST['_ajax_nonce'] = $nonce;
    ob_start();
    try {
        do_action('wp_ajax_' . $action);
    } catch (RuntimeException $e) {
        return ob_get_clean() . $e->getMessage();
    }
};
foreach ([CheckoutTest::START_ACTION, CheckoutTest::READ_ACTION] as $action) {
    $dna['asked'] = [];
    same("$action needs this page's nonce", [$ajax($action, 'x'), $dna['asked'], $orders()], ['-1', [], []]);
    wp_set_current_user($shopper);
    same("$action is not for a shop manager", [$ajax($action, wp_create_nonce(CheckoutTest::START_ACTION)), $dna['asked'], $orders()], ['{"state":"failed","reason":"not_allowed"}', [], []]);
    wp_set_current_user($owner);
}
same('nor for a visitor', has_action('wp_ajax_nopriv_' . CheckoutTest::START_ACTION), false);
unset($_REQUEST['_ajax_nonce']);
remove_filter('wp_doing_ajax', '__return_true');
remove_filter('wp_die_ajax_handler', $die);

remove_action('woocommerce_webhook_process_delivery', $heard, 1);
$webhook->delete(true);

// ── The first screen, and a key entered by hand ──────────────────────────────

$kept = get_option(Settings::OPTION);
Settings::forget();
$html = $page();
same('its server details name both ways to turn DNA on', strpos($html, 'DNA is off: connect the shop, or add DNA_API_KEY to wp-config.php') !== false, true);
same('a shop that is not connected', [$says($html), strpos($html, 'Connect to DNA') !== false, strpos($html, ' disabled')], [null, true, false]);
$was = get_option('woocommerce_currency');
update_option('woocommerce_currency', 'EUR');
$html = $page();
same('one that cannot', [$says($html), strpos($html, ' disabled') !== false], [['error', "This shop can't connect yet"], true]);
update_option('woocommerce_currency', $was);
same('a failed connection', $says($page(['connect' => 'code_invalid'])), ['error', "The shop wasn't connected"]);
same('and one with made-up words', strpos($page(['connect' => 'made_up']), 'made_up'), false);

$stop = function () {
    return function ($said) {
        throw new RuntimeException('refused');
    };
};
$leave = function ($to) {
    throw new RuntimeException("sent to $to");
};
add_filter('wp_die_handler', $stop);
add_filter('wp_redirect', $leave, 1);
$_POST['key'] = 'dna_by_hand_0';
$post = function ($action, $nonce) {
    $_REQUEST['_wpnonce'] = $nonce;
    try {
        do_action('admin_post_' . $action);
    } catch (RuntimeException $e) {
        return $e->getMessage();
    }
};
Settings::save(['DNA_HOSTS' => 'kept.example']);
foreach ([Connect::START_ACTION, AgentPaymentsPage::KEY_ACTION, AgentPaymentsPage::DISCONNECT_ACTION] as $action) {
    same("$action needs this page's nonce", [$post($action, 'x'), Settings::get('DNA_API_KEY'), Settings::get('DNA_HOSTS')], ['refused', null, 'kept.example']);
    wp_set_current_user($shopper);
    same("$action is not for a shop manager", [$post($action, wp_create_nonce($action)), Settings::get('DNA_API_KEY'), Settings::get('DNA_HOSTS')], ['refused', null, 'kept.example']);
    wp_set_current_user($owner);
}
same('with both, it works', [strpos($post(AgentPaymentsPage::KEY_ACTION, wp_create_nonce(AgentPaymentsPage::KEY_ACTION)), 'sent to '), Settings::get('DNA_API_KEY')], [0, 'dna_by_hand_0']);
unset($_POST['key'], $_REQUEST['_wpnonce']);
remove_filter('wp_die_handler', $stop);
remove_filter('wp_redirect', $leave, 1);

foreach (['', 'short', "a key\nx", ['x'], null] as $bad) same('not a key: ' . json_encode($bad), Connect::saveKey($bad), 'bad_key');
same('a key by hand', [Connect::saveKey(' dna_by_hand_1 '), Settings::get('DNA_API_KEY'), Settings::get('DNA_HOSTS'), Settings::get('DNA_PAY_LINK_PATH')], [null, 'dna_by_hand_1', 'shop.example', '/checkout/order-pay']);
wp_set_current_user($shopper);
same('not by a shop manager', Connect::saveKey('dna_by_hand_2'), 'not_allowed');
wp_set_current_user($owner);
update_option(Settings::OPTION, $kept);
$reread();
$reload();
$dna['answer'] = $goodAnswer;
