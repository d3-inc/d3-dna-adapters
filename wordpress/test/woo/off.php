<?php
// The same shop with no DNA_PAY_LINK_PATH: WooCommerce answers as it does without this plugin.
require '/cases/agent.php';

$product = wc_get_products(['limit' => 1, 'status' => 'publish', 'type' => 'simple', 'virtual' => true, 'orderby' => 'ID', 'order' => 'ASC'])[0];
$order = agent_order($product);
$checks = [
    'WooCommerce sells to the agent' => ($order['json']['status'] ?? null) === 'requires_escalation',
    'with no hint of ours' => codes($order) === ['ESCALATION_REQUIRED'],
    'no note in the Store API' => !isset(store('GET', '/cart')['json']['agent_checkout']),
    'nor in llms.txt' => llms_section() !== '' && strpos(llms_section(), 'USDC') === false,
    'and no calls for DNA' => rest('POST', '/d3-dna/v1/ucp/checkout-sessions', [])['status'] === 404,
    'but a payment DNA already took is not turned away' => rest('POST', '/d3-dna/v1/ucp/checkout-sessions/wcp_1/complete', [])['status'] === 503,
    'a second payment is still flagged' => has_action('woocommerce_pre_payment_complete', ['D3\Dna\PayLink', 'flagSecondPayment']) !== false,
];
foreach (array_keys($checks, false, true) as $name) echo "  FAIL off: $name\n";
echo 'off: ' . count(array_filter($checks)) . ' passed, ' . count(array_keys($checks, false, true)) . " failed\n";
exit(in_array(false, $checks, true) ? 1 : 0);
