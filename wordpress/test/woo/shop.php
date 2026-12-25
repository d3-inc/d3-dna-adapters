<?php
// A US shop that sells to guests, with WooCommerce's agent checkout on. `$args[0]` is the order storage asked for.
use Automattic\WooCommerce\Internal\DataStores\Orders\CustomOrdersTableController;
use Automattic\WooCommerce\Internal\DataStores\Orders\DataSynchronizer;
use Automattic\WooCommerce\Internal\ProductDownloads\ApprovedDirectories\Register;
use Automattic\WooCommerce\Utilities\OrderUtil;

foreach ([
    'woocommerce_store_address' => '1 Main Street',
    'woocommerce_store_city' => 'San Francisco',
    'woocommerce_store_postcode' => '94110',
    'woocommerce_default_country' => 'US:CA',
    'woocommerce_currency' => 'USD',
    'woocommerce_price_num_decimals' => '2',
    'woocommerce_calc_taxes' => 'no',
    'woocommerce_enable_guest_checkout' => 'yes',
    'woocommerce_coming_soon' => 'no',
    'woocommerce_manage_stock' => 'yes',
    'woocommerce_hold_stock_minutes' => '60',
    'woocommerce_feature_ucp_enabled' => 'yes',
    'woocommerce_bacs_settings' => ['enabled' => 'yes', 'title' => 'Bank transfer'],
] as $name => $value) {
    update_option($name, $value);
}
WC_Install::create_pages();
flush_rewrite_rules();
wc_get_container()->get(Register::class)->add_approved_directory('https://shop.example/');

// The setting alone leaves a shop without the tables, on posts.
$tables = wc_get_container()->get(DataSynchronizer::class);
if ($args[0] === 'yes' && !$tables->check_orders_table_exists()) $tables->create_database_tables();
update_option(CustomOrdersTableController::CUSTOM_ORDERS_TABLE_USAGE_ENABLED_OPTION, $args[0]);

if (($args[0] === 'yes' && !$tables->check_orders_table_exists()) || OrderUtil::custom_orders_table_usage_is_enabled() !== ($args[0] === 'yes')) {
    fwrite(STDERR, "the shop does not use the order storage asked for\n");
    exit(1);
}
