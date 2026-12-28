<?php
// Finding the setup, a return that comes twice, and what the page says by itself. Runs after screens.php, on its shop.
use D3\Dna\AdminHtml;
use D3\Dna\AgentPaymentsPage;
use D3\Dna\CheckoutTest;
use D3\Dna\Connect;
use D3\Dna\Settings;
use D3\Dna\SetupReminder;
use D3\Dna\SetupWatch;
use D3\Dna\WooCommerce;

require_once ABSPATH . 'wp-admin/includes/screen.php';
require_once ABSPATH . 'wp-admin/includes/class-wp-screen.php';
require_once WC_ABSPATH . 'includes/admin/wc-admin-functions.php';

$saved = get_option(Settings::OPTION);
$forget = function () use ($reload) {
    Settings::forget();
    $reload();
};
$restore = function () use ($saved, $reread, $reload) {
    update_option(Settings::OPTION, $saved);
    $reread();
    $reload();
};

// ── The browser comes back twice ─────────────────────────────────────────────

$dna['status'] = 200;
$twice = function ($status, $answer, $while = null) use (&$dna, $start, $page, $says) {
    $return = ['code' => 'code_t', 'state' => $start()['state']];
    $dna['status'] = $status;
    $dna['answer'] = $answer;
    $dna['asked'] = [];
    $seen = null;
    $second = function ($early, $args, $url) use (&$seen, $return, $page, $says, $while) {
        if ($seen !== null || strpos($url, '/exchange') === false) return $early;
        $seen = [];
        if ($while !== null) $while();
        $seen = ['said' => [Connect::finish($return), Connect::error()], 'page' => $says($page()), 'watch' => SetupWatch::connection()];
        return $early;
    };
    add_filter('pre_http_request', $second, 4, 3);
    $first = [Connect::finish($return), Connect::error()];
    remove_filter('pre_http_request', $second, 4);
    $asked = count(array_filter($dna['asked'], function ($call) {
        return strpos($call['url'], '/exchange') !== false;
    }));
    return $seen + ['return' => $return, 'first' => $first, 'asked' => $asked, 'after' => [Connect::finish($return), Connect::error()], 'then' => SetupWatch::connection()];
};
$plainPage = AdminHtml::pageUrl();
$forget();
$got = $twice(200, $goodAnswer);
same('the second return, while the first still runs, is no failure', $got['said'], [true, null]);
same('its page says the shop is connecting', $got['page'], ['info', 'Connecting this shop to DNA']);
same('and asks again until it is', [$got['watch'], $got['then']], [['waiting' => true], ['waiting' => false, 'next' => $plainPage]]);
same('the first one connects it, and DNA is asked once', [$got['first'], $got['asked'], Settings::get('DNA_API_KEY')], [[true, null], 1, SITE_KEY]);
same('a third shows the connected page', $got['after'], [true, null]);
$forget();
$got = $twice(400, ['error' => ['code' => 'code_invalid']]);
same('when the first fails, the page that waited says why', [$got['said'], $got['first'], $got['after'], $got['then']], [[true, null], [false, 'code_invalid'], [false, 'code_invalid'], ['waiting' => false, 'next' => AdminHtml::pageUrl(['connect' => 'code_invalid'])]]);
same('and nothing is saved', get_option(Settings::OPTION), false);
$got = $twice(200, $goodAnswer, function () use ($other) {
    wp_set_current_user($other);
});
wp_set_current_user($owner);
same('another administrator with the same address is still refused', [$got['said'], $got['page'][1] ?? null], [[false, 'state_invalid'], null]);
$forget();
$got = $twice(200, $goodAnswer, function () {
    set_transient(Connect::EXCHANGING, ['at' => time() - Connect::EXCHANGING_SECONDS] + get_transient(Connect::EXCHANGING), 60);
});
same('one that PHP never finished is not waited for', [$got['said'], $got['watch']['next']], [[false, 'not_finished'], AdminHtml::pageUrl(['connect' => 'not_finished'])]);
$got = $twice(200, $goodAnswer, function () use ($start) {
    $start();
    set_transient(Connect::EXCHANGING, ['state' => 'of the next one', 'at' => time()] + get_transient(Connect::EXCHANGING), 60);
});
same('one overtaken by the owner\'s next connection stays connected, and leaves that one its mark', [$got['first'], Settings::get('DNA_API_KEY'), get_transient(Connect::EXCHANGING)['state'] ?? null], [[true, null], SITE_KEY, 'of the next one']);
$forget();
$got = $twice(200, $goodAnswer, function () use ($goodAnswer) {
    set_transient(Connect::ENDED, ['error' => null, 'state' => 'of the next one'] + get_transient(Connect::EXCHANGING), 60);
    delete_transient(Connect::EXCHANGING);
    Settings::save(['DNA_API_KEY' => 'dna_the_newer_key']);
});
same('nor does one the next connection overtook and finished before put its older key back', [$got['first'], Settings::get('DNA_API_KEY'), get_transient(Connect::ENDED)['state'] ?? null], [[true, null], 'dna_the_newer_key', 'of the next one']);
$forget();
$got = $twice(200, $goodAnswer, function () {
    set_transient(Connect::EXCHANGING, ['at' => time() + 1] + get_transient(Connect::EXCHANGING), 60);
});
same('two returns in the same moment leave no page waiting', [$got['first'], Connect::isUnderWay()], [[true, null], false]);
$forget();
$got = $twice(200, $goodAnswer, function () {
    Connect::disconnect();
});
same('a disconnect while the first runs wins', [$got['first'][0], Settings::get('DNA_API_KEY')], [false, null]);
$got = $twice(200, $goodAnswer);
Connect::disconnect();
same('after a disconnect an old return connects nothing', [Connect::finish($got['return']), Connect::error(), Connect::lastError()], [false, 'state_invalid', 'not_finished']);
$restore();

