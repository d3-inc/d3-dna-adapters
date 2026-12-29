<?php
// The host kills PHP while DNA's note completes an order, and nobody calls again.
use Automattic\WooCommerce\StoreApi\Utilities\OrderController;
use D3\Dna\CutShort;
use D3\Dna\PayLink;

/** Starts another PHP process at this shop, which sends its emails to $mailFile. */
function elsewhere($mailFile, ...$args)
{
    $command = array_merge([PHP_BINARY, '-d', 'memory_limit=512M', ABSPATH . 'wp-cli.phar', '--path=' . ABSPATH, 'eval-file', '/cases/elsewhere.php'], array_map('strval', $args), [$mailFile]);
    return proc_open(implode(' ', array_map('escapeshellarg', $command)), [1 => ['file', '/dev/null', 'w'], 2 => ['file', '/dev/null', 'w']], $pipes);
}

/** Waits for a process of elsewhere(). The signal that ended it, or 0. */
function ended($process)
{
    do {
        usleep(50000);
        $now = proc_get_status($process);
    } while ($now['running']);
    // Where a shell ran it, that shell tells the signal in its own exit code.
    return $now['signaled'] ? $now['termsig'] : max(0, $now['exitcode'] - 128);
}

/** An order whose request was killed at the nth time that hook ran. */
function killed_at($hook, $nth, $product)
{
    $order = order([], $product);
    $session = session_for($order);
    $claims = claims_for($order, $session);
    $mailFile = tempnam('/tmp', 'mails');
    $signal = ended(elsewhere($mailFile, 'pay', base64_encode(json_encode($claims)), $session, $hook, $nth));
    // A killed process leaves its lock, which lasts a minute.
    delete_option(OrderController::ORDER_LOCK_OPTION_PREFIX . $order->get_id());
    return ['order' => $order, 'session' => $session, 'claims' => $claims, 'mails' => $mailFile, 'signal' => $signal];
}

function mailed(array $killed)
{
    $subjects = array_filter(explode("\n", file_get_contents($killed['mails'])));
    sort($subjects);
    return array_values($subjects);
}

function finish_later(array $killed)
{
    // This run asks as DNA too, and would hold the lock until it ends.
    delete_option(OrderController::ORDER_LOCK_OPTION_PREFIX . $killed['order']->get_id());
    ended(elsewhere($killed['mails'], 'finish', $killed['order']->get_id()));
    return mailed($killed);
}

function due(WC_Order $order)
{
    return as_get_scheduled_actions(['hook' => CutShort::FINISH, 'args' => [$order->get_id(), 1], 'status' => 'pending'], 'ids');
}

/** The subjects WooCommerce uses, by what it tells. */
function subjects(WC_Order $order, $status)
{
    $mailer = WC()->mailer()->get_emails();
    $subjects = [];
    foreach (['WC_Email_New_Order', $status === 'completed' ? 'WC_Email_Customer_Completed_Order' : 'WC_Email_Customer_Processing_Order'] as $class) {
        $mailer[$class]->object = $order;
        $mailer[$class]->placeholders['{order_number}'] = $order->get_order_number();
        $mailer[$class]->placeholders['{order_date}'] = wc_format_datetime($order->get_date_created());
        $subjects[] = $mailer[$class]->get_subject();
    }
    sort($subjects);
    return $subjects;
}

$book = product_to_ship(50);
foreach (['a download' => [$ebook, 'completed'], 'goods that ship' => [$book, 'processing']] as $name => list($product, $status)) {
    $killed = killed_at("woocommerce_order_status_$status", 1, $product);
    $order = fresh($killed['order']);
    same("$name: killed after the order was saved as paid, before any email", [$killed['signal'], $order->get_status(), (bool) $order->get_date_paid(), mailed($killed)], [9, $status, true, []]);
    same("$name: WooCommerce's queue comes back to it", count(due($order)), 1);
    same("$name: it sends both emails", finish_later($killed), subjects($order, $status));
    $order = fresh($order);
    same("$name: writes the payment note", [notes_with($order, PAYER), $order->get_meta(PayLink::NOTED_META)], [1, $killed['claims']['order']]);
    $store = $order->get_data_store();
    $done = [$store->get_stock_reduced($order->get_id()), $store->get_download_permissions_granted($order), $store->get_recorded_sales($order)];
    same("$name: and does the rest", $done, [true, true, true]);
    same("$name: once", [finish_later($killed), notes_with($order, PAYER)], [subjects($order, $status), 1]);
    same("$name: DNA asking again changes nothing", [PayLink::complete($killed['claims'], $killed['session']), notes_with($order, PAYER)], ['completed', 1]);
}
same('its stock went down once', wc_get_product($book->get_id())->get_stock_quantity(), 49);

