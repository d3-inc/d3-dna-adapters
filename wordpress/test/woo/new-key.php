<?php
// A key DNA just made: not known everywhere in DNA yet, then known, or really wrong. Runs after setup.php, on its shop.
use D3\Dna\AgentPaymentsNotices;
use D3\Dna\AgentPaymentsPage;
use D3\Dna\CheckoutTest;
use D3\Dna\Connect;
use D3\Dna\NewKey;
use D3\Dna\Runtime;
use D3\Dna\Settings;
use D3\Dna\SetupWatch;
use D3\Dna\SiteStatus;

$keyAnswer = new ReflectionProperty(Runtime::class, 'keyAnswer');
$keyAnswer->setAccessible(true);
$opened = function ($answer, array $query = []) use ($keyAnswer, $page) {
    $keyAnswer->setValue(null, $answer);
    $saved = get_option(NewKey::SAVED);
    return $page($query, function () use ($saved) {
        update_option(NewKey::SAVED, $saved, false);
    });
};
$connect = function () use (&$dna, $goodAnswer, $start, $status) {
    $dna['status'] = 200;
    $dna['answer'] = $goodAnswer;
    $done = Connect::finish(['code' => 'code_n', 'state' => $start()['state']]);
    $dna['answer'] = $status;
    $dna['asked'] = [];
    return $done;
};
$timePasses = function () {
    update_option(NewKey::SAVED, ['at' => time() - NewKey::SETTLES_S] + get_option(NewKey::SAVED), false);
    SiteStatus::forget();
};
$button = 'id="d3-dna-test"';
$ready = ['success', 'Agents can pay on shop.example'];
$gettingReady = ['info', 'DNA is getting this shop ready'];
$refused = ['error', "DNA doesn't accept this shop's key"];

// ── Not known yet ────────────────────────────────────────────────────────────

same('a shop that DNA knows connects again', $connect(), true);
$html = $opened('unknown');
same('a key DNA does not know yet: the page says it is getting ready, and offers no test', [$says($html), strpos($html, $button)], [$gettingReady, false]);
same('it does not blame the key', [strpos($html, "DNA doesn't accept"), strpos($html, 'Connect again')], [false, false]);
same('nor says that agents can pay', [strpos($html, 'Agents can pay on'), strpos($html, '>On</td>'), strpos($html, 'Getting ready') !== false], [false, false, true]);
$scripts = implode('', (array) wp_scripts()->get_data(AgentPaymentsPage::ASSETS, 'before'));
same('and its script asks when that is over', strpos($scripts, '"for":"key"') !== false, true);
same('without one, a link does', strpos($html, 'Check again') !== false, true);
$dna['asked'] = [];
same('it waits, and asks DNA\'s API nothing for it', [SetupWatch::key(), $dna['asked']], [['waiting' => true], []]);
same('a test pressed in another tab waits too, and makes no order', [CheckoutTest::start(), $orders()], [['state' => 'getting_ready'], []]);
same('the page it leads to says why, not how an earlier test went', $says($opened('unknown', ['tested' => '1'])), $gettingReady);
$keyAnswer->setValue(null, null);
same('a request DNA did not answer in time tells nothing: it waits', SetupWatch::key(), ['waiting' => true]);
$dna['answer'] = ['ownership' => 'checking'] + $status;
same('while DNA checks whose shop it is, the page says that', $says($opened('unknown')), ['warning', 'Checking that this shop is yours']);
$dna['answer'] = $status;
update_option('woocommerce_currency', 'EUR');
$html = $opened('unknown');
same('what is wrong in the shop comes first, and nothing else is said to be on its way', [$says($html), strpos($html, 'Getting ready')], [['error', "Agents can't pay on this shop now"], false]);
update_option('woocommerce_currency', 'USD');

// ── Known ────────────────────────────────────────────────────────────────────