// ── The ownership check ──────────────────────────────────────────────────────

$dna['status'] = 200;
$dna['answer'] = ['ownership' => 'checking'] + $status;
$html = $page();
same('while DNA checks, the page says how long, and that it updates by itself', [strpos($html, 'usually takes about a minute') !== false, strpos($html, 'this page updates by itself') !== false], [true, true]);
$scripts = implode('', (array) wp_scripts()->get_data(AgentPaymentsPage::ASSETS, 'before'));
same('with what its script asks', strpos($scripts, '"for":"ownership"') !== false, true);
$reload();
$waits = SetupWatch::ownership();
same('it waits', [$waits['waiting'], strpos($waits['checked'], 'Last checked')], [true, 0]);
$dna['status'] = 0;
$reload();
same('also while DNA cannot be reached', SetupWatch::ownership()['waiting'], true);
$dna['status'] = 200;
foreach (['confirmed', 'taken'] as $end) {
    $dna['answer'] = ['ownership' => $end] + $status;
    $reload();
    same("$end: it shows the page anew", SetupWatch::ownership(), ['waiting' => false, 'next' => $plainPage]);
}
$die = function () {
    return function ($said) {
        throw new RuntimeException((string) $said);
    };
};
add_filter('wp_doing_ajax', '__return_true');
add_filter('wp_die_ajax_handler', $die);
$watch = function ($nonce) {
    $_REQUEST['_ajax_nonce'] = $nonce;
    $_POST['for'] = 'ownership';
    ob_start();
    try {
        do_action('wp_ajax_' . SetupWatch::ACTION);
    } catch (RuntimeException $e) {
        return ob_get_clean() . $e->getMessage();
    }
};
$dna['asked'] = [];
same('it needs this page\'s nonce', [$watch('x'), $dna['asked']], ['-1', []]);
wp_set_current_user($shopper);
same('and is not for a shop manager', [$watch(wp_create_nonce(SetupWatch::ACTION)), $dna['asked']], ['{"waiting":false}', []]);
wp_set_current_user($owner);
same('its owner gets the answer', json_decode($watch(wp_create_nonce(SetupWatch::ACTION)), true)['waiting'] ?? null, false);
same('nor is it for a visitor', has_action('wp_ajax_nopriv_' . SetupWatch::ACTION), false);
unset($_REQUEST['_ajax_nonce'], $_POST['for']);
remove_filter('wp_doing_ajax', '__return_true');
remove_filter('wp_die_ajax_handler', $die);

// ── Money that arrived for an order that is not done ─────────────────────────

