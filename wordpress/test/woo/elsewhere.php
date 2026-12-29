<?php
// Another PHP process at the same shop. `wp eval-file elsewhere.php pay <claims> <session> <hook> <nth> <mail file>` pays an
// order and is killed at that hook; `... finish <order id> [<hook to be killed at>] <mail file>` does what WooCommerce's queue does later;
// `... order <request> <mail file>` sends an agent's first request, and is killed inside it.
use D3\Dna\CutShort;
use D3\Dna\PayLink;

$mailFile = end($args);
add_filter('pre_wp_mail', function ($sent, $mail) use ($mailFile) {
    if (get_option('killed_test_mail_fails')) return false;

    file_put_contents($mailFile, $mail['subject'] . "\n", FILE_APPEND | LOCK_EX);
    return true;
}, 1, 2);

if ($args[0] === 'finish') {
    if (count($args) > 3) {
        add_action($args[2], function () {
            posix_kill(getmypid(), 9);
        }, 1);
    }
    do_action(CutShort::FINISH, (int) $args[1], 1);
    return;
}

if ($args[0] === 'order') {
    require '/cases/agent.php';
    add_action('woocommerce_add_to_cart', function () {
        posix_kill(getmypid(), 9);
    });
    send_printed(json_decode(base64_decode($args[1]), true));
    return;
}

if (get_option('killed_test_no_completed_event')) remove_action('woocommerce_order_status_completed', ['WC_Emails', 'queue_transactional_email']);

$left = (int) $args[4];
add_action($args[3], function () use (&$left) {
    if (--$left === 0) posix_kill(getmypid(), 9);
}, 1);
PayLink::complete(json_decode(base64_decode($args[1]), true), $args[2]);
