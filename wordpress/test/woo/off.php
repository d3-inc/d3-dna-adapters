<?php
// The same shop with no DNA_PAY_LINK_PATH: WooCommerce answers as it does without this plugin.
require '/cases/agent.php';

$product = wc_get_products(['limit' => 1, 'status' => 'publish', 'type' => 'simple', 'virtual' => true, 'orderby' => 'ID', 'order' => 'ASC'])[0];
$order = agent_order($product);
$checks = [
    'WooCommerce sells to the agent' => ($order['json']['status'] ?? null) === 'requires_escalation',
    'with no hint of ours' => codes($order) === ['ESCALATION_REQUIRED'],
    'no note in the Store API' => !isset(store('GET', '/cart')['json']['agent_checkout']),
    'nor fewer address fields' => (ucp('POST', '/checkout-sessions', ['billing_address' => ['first_name' => 'Ada', 'last_name' => 'Reader', 'address_country' => 'US']] + agent_body($product))['json']['status'] ?? null) === 'incomplete',
    'nor in llms.txt' => llms_section() !== '' && strpos(llms_section(), 'USDC') === false,
    'and no calls for DNA' => rest('POST', '/d3-dna/v1/ucp/checkout-sessions', [])['status'] === 404,
    'but a payment DNA already took is not turned away' => rest('POST', '/d3-dna/v1/ucp/checkout-sessions/wcp_1/complete', [])['status'] === 503,
    'a second payment is still flagged' => has_action('woocommerce_pre_payment_complete', ['D3\Dna\PayLink', 'flagSecondPayment']) !== false,
];
define('DNA_API_KEY', '');
$settings = new ReflectionProperty(D3\Dna\Runtime::class, 'settings');
$settings->setAccessible(true);
$settings->setValue(null, null);
wp_set_current_user(get_users(['role' => 'administrator', 'number' => 1])[0]->ID);
ob_start();
D3\Dna\AgentPaymentsPage::render();
$html = ob_get_clean();
$checks['an empty key in wp-config.php: it says so'] = strpos($html, 'is set there, but it is empty') !== false;
$checks['and offers no key form, which would change nothing'] = strpos($html, 'id="d3-dna-key"') === false;
foreach (array_keys($checks, false, true) as $name) echo "  FAIL off: $name\n";
echo 'off: ' . count(array_filter($checks)) . ' passed, ' . count(array_keys($checks, false, true)) . " failed\n";
exit(in_array(false, $checks, true) ? 1 : 0);