$stuck = order();
$notes = count(wc_get_order_notes(['order_id' => $stuck->get_id()]));
$row = ['id' => 'pay_1', 'path' => '/checkout/order-pay/' . $stuck->get_id() . '/', 'amount_usd' => '12.49', 'paid_at' => gmdate('c', time() - 600), 'transaction' => '0x' . str_repeat('ab', 32)];
$unfinished = function (array $orders, $count = null) use (&$dna, $status, $page) {
    $dna['answer'] = ['unfinished' => ['count' => $count ?? count($orders), 'orders' => $orders]] + $status;
    return $page();
};
$html = $unfinished([$row]);
foreach (["Money arrived for an order that didn&#039;t finish", 'Order #' . $stuck->get_order_number(), esc_url($stuck->get_edit_order_url()), '$12.49', 'paid 10 minutes ago', 'Pending payment', '0x' . str_repeat('ab', 32)] as $part) {
    same("an unfinished order shows $part", strpos(str_replace(["didn't", '<wbr>'], ['didn&#039;t', ''], $html), $part) !== false, true);
}
same('and is marked nothing', [fresh($stuck)->get_status(), fresh($stuck)->get_date_paid(), count(wc_get_order_notes(['order_id' => $stuck->get_id()]))], ['pending', null, $notes]);
same('two of many: it says how many more', strpos($unfinished([$row, $row], 7), 'And 5 orders more') !== false, true);
$refund = wc_create_refund(['order_id' => $stuck->get_id(), 'amount' => '1.00']);
foreach ([
    'another path' => '/shop/' . $stuck->get_id() . '/', 'a path that climbs' => '/checkout/order-pay/../order-pay/' . $stuck->get_id(), 'an order that is not there' => '/checkout/order-pay/99999999/',
    'a refund' => '/checkout/order-pay/' . $refund->get_id() . '/', 'code' => '<script>alert(1)</script>', 'a list' => ['x'], 'another site' => 'https://other.example/checkout/order-pay/' . $stuck->get_id() . '/', 'nothing' => null,
] as $name => $path) {
    $html = $unfinished([['path' => $path] + $row]);
    same("a path that is $name names no order", [strpos($html, 'An order this shop can') !== false, strpos($html, 'Order #'), strpos($html, '<script>alert')], [true, false, false]);
}
$html = $unfinished([['amount_usd' => '<b>1', 'paid_at' => '<i>', 'transaction' => '<u>x'] + $row]);
same('where the order\'s address changed, it says which', strpos($unfinished([['path' => '/old-checkout/order-pay/7/'] + $row]), '<code>/old-checkout/order-pay/7/</code>') !== false, true);
same('nor does anything else in it become code', [strpos($html, '<b>1'), strpos($html, '&lt;b&gt;1'), strpos($html, '<i>'), strpos($html, '<u>')], [false, false, false, false]);
same('an amount that is a list is left out', strpos($unfinished([['amount_usd' => ['1']] + $row]), 'Order #' . $stuck->get_order_number() . '</a>, paid 10') !== false, true);
$quiet = 0;
foreach ([null, [], 'x', ['count' => 0, 'orders' => []], ['count' => '3']] as $none) {
    $dna['answer'] = ['unfinished' => $none] + $status;
    if (strpos($page(), 'Money arrived') === false) $quiet++;
}
$dna['answer'] = $status;
same('a DNA that does not say, or has none, gets no warning', [$quiet, strpos($page(), 'Money arrived')], [5, false]);

// ── A test of three tries ────────────────────────────────────────────────────

$tries = ['price_usd' => '1.00', 'ms' => 3100, 'tries' => 3, 'slowest_ms' => 3100];
$run(['state' => 'passed', 'reason' => null, 'passed_tries' => 3] + $tries);
$dna['answer'] = $status;
$html = $page(['tested' => '1']);
same('three tries that worked', [strpos($html, 'an agent 3 times and was asked for $1.00 each time') !== false, strpos($html, '3.1 seconds, the slowest of 3 tries') !== false], [true, true]);
$run(['state' => 'failed', 'reason' => 'unsteady', 'passed_tries' => 2] + $tries);
$dna['answer'] = $status;
$html = $page(['tested' => '1']);
same('and three that did not all', [$says($html), strpos($html, '2 of 3 tries worked') !== false, strpos($html, 'Unsteady') !== false], [['error', 'Your checkout works for agents only some of the time'], true, true]);
$run(['state' => 'passed', 'reason' => null, 'price_usd' => '1.00', 'ms' => 900, 'tries' => '3', 'slowest_ms' => -1]);
$dna['answer'] = $status;
$html = $page(['tested' => '1']);
same('counts that are none are left out', [strpos($html, 'as an agent and was asked for $1.00') !== false, strpos($html, '0.9 seconds in the last test') !== false], [true, true]);
$run(['state' => 'passed', 'reason' => null, 'price_usd' => '1.00', 'ms' => 900]);