// The second email is asked for after the first was sent and written down.
$between = killed_at('woocommerce_order_status_pending_to_completed', 1, $ebook);
same('killed between the two emails: one went out', [$between['signal'], count(mailed($between))], [9, 1]);
same('only the other is sent later', finish_later($between), subjects($between['order'], 'completed'));

update_option('killed_test_mail_fails', '1');
$unsent = killed_at('woocommerce_order_status_pending_to_completed', 1, $ebook);
delete_option('killed_test_mail_fails');
same('an email the mail server refused is not taken for sent', [mailed($unsent), finish_later($unsent)], [[], subjects($unsent['order'], 'completed')]);

$raced = killed_at('woocommerce_order_status_completed', 1, $ebook);
$both = [elsewhere($raced['mails'], 'finish', $raced['order']->get_id()), elsewhere($raced['mails'], 'finish', $raced['order']->get_id())];
array_map('ended', $both);
same('two processes that finish it at once send each email once', mailed($raced), subjects($raced['order'], 'completed'));

$queued = killed_at('woocommerce_order_status_completed', 1, $ebook);
$mails = [];
ActionScheduler::runner()->process_action(due($queued['order'])[0]);
same('WooCommerce\'s own queue runner does it', count($mails), 2);

$asked = killed_at('woocommerce_order_status_completed', 1, $ebook);
$mails = [];
same('DNA that asks again first gets its answer', PayLink::complete($asked['claims'], $asked['session']), 'completed');
same('the buyer can download at once, and the emails keep their turn', [fresh($asked['order'])->get_data_store()->get_download_permissions_granted($asked['order']), count($mails)], [true, 0]);
same('then they go out, once', finish_later($asked), subjects($asked['order'], 'completed'));

update_option('woocommerce_customer_completed_order_settings', ['enabled' => 'no']);
$off = killed_at('woocommerce_order_status_completed', 1, $ebook);
same('an email the shop turned off stays off', count(finish_later($off)), 1);
delete_option('woocommerce_customer_completed_order_settings');

update_option('woocommerce_feature_deferred_transactional_emails_enabled', 'yes');
$deferred = killed_at('shutdown', 1, $ebook);
same('a shop that sends emails later was killed before it had them in its queue', [$deferred['signal'], mailed($deferred)], [9, []]);
same('they go out too', finish_later($deferred), subjects($deferred['order'], 'completed'));
// The first job stored is the plugin's own, before the payment.
$queueing = killed_at('action_scheduler_stored_action', 2, $ebook);
same('killed while it fills that queue, the order is still finished', [$queueing['signal'], finish_later($queueing)], [9, subjects($queueing['order'], 'completed')]);
update_option('killed_test_no_completed_event', '1');
$filtered = killed_at('action_scheduler_stored_action', 2, $book);
same('also where the shop took another event off the list', [$filtered['signal'], finish_later($filtered)], [9, subjects($filtered['order'], 'processing')]);
delete_option('killed_test_no_completed_event');
$healthy = killed_at('never', 1, $ebook);
same('there, an order nothing stopped is left alone once its emails are in the queue', [$healthy['signal'], fresh($healthy['order'])->get_status(), fresh($healthy['order'])->get_meta(CutShort::META)], [0, 'completed', '']);
delete_option('woocommerce_feature_deferred_transactional_emails_enabled');

$cancelled = killed_at('woocommerce_order_status_completed', 1, $ebook);
fresh($cancelled['order'])->update_status('cancelled');
same('an order cancelled since gets none', finish_later($cancelled), []);

$mails = [];
$whole = after('__return_true');
$sent = count($mails);
do_action(CutShort::FINISH, $whole['order']->get_id(), 1);
same('an order that was not cut short is left alone', [$sent, count($mails), fresh($whole['order'])->get_meta(CutShort::META)], [2, 2, '']);

$before = order();
$before->update_meta_data(PayLink::ORDER_META, 'ord_before');
$before->save();
$before->payment_complete('ord_before');
$mails = [];
do_action(CutShort::FINISH, $before->get_id(), 1);
same('one paid before this version gets no email', $mails, []);

$unpaid = order();
CutShort::begin($unpaid, claims_for($unpaid, session_for($unpaid)), 'session');
do_action(CutShort::FINISH, $unpaid->get_id(), 1);
same('one whose payment never landed is not marked paid', [fresh($unpaid)->get_status(), $mails, fresh($unpaid)->get_meta(CutShort::META)], ['pending', [], '']);

$twice = killed_at('woocommerce_order_status_completed', 1, $ebook);
$signal = ended(elsewhere($twice['mails'], 'finish', $twice['order']->get_id(), 'woocommerce_order_status_completed_notification'));
$next = as_get_scheduled_actions(['hook' => CutShort::FINISH, 'args' => [$twice['order']->get_id(), 2], 'status' => 'pending'], 'ids');
same('a run that is killed too has another behind it', [$signal, mailed($twice), count($next)], [9, [], 1]);
same('which sends the emails', finish_later($twice), subjects($twice['order'], 'completed'));
