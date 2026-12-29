<?php
// Connecting the shop, against a stand-in for DNA. Runs inside cases.php.
use D3\Dna\Connect;
use D3\Dna\Settings;
use D3\Dna\ShopSetup;
use D3\Dna\SiteApi;

const SITE_KEY = 'dna_site_key_that_nobody_may_see';

$owner = get_users(['role' => 'administrator', 'number' => 1])[0]->ID;
$dna = ['status' => 200, 'answer' => [], 'asked' => []];
$goodAnswer = [
    'api_key' => SITE_KEY, 'hosts' => ['shop.example', 'www.shop.example'], 'pay_path' => '/checkout/order-pay', 'endpoint' => 'https://dna.example/v1/decision',
    'rule' => ['id' => 'r1', 'state' => 'created', 'mode' => 'enforce', 'limit_usd' => '50.00'], 'test_money' => false,
];
$standIn = function ($early, $args, $url) use (&$dna) {
    if (strpos($url, '/v1/site-connect/') === false) return $early;

    $dna['asked'][] = ['url' => $url, 'args' => $args, 'body' => json_decode((string) ($args['body'] ?? ''), true)];
    if ($dna['status'] === 0) return new WP_Error('http_request_failed', 'timed out');
    return ['headers' => [], 'body' => is_string($dna['answer']) ? $dna['answer'] : json_encode($dna['answer']), 'response' => ['code' => $dna['status'], 'message' => ''], 'cookies' => [], 'filename' => null];
};
add_filter('pre_http_request', $standIn, 5, 3);

$start = function () {
    parse_str((string) wp_parse_url(Connect::start(), PHP_URL_QUERY), $query);
    return $query;
};
$dna['answer'] = $goodAnswer;

wp_set_current_user($owner);
same('with a key set in wp-config.php or the server, ours would never be used', [Connect::problems(), Connect::start(), Settings::overridden()], [['key_elsewhere'], '', ['DNA_API_KEY', 'DNA_PAY_LINK_PATH', 'DNA_ENDPOINT']]);
$elsewhere = [];
foreach (Settings::NAMES as $name) {
    $elsewhere[$name] = [getenv($name), $_SERVER[$name] ?? null];
    putenv($name);
    unset($_SERVER[$name]);
}
putenv('DNA_API_KEY=');
same('an empty one is none', [Connect::problems(), Settings::overridden()], [[], []]);

wp_set_current_user(0);
same('a visitor cannot start', Connect::start(), '');
wp_set_current_user($owner);
same('a shop agents can buy from has nothing in the way', Connect::problems(), []);

$address = Connect::start();
$query = $start();
same('it opens the dashboard', strpos($address, 'https://dashboard.d3.com/connect/wordpress?'), 0);
same('with what the contract names', array_keys($query), ['site', 'challenge', 'state', 'pay_path', 'limit']);
same('for this shop and its payment links', [$query['site'], $query['pay_path']], ['https://shop.example', '/checkout/order-pay']);
same('and fresh secrets each time', $start()['state'] !== $start()['state'], true);

$dear = product('1234.50');
$hidden = product('9999.00');
wp_update_post(['ID' => $hidden->get_id(), 'post_status' => 'draft']);
same('it suggests the highest published price', $start()['limit'], '1234.50');
$dear->delete(true);
$hidden->delete(true);

$query = $start();
$back = ['code' => 'code_1', 'state' => $query['state']];
foreach (['another state' => ['state' => str_repeat('a', 43)] + $back, 'no state' => ['code' => 'code_1'], 'a list' => ['state' => [$query['state']]] + $back, 'no code' => ['state' => $query['state']], 'a code that is a list' => ['code' => ['x']] + $back] as $name => $bad) {
    same("$name is refused", [Connect::finish($bad), Connect::error()], [false, 'state_invalid']);
}
$shopper = wp_insert_user(['user_login' => 'shopper' . wp_rand(), 'user_pass' => wp_generate_password(), 'role' => 'shop_manager']);
wp_set_current_user($shopper);
same('someone who does not manage the site is refused', [Connect::finish($back), Connect::error()], [false, 'not_allowed']);
$other = wp_insert_user(['user_login' => 'other' . wp_rand(), 'user_pass' => wp_generate_password(), 'role' => 'administrator']);
wp_set_current_user($other);
same('so is another administrator, who did not start it', Connect::finish($back), false);
same('and DNA was asked nothing', $dna['asked'], []);
same('and nothing is saved', get_option(Settings::OPTION), false);