// ── Finding it ───────────────────────────────────────────────────────────────

$shown = function ($screen) {
    set_current_screen($screen);
    ob_start();
    SetupReminder::show();
    return strpos(ob_get_clean(), 'Connect to DNA') !== false;
};
$on = function () use ($shown) {
    return array_map($shown, ['plugins', 'woocommerce_page_wc-settings', 'edit-shop_order', 'dashboard', 'edit-post', 'woocommerce_page_d3-dna']);
};
$leave = function ($to) {
    throw new RuntimeException($to);
};
$open = function ($next = 'index.php', $by = null) use ($leave) {
    $GLOBALS['pagenow'] = $next;
    set_transient(WooCommerce::ACTIVATED, $by ?? get_current_user_id(), 300);
    add_filter('wp_redirect', $leave, 1);
    $to = null;
    try {
        SetupReminder::openOnce();
    } catch (RuntimeException $e) {
        $to = $e->getMessage();
    }
    remove_filter('wp_redirect', $leave, 1);
    return [$to, get_transient(WooCommerce::ACTIVATED) !== false];
};
$gateways = function () {
    return array_map('get_class', WC()->payment_gateways()->payment_gateways);
};
$listed = function () {
    $request = new WP_REST_Request('POST', '/wc-admin/settings/payments/providers');
    $data = json_decode(wp_json_encode(rest_do_request($request)->get_data()), true);
    return array_values(array_filter($data['providers'] ?? [], function ($provider) {
        return $provider['id'] === 'd3_dna_agents';
    }));
};

same('a connected shop is not reminded', [$on(), SetupReminder::menuMark(), $open()], [array_fill(0, 6, false), '', [null, false]]);
$forget();
same('one that is not is, on Plugins and WooCommerce pages, but not on the setup itself', $on(), [true, true, true, false, false, false]);
same('the menu entry has a mark, said in words too', strpos(SetupReminder::menuMark(), 'Not connected yet') !== false, true);
same('turning the plugin on opens the setup, once', $open(), [$plainPage, false]);
same('not in the middle of something else', $open('admin-post.php'), [null, true]);
same('nor for someone who did not turn it on', $open('index.php', $other), [null, true]);
delete_transient(WooCommerce::ACTIVATED);
WooCommerce::activated(true);
same('nor for a whole network', get_transient(WooCommerce::ACTIVATED), false);
wp_set_current_user($shopper);
same('a shop manager, who cannot connect it, is told nothing', [$on(), SetupReminder::menuMark(), $open()], [array_fill(0, 6, false), '', [null, false]]);
wp_set_current_user($owner);

$before = $gateways();
same('no payment method of ours is registered', array_filter($before, function ($class) {
    return strpos($class, 'D3\\Dna') === 0;
}), []);
$entry = $listed();
same('but Settings > Payments lists it', [count($entry), $entry[0]['title'] ?? null, $entry[0]['state']['enabled'] ?? null, $entry[0]['state']['needs_setup'] ?? null], [1, 'AI agents (DNA)', false, true]);
same('and it opens the setup page', strpos($entry[0]['management']['_links']['settings']['href'] ?? '', $plainPage), 0);
same('even then nobody can choose it', [isset(WC()->payment_gateways()->get_available_payment_gateways()['d3_dna_agents']), in_array('d3_dna_agents', store('GET', '/cart')['json']['payment_methods'], true)], [false, false]);
WC()->payment_gateways()->payment_gateways = array_filter(WC()->payment_gateways()->payment_gateways, function ($gateway) {
    return $gateway->id !== 'd3_dna_agents';
});
do_action('woocommerce_admin_field_payment_gateways');
do_action('woocommerce_admin_field_payment_gateways');
same('listed twice, it is there once', count($gateways()), count($before) + 1);
WC()->payment_gateways()->payment_gateways = array_filter(WC()->payment_gateways()->payment_gateways, function ($gateway) {
    return $gateway->id !== 'd3_dna_agents';
});
$restore();
do_action('woocommerce_admin_field_payment_gateways');
same('a connected shop has no such entry: WooCommerce would offer to disable it', count($gateways()), count($before));
set_current_screen('front');
$dna['answer'] = $goodAnswer;
