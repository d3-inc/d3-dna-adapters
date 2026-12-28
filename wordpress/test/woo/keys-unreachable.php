<?php
// DNA's signing keys cannot be read for a while.
$keyList['answers'] = false;
forget_keys();
$late = order();
$lateSession = session_for($late);
$lateToken = token(claims_for($late, $lateSession));
same('nothing is sold while a payment could not be confirmed', isset(call('POST', '/checkout-sessions', create_body('/checkout/order-pay/' . $late->get_id() . '/?key=' . $late->get_order_key()))['json']['totals']), false);
same('DNA\'s keys cannot be read: asked again, not refused', call('POST', "/checkout-sessions/$lateSession/complete", complete_body($lateToken))['status'], 503);
$keyList['answers'] = true;
forget_keys(['_asked']);
same('and completed once they can', call('POST', "/checkout-sessions/$lateSession/complete", complete_body($lateToken))['json']['status'], 'completed');