wp_set_current_user($owner);
same('whoever started it finishes it', [Connect::finish($back), Connect::error()], [true, null]);
$asked = $dna['asked'][0];
same('DNA is asked once, at its API', [count($dna['asked']), $asked['url']], [1, 'https://api.d3.com/v1/site-connect/exchange']);
same('for the code and the site', [array_keys($asked['body']), $asked['body']['code'], $asked['body']['site']], [['code', 'verifier', 'site'], 'code_1', 'https://shop.example']);
$hash = rtrim(strtr(base64_encode(hash('sha256', $asked['body']['verifier'], true)), '+/', '-_'), '=');
same('with the secret the dashboard got a hash of', [$hash, strlen($asked['body']['verifier'])], [$query['challenge'], 43]);
same('a redirect is not followed with it, and TLS is checked', [$asked['args']['redirection'], $asked['args']['sslverify'] ?? true], [0, true]);
same('the settings are kept', array_map([Settings::class, 'get'], Settings::NAMES), [SITE_KEY, 'shop.example,www.shop.example', '/checkout/order-pay', 'https://dna.example/v1/decision']);
same('the key is not readable in the database', strpos((string) get_option(Settings::OPTION), SITE_KEY), false);
same('coming back twice shows the connected shop, and asks nothing again', [Connect::finish($back), Connect::error(), count($dna['asked'])], [true, null, 1]);
same('and nothing stands over them', Settings::overridden(), []);

require __DIR__ . '/screens.php';
require __DIR__ . '/setup.php';
require __DIR__ . '/new-key.php';

// Before the exit that follows a redirect ends this run, and before wp-cli prints a trace of it.
$leaving = function ($address) {
    throw new RuntimeException($address);
};
add_filter('wp_redirect', $leaving, 1);
$returned = function (array $query) {
    $_GET = $query;
    try {
        do_action('admin_post_' . Connect::RETURN_ACTION);
    } catch (RuntimeException $e) {
        return $e->getMessage();
    }
};
same('the return address refuses a stranger\'s code', $returned(['code' => 'theirs', 'state' => 'theirs']), admin_url('admin.php?page=d3-dna&connect=state_invalid'));
same('and leaves with no code or key in the address', $returned(['code' => 'code_1', 'state' => $start()['state']]), admin_url('admin.php?page=d3-dna'));
same('for a signed-in owner only', has_action('admin_post_nopriv_' . Connect::RETURN_ACTION), false);
remove_filter('wp_redirect', $leaving, 1);
$_GET = [];

