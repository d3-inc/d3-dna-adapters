<?php
// What the shop is told about an agent's money: the note on its order, and an
// email where it has something to send back.

namespace D3\Dna;

final class ShopMessages
{
    public static function paid(\WC_Order $order, array $claims, $wasCutShort): void
    {
        $order->add_order_note(sprintf(
            'An AI agent paid %s in USDC through DNA (%s). The money is in your D3 wallet. To refund it, send it from there to %s.',
            self::amountText($claims),
            Runtime::hostOf($claims['iss']),
            self::payerOf($claims)
        ) . ($wasCutShort ? self::whatToCheck($order) : ''));
    }

    private static function whatToCheck(\WC_Order $order): string
    {
        $stopped = ' The shop stopped part-way while it marked this order paid, so check its stock';
        return CutShort::kept($order) !== null && $order->is_paid()
            ? "$stopped and downloads. Emails that did not go out are sent within a few minutes."
            : "$stopped, downloads and emails.";
    }

    /** `$order` is null when it was deleted before the payment came. */
    public static function refundDue(?\WC_Order $order, array $claims): void
    {
        $subject = 'Refund an AI agent\'s payment' . ($order === null ? '' : ' for order ' . $order->get_order_number());
        self::send($order, $subject, sprintf(
            'An AI agent paid %s in USDC through DNA (%s), but %s could no longer take the payment: it was paid, cancelled, changed or deleted in the meantime, or the payment came too late. The money is in your D3 wallet, so send it back from there to %s. DNA order: %s.',
            self::amountText($claims),
            Runtime::hostOf($claims['iss']),
            $order === null ? 'its order' : 'this order',
            self::payerOf($claims),
            $claims['order']
        ));
    }

    /** `$transaction` is the other payment's, or '' where it named none. */
    public static function paidAgain(\WC_Order $order, $dnaOrder, $transaction): void
    {
        $agent = sprintf('An AI agent paid this order through DNA (DNA order %s). That money is in your D3 wallet, and came from %s.', $dnaOrder, $order->get_meta(PayLink::PAYER_META));
        if ($transaction === '') {
            self::send($order, sprintf('Check order %s for a second payment', $order->get_order_number()), $agent
                . ' The order was then marked paid once more, with no transaction id: check whether a second payment arrived, and if it did, refund one of them.');
        } else {
            self::send($order, sprintf('Order %s was paid twice', $order->get_order_number()), $agent
                . sprintf(' It was paid twice: a second payment (%s) arrived as well. Refund one of them.', $transaction));
        }
    }

    /** Money the shop has to send back: a note on its order if there still is one, and an email to whoever hears of new orders. */
    private static function send($order, $subject, $text): void
    {
        if ($order !== null) $order->add_order_note($text);

        $to = get_option('woocommerce_new_order_settings', [])['recipient'] ?? '';
        wp_mail(
            is_string($to) && $to !== '' ? $to : get_option('admin_email'),
            '[' . wp_specialchars_decode(get_bloginfo('name'), ENT_QUOTES) . '] ' . $subject,
            $order === null ? $text : $text . "\n\n" . $order->get_edit_order_url()
        );
    }

    private static function amountText(array $claims): string
    {
        $cents = Stamp::centsOf($claims['amount_usd'] ?? null);
        return $cents === null ? 'an amount' : sprintf('$%d.%02d', intdiv($cents, 100), $cents % 100);
    }

    public static function payerOf(array $claims): string
    {
        $payer = $claims['payer'] ?? null;
        return is_string($payer) && preg_match('/^[A-Za-z0-9:._-]{1,128}$/D', $payer) === 1 ? $payer : 'the payer named on the DNA dashboard';
    }
}
