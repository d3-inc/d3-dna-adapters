<?php
// A person and an agent both pay one order.
use D3\Dna\PayLink;

// Read before DNA's payment landed, as a request that waited on a card processor holds it.
$raced = order();
$stale = wc_get_order($raced->get_id());
$sessionR = session_for($raced);
$claimsR = claims_for($raced, $sessionR);
PayLink::complete($claimsR, $sessionR);
$mailsBefore = mails_with('paid twice');
$stale->payment_complete('card-123');
same('a second payment is flagged', notes_with($raced, 'paid twice'), 1);
same('and the shop gets an email', mails_with('paid twice') - $mailsBefore, 1);
fresh($raced)->payment_complete('card-123');
same('the same second payment, reported again, is not', [notes_with($raced, 'paid twice'), mails_with('paid twice') - $mailsBefore], [1, 1]);
same('DNA still hears its own payment landed', PayLink::complete($claimsR, $sessionR), 'completed');
$overlap = order();
$cardRequest = wc_get_order($overlap->get_id());
$overlapSession = session_for($overlap);
$overlapClaims = claims_for($overlap, $overlapSession);
$dnaFirst = function () use (&$dnaFirst, $overlapClaims, $overlapSession) {
    remove_action('woocommerce_pre_payment_complete', $dnaFirst, 99);
    PayLink::complete($overlapClaims, $overlapSession);
};
add_action('woocommerce_pre_payment_complete', $dnaFirst, 99);
$cardRequest->payment_complete('card-77');
same('two payments saved at the same moment are flagged', notes_with($overlap, 'card-77'), 1);

$status = order();
$statusSession = session_for($status);
PayLink::complete(claims_for($status, $statusSession), $statusSession);
$byStatus = fresh($status);
$byStatus->set_transaction_id('card-88');
$byStatus->update_status('on-hold');
same('a gateway that only sets a status and its own id is flagged too', notes_with($status, 'card-88'), 1);

$noId = order();
$noIdSession = session_for($noId);
PayLink::complete(claims_for($noId, $noIdSession), $noIdSession);
fresh($noId)->payment_complete();
same('a payment with no id may be no payment: the shop is asked to check', [notes_with($noId, 'check whether a second payment'), notes_with($noId, 'was paid twice')], [1, 0]);

$byCard = order();
$byCard->payment_complete('card-1');
fresh($byCard)->payment_complete('card-2');
same('two card payments are not ours to flag', notes_with($byCard, 'paid twice'), 0);
