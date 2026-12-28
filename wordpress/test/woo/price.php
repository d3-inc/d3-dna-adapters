<?php
// What may be sold to an agent, and for how much.
use D3\Dna\PayLink;

same('pending order is priced', price($pending), 1249);
same('a failed order is priced', price(order(['status' => 'failed'])), 1249);
same('wrong key', price($pending, 'wc_order_wrong'), null);
same('empty key', price($pending, ''), null);
same('no such order', PayLink::price(false, 'wc_order_wrong'), null);
same('EUR order', price(order(['currency' => 'EUR'])), null);
same('cancelled order', price(order(['status' => 'cancelled'])), null);
same('order on hold for another payment', price(order(['status' => 'on-hold'])), null);
same('draft of a checkout', price(order(['status' => 'checkout-draft'])), null);
$paid = order();
$paid->payment_complete('card-1');
same('paid order', price($paid), null);
$reopened = fresh($paid);
$reopened->set_status('pending');
$reopened->save();
same('an order that was paid before and opened again', price($reopened), null);
same('zero total', price(order(['total' => 0])), null);
same('order of a signed-in customer', price(order(['customer_id' => 1])), null);
same('a float total rounds to its own cents', price(order(['total' => '1.15'])), 115);
$refund = wc_create_refund(['order_id' => $paid->get_id(), 'amount' => 1]);
$renewal = new class ($paid->get_id()) extends WC_Order {
    public function get_type()
    {
        return 'shop_subscription';
    }
    public function get_date_paid($context = 'view')
    {
        return null;
    }
};
$renewal->set_status('pending');
same('nor is what another plugin keeps as one', PayLink::price($renewal, $renewal->get_order_key()), null);
same('a refund is no order', PayLink::price(wc_get_order($refund->get_id()), ''), null);

$last = product('12.49', 1);
$soldOut = order([], $last);
same('the last one in stock', price($soldOut), 1249);
$last->set_stock_quantity(0);
$last->save();
same('sold out since the order was made', price($soldOut), null);
$two = product('12.49', 3);
$twice = order([], $two, 2);
$twice->add_product($two, 2);
$twice->calculate_totals();
$twice->save();
same('two lines of one product count together', price($twice), null);
$gone = product();
$orphan = order([], $gone);
$gone->delete(true);
same('a product deleted since is not the agent\'s problem, as on the payment page', price($orphan), 1249);

update_option('woocommerce_price_num_decimals', '3');
same('a shop that prices in tenths of a cent', price($pending), null);
update_option('woocommerce_price_num_decimals', '2');
