<?php
// What the plugin does to real WooCommerce orders. `wp eval-file cases.php <storage> <php>`, via run.sh.
use Automattic\WooCommerce\Utilities\OrderUtil;

// wp-cli runs this inside a function of its own.
global $failed, $passed, $mails, $pair, $ebook, $wpdb;

require '/cases/harness.php';
require '/cases/without-curl.php';
require '/cases/dna.php';
require '/cases/orders.php';
require '/cases/agent.php';

$ebook = product();

same('this run is on the order storage it says', OrderUtil::custom_orders_table_usage_is_enabled(), $args[0] === 'yes');
same('and on the PHP it says', PHP_MAJOR_VERSION . PHP_MINOR_VERSION, substr($args[1], 3));

$pending = order();
$row = $wpdb->get_var($wpdb->prepare("SELECT post_type FROM {$wpdb->posts} WHERE ID = %d", $pending->get_id()));
same('and that is where an order goes', $row, $args[0] === 'yes' ? 'shop_order_placehold' : 'shop_order');

// In this order: each file sells $ebook or $pending, and connect.php leaves the shop as it found it.
require '/cases/price.php';
require '/cases/payment.php';
require '/cases/interrupted.php';
require '/cases/killed.php';
require '/cases/paid-twice.php';
require '/cases/seller-routes.php';
require '/cases/agent-hint.php';
require '/cases/agent-checkout.php';
require '/cases/how-to-buy.php';
require '/cases/connect.php';
require '/cases/keys-unreachable.php';

echo sprintf("%d passed, %d failed\n", $passed, $failed);
exit($failed === 0 ? 0 : 1);