$keyAnswer->setValue(null, 'accepted');
same('once DNA knows it, the page shows itself anew', SetupWatch::key(), ['waiting' => false, 'next' => $plainPage]);
$html = $opened('accepted');
same('and offers the test', [$says($html), strpos($html, $button) !== false], [$ready, true]);
$html = $opened(null);
same('also after a request DNA did not answer', [$says($html), strpos($html, $button) !== false], [$ready, true]);
$askedForPrice = function ($answer) use ($keyAnswer, $orders) {
    $keyAnswer->setValue(null, $answer);
    $order = wc_get_order($orders()[0]);
    $_SERVER['REQUEST_URI'] = wp_make_link_relative($order->get_checkout_payment_url());
    do_action('wp_loaded');
};
$test = function (array $result, $answer = 'accepted') use (&$dna, $askedForPrice) {
    $dna['answer'] = ['id' => 'test_n'];
    CheckoutTest::start();
    $askedForPrice($answer);
    $dna['answer'] = $result;
    return CheckoutTest::read()['reason'];
};
same('no price so soon after connecting is not called a broken checkout', $test(['state' => 'failed', 'reason' => 'no_402'], 'unknown'), 'not_yet');
$dna['answer'] = $status;
same('it says to test again', $says($opened('accepted', ['tested' => '1'])), ['info', AgentPaymentsNotices::TEST_FAILURES['not_yet'][0]]);
$otherRead = function () use (&$otherRead) {
    remove_action('woocommerce_delete_order', $otherRead);
    CheckoutTest::read();
};
add_action('woocommerce_delete_order', $otherRead);
same('also when another tab reads the result as the order goes', $test(['state' => 'failed', 'reason' => 'no_402'], 'unknown'), 'not_yet');
$dna['answer'] = $status;
$opened('accepted');
same('nor is a price only some of the tries got', $test(['state' => 'failed', 'reason' => 'unsteady', 'tries' => 3, 'passed_tries' => 1, 'slowest_ms' => 800], 'unknown'), 'not_yet');
$dna['answer'] = $status;
$html = $opened('accepted');
same('which says nothing yet of the shop\'s speed', [strpos($html, 'Not tested') !== false, strpos($html, '0.8 seconds')], [true, false]);
same('but a server that failed some of the tries is, though the key is new', $test(['state' => 'failed', 'reason' => 'unsteady', 'tries' => 3, 'passed_tries' => 1]), 'unsteady');
same('and so is a page that never asked DNA', $test(['state' => 'failed', 'reason' => 'no_402'], null), 'no_402');
same('a server that failed them all is told apart from a DNA that cannot be reached', $test(['state' => 'failed', 'reason' => 'unreachable', 'ms' => 90], 'unknown'), 'shop_error');
$dna['answer'] = $status;
$html = $opened('accepted', ['tested' => '1']);
same('it names the server, and no speed', [$says($html), strpos($html, 'ask your host') !== false, strpos($html, 'Not tested') !== false], [['error', "Your shop's server had an error"], true, true]);
same('another failure is told as it is', $test(['state' => 'failed', 'reason' => 'too_slow']), 'too_slow');
$timePasses();
$dna['answer'] = $status;
SiteStatus::read();
same('later, no price is a checkout that gives none', $test(['state' => 'failed', 'reason' => 'no_402']), 'no_402');
$dna['answer'] = $status;

// ── Never confirmed ──────────────────────────────────────────────────────────

$unconfirmed = ['warning', "DNA hasn't confirmed this shop's key yet"];
$connect();
$opened('unknown');
$timePasses();
$html = $opened(null);
same('a key DNA never knew does not become good because time passed and DNA did not answer', [$says($html), strpos($html, 'Agents can pay on')], [$unconfirmed, false]);
same('nor does any row call it good', [strpos($html, 'Not confirmed') !== false, strpos($html, '>On</td>'), strpos($html, '>Working</td>')], [true, false, false]);
same('it can be tested, and looked at again', [strpos($html, $button) !== false, strpos($html, 'Check again') !== false], [true, true]);
same('and is waited for no longer', SetupWatch::key()['waiting'], false);
same('no price then is not blamed on the shop, when DNA still did not know the key', $test(['state' => 'failed', 'reason' => 'no_402'], 'unknown'), 'not_yet');
$dna['answer'] = $status;
same('DNA\'s next answer settles it: refused', $says($opened('unknown')), $refused);
same('or accepted, also this late', $says($opened('accepted')), $ready);
same('and it stays so when DNA does not answer', $says($opened(null)), $ready);
$connect();
$timePasses();
$keyAnswer->setValue(null, null);
SiteStatus::read();
same('a test finds out', $test(['state' => 'passed', 'price_usd' => '1.00']), null);
$dna['answer'] = $status;
same('a test that passed settles it too', $says($opened(null)), $ready);
$connect();
same('a new key starts without the last one\'s test', CheckoutTest::lastResult(), null);
NewKey::forget();
same('a shop that connected before this was kept is not doubted', $says($opened(null)), $ready);

// ── Really wrong ─────────────────────────────────────────────────────────────

$connect();
$opened('unknown');
$timePasses();
same('a key DNA still does not know is waited for no longer', SetupWatch::key(), ['waiting' => false, 'next' => $plainPage]);
$keyAnswer->setValue(null, 'unknown');
same('also when it says so', SetupWatch::key(), ['waiting' => false, 'next' => $plainPage]);
$html = $opened('unknown');
same('and the page says that DNA refuses it, and how to replace it', [$says($html), strpos($html, 'Connect again') !== false, strpos($html, $button)], [$refused, true, false]);
same('a test says so too', [CheckoutTest::start()['reason'], $orders()], ['invalid_key', []]);
$connect();
$html = $opened('refused');
same('one that was revoked is not waited for at all', [$says($html), strpos($html, $button)], [$refused, false]);
$dna['answer'] = ['unfinished' => ['count' => 1, 'orders' => []]] + $status;
same('money that arrived is still named', strpos($opened('refused'), 'Money arrived for an order') !== false, true);
$connect();
$opened('accepted');
$timePasses();
$keyAnswer->setValue(null, 'unknown');
CheckoutTest::start();
$hadResult = CheckoutTest::lastResult() !== null;
Connect::saveKey('typed_in_key_2');
same('a key typed in starts without the last one\'s test too', [$hadResult, CheckoutTest::lastResult()], [true, null]);
$reread();
(function () {
    self::$settings = null;
})->bindTo(null, Runtime::class)();
same('a key typed in later gets the same time', SetupWatch::key(), ['waiting' => true]);
update_option(NewKey::SAVED, ['key' => 'of another key'] + get_option(NewKey::SAVED), false);
same('but not one that took its place since', SetupWatch::key()['waiting'], false);
Connect::disconnect();
same('a shop that disconnects waits for nothing', get_option(NewKey::SAVED), false);
$keyAnswer->setValue(null, null);
$restore();
$dna['answer'] = $goodAnswer;