$again = function ($status, $answer) use (&$dna, $start) {
    $dna['status'] = $status;
    $dna['answer'] = $answer;
    return [Connect::finish(['code' => 'code_2', 'state' => $start()['state']]), Connect::error()];
};
$before = get_option(Settings::OPTION);
foreach (['code_invalid', 'site_mismatch', 'not_allowed', 'rate_limited'] as $code) {
    same("DNA says $code", $again(400, ['error' => ['code' => $code, 'message' => 'x']]), [false, $code]);
}
same('DNA cannot be reached', $again(0, []), [false, 'unreachable']);
same('DNA is down', $again(500, '<html>'), [false, 'unreachable']);
same('an error of another shape', $again(400, '<html>'), [false, 'bad_answer']);
same('a code we do not know is not passed on', $again(400, ['error' => ['code' => '<script>']]), [false, 'bad_answer']);
foreach ([
    'no key' => ['api_key' => ''], 'a key with a line break' => ['api_key' => "a\r\nx: y"], 'another shop\'s hosts' => ['hosts' => ['other.example']],
    'hosts that are no list' => ['hosts' => 'shop.example'], 'a host that is two' => ['hosts' => ['shop.example', 'a.example,b.example']],
    'another path' => ['pay_path' => '/shop'], 'a plain http endpoint' => ['endpoint' => 'http://dna.example/v1/decision'], 'one on this machine' => ['endpoint' => 'http://dna.localhost/v1/decision'], 'no endpoint' => ['endpoint' => null],
] as $name => $change) {
    same("an answer with $name is not saved", $again(200, $change + $goodAnswer), [false, 'bad_answer']);
}
same('and what was saved before stays', get_option(Settings::OPTION), $before);

$loader = D3\Dna\Admin::loaderPath();
wp_mkdir_p(dirname($loader));
$installed = is_file($loader) ? file_get_contents($loader) : null;
file_put_contents($loader, "<?php\n" . D3\Dna\Admin::LOADER_MARK . "\ninclude_once 'as 1.3.1 wrote it';\n");
$again(200, $goodAnswer);
same('an earlier version\'s loader is brought up to date, as it would skip a saved key', file_get_contents($loader), D3\Dna\Admin::loaderSource());
same('also in a shop that updates and never connects', has_action('admin_init', [D3\Dna\Admin::class, 'updateLoader']) !== false, true);
file_put_contents($loader, '<?php // mine');
$again(200, $goodAnswer);
same('a file someone else wrote there is not', file_get_contents($loader), '<?php // mine');
unlink($loader);
$again(200, $goodAnswer);
same('and none is made where there was none', file_exists($loader), false);
if ($installed !== null) file_put_contents($loader, $installed);

putenv('DNA_API_KEY=' . SITE_KEY);
same('a key in the environment wins, even one like the saved key', [Settings::overridden(), Connect::start()], [['DNA_API_KEY'], '']);
putenv('DNA_API_KEY');

$pending = $start();
$cut = function ($early, $args, $url) {
    if (strpos($url, '/exchange') !== false) Connect::disconnect();
    return $early;
};
$right = function ($name) use (&$right) {
    if ($name !== Connect::PENDING) return;
    remove_action('deleted_transient', $right);
    Connect::disconnect();
};
add_action('deleted_transient', $right);
$dna['answer'] = $goodAnswer;
same('nor is one right after the exchange began', [Connect::finish(['code' => 'c', 'state' => $pending['state']]), get_option(Settings::OPTION)], [false, false]);
$pending = $start();
add_filter('pre_http_request', $cut, 4, 3);
same('disconnecting while DNA answers is not undone', [Connect::finish(['code' => 'c', 'state' => $pending['state']]), get_option(Settings::OPTION)], [false, false]);
remove_filter('pre_http_request', $cut, 4);
$again(200, $goodAnswer);

same('connecting again replaces the key', [$again(200, ['api_key' => 'dna_second_key'] + $goodAnswer), Settings::get('DNA_API_KEY')], [[true, null], 'dna_second_key']);
$pending = $start();
wp_set_current_user($other);
same('disconnecting forgets it all', [Connect::disconnect(), get_option(Settings::OPTION)], [true, false]);
wp_set_current_user($owner);
$reload();
same('nothing is sold from here on', D3\Dna\Stamp::issuer(), null);
$sold = order();
$soldSession = session_for($sold);
$foreign = ['iss' => 'https://other.example'];
same('nor does another DNA get a say', call('POST', "/checkout-sessions/$soldSession/complete", complete_body(token(claims_for($sold, $soldSession, $foreign))))['status'], 503);
same('but a payment DNA took just before still completes', call('POST', "/checkout-sessions/$soldSession/complete", complete_body(token(claims_for($sold, $soldSession))))['json']['status'] ?? null, 'completed');
$second = order();
$secondSession = session_for($second);
$from = function (array $more) use (&$second, &$secondSession) {
    return call('POST', "/checkout-sessions/$secondSession/complete", complete_body(token(claims_for($second, $secondSession, $more))));
};
$newDna = function ($early, $args, $url) {
    return strpos($url, 'https://new-dna.example/') === 0 ? new WP_Error('http_request_failed', 'timed out') : $early;
};
add_filter('pre_http_request', $newDna, 1, 3);
putenv('DNA_API_KEY=x');
putenv('DNA_ENDPOINT=https://new-dna.example/v1/decision');
$reload();
same('also once the shop is with another DNA', $from([])['json']['status'] ?? null, 'completed');
$third = order();
$thirdSession = session_for($third);
Connect::disconnect();
same('and once it left that one too', call('POST', "/checkout-sessions/$thirdSession/complete", complete_body(token(claims_for($third, $thirdSession))))['json']['status'] ?? null, 'completed');
putenv('DNA_API_KEY');
putenv('DNA_ENDPOINT');
remove_filter('pre_http_request', $newDna, 1);
putenv('DNA_API_KEY=x');
putenv('DNA_ENDPOINT=' . ISSUER . '/v1/decision');
$reload();
D3\Dna\Stamp::keepLast(['old.example']);
$toOld = token(claims_for($third, $thirdSession, ['aud' => 'old.example', 'host' => 'old.example']));
same('a name it had before still counts after it connects to the same DNA again', D3\Dna\Stamp::read($toOld, D3\Dna\Stamp::PAID, [HOST]) !== null, true);
putenv('DNA_API_KEY');
putenv('DNA_ENDPOINT');
$reload();
update_option(D3\Dna\Stamp::LAST, array_map(function ($last) {
    return ['until' => time() - 1] + $last;
}, get_option(D3\Dna\Stamp::LAST)));
$tooOld = order();
$oldSession = session_for($tooOld);
same('for a while only', call('POST', "/checkout-sessions/$oldSession/complete", complete_body(token(claims_for($tooOld, $oldSession))))['status'], 503);
same('a connection another administrator has under way ends too', Connect::finish(['code' => 'c', 'state' => $pending['state']]), false);
putenv('DNA_API_KEY=elsewhere');
same('it says when a key set elsewhere is still used', Connect::disconnect(), false);
putenv('DNA_API_KEY');
wp_set_current_user($shopper);
Settings::save(['DNA_API_KEY' => 'kept']);
Connect::disconnect();
same('only who manages the site disconnects', Settings::get('DNA_API_KEY'), 'kept');
Settings::forget();
wp_set_current_user($owner);

$checkout = wc_get_page_id('checkout');
$slug = get_post($checkout)->post_name;
wp_update_post(['ID' => $checkout, 'post_name' => 'pay-here']);
update_option('woocommerce_checkout_pay_endpoint', 'settle');
WC()->query->init_query_vars();
$plain = order();
putenv('DNA_API_KEY=x');
putenv('DNA_ENDPOINT=http://dna.example/v1/decision');
putenv('DNA_PAY_LINK_PATH=/checkout/order-pay');
$reload();
$fetched = [];
$listen = function ($early, $args, $url) use (&$fetched) {
    $fetched[] = $url;
    return $early;
};
add_filter('pre_http_request', $listen, 1, 3);
same('no price where DNA\'s notes could not be checked', call('POST', '/checkout-sessions', create_body('/checkout/order-pay/' . $plain->get_id() . '/?key=' . $plain->get_order_key()))['json']['messages'][0]['code'] ?? null, 'not_payable');
same('and no keys are asked for at an address without a host', $fetched, []);
remove_filter('pre_http_request', $listen, 1);
foreach (['DNA_API_KEY', 'DNA_ENDPOINT', 'DNA_PAY_LINK_PATH'] as $name) putenv($name);
$reload();
same('a renamed checkout page and link', $start()['pay_path'], '/pay-here/settle');
$link = wp_parse_url(order()->get_checkout_payment_url(), PHP_URL_PATH);
same('where the shop puts its links', strpos($link, '/pay-here/settle/'), 0);
wp_update_post(['ID' => $checkout, 'post_name' => $slug]);
update_option('woocommerce_checkout_pay_endpoint', 'order-pay');
WC()->query->init_query_vars();

$without = function ($option, $value) {
    $was = get_option($option);
    update_option($option, $value);
    $said = [Connect::problems(), Connect::start()];
    update_option($option, $was);
    return $said;
};
same('plain permalinks: it says why, and does not start', $without('permalink_structure', ''), [['plain_permalinks'], '']);
same('AI shopping off', $without('woocommerce_feature_ucp_enabled', 'no'), [['agent_checkout_off'], '']);
same('no guest checkout', $without('woocommerce_enable_guest_checkout', 'no'), [['guest_checkout_off'], '']);
$home = get_option('home');
$siteurl = get_option('siteurl');
update_option('home', 'https://café.example');
update_option('siteurl', 'https://café.example');
wp_parse_str((string) wp_parse_url(Connect::start(), PHP_URL_QUERY), $sent);
same('an address with other letters goes as browsers send it', [Connect::problems(), $sent['site'] ?? null, D3\Dna\ShopSetup::stampHosts()[0]], [[], 'https://xn--caf-dma.example', 'xn--caf-dma.example']);
Connect::saveKey('dna_by_hand_1');
same('and so is a key by hand kept for it', Settings::get('DNA_HOSTS'), 'xn--caf-dma.example');
Settings::forget();
update_option('home', $home);
update_option('siteurl', $siteurl);
same('euros', $without('woocommerce_currency', 'EUR'), [['currency'], '']);
same('WordPress in a folder of its own', $without('siteurl', 'https://shop.example/wp'), [['admin_elsewhere'], '']);

putenv('DNA_CONNECT_URL=https://dashboard.test.example/');
putenv('DNA_API_URL=https://api.test.example');
same('another dashboard', strpos(Connect::start(), 'https://dashboard.test.example/connect/wordpress?'), 0);
$dna['asked'] = [];
$again(200, $goodAnswer);
same('and its API', $dna['asked'][0]['url'], 'https://api.test.example/v1/site-connect/exchange');
$reload();
same('which may see the key it gave', SiteApi::key(), SITE_KEY);
putenv('DNA_API_URL');
same('and no other DNA may, once that address is gone', SiteApi::key(), null);
putenv('DNA_API_URL=https://api.test.example');
foreach (['http://api.test.example', 'http://localhost.test.example', 'http://evillocalhost', 'https://api.d3.com@test.example', 'api.test.example'] as $bad) {
    putenv("DNA_API_URL=$bad");
    same("never to $bad", [Connect::problems(), Connect::start()], [['dna_address'], '']);
}
foreach (['http://api.localhost:8787', 'http://127.0.0.1:8787'] as $here) {
    putenv("DNA_API_URL=$here");
    same("but to this machine, $here", Connect::problems(), []);
}
same('a DNA here may name an endpoint here in the clear', $again(200, ['endpoint' => 'http://dna.localhost:8787/v1/decision'] + $goodAnswer), [true, null]);
same('but no other', $again(200, ['endpoint' => 'http://dna.example/v1/decision'] + $goodAnswer), [false, 'bad_answer']);
putenv('DNA_CONNECT_URL');
putenv('DNA_API_URL');
Settings::forget();
foreach ($elsewhere as $name => $was) {
    if ($was[0] !== false) putenv("$name=$was[0]");
    if ($was[1] !== null) $_SERVER[$name] = $was[1];
}
$reload();
wp_set_current_user(0);
remove_filter('pre_http_request', $standIn, 5);
