<?php
// A host may kill PHP at any point. An order that died after it was saved as paid gets
// the emails, stock and downloads it missed, though neither DNA nor an agent calls again.

namespace D3\Dna;

final class CutShort
{
    const FINISH = 'd3_dna_finish_order';
    const META = '_d3_dna_unfinished';
    // A request that still waits for its mail server must be over by then, or both would send.
    const AFTER_S = 300;
    const TRIES = 5;
    // WooCommerce's DeferredEmailQueue fills its queue at 100.
    const AFTER_EMAIL_QUEUE = 101;

    public static function register(): void
    {
        add_action(self::FINISH, [self::class, 'finish'], 10, 2);
        add_action('woocommerce_email_sent', [self::class, 'keepSent'], 10, 3);
    }

    /** Before the order is paid, so there is no moment in which it could be forgotten. */
    public static function begin(\WC_Order $order, array $claims, $sessionId): void
    {
        self::schedule($order->get_id(), 1);
        $order->update_meta_data(self::META, [
            'claims' => array_intersect_key($claims, array_flip(['order', 'iss', 'amount_usd', 'payer'])),
            'session' => $sessionId,
            'from' => $order->get_status(),
            'sent' => [],
        ]);
        $order->save_meta_data();
    }

    /** Removes the mark, for the caller to save. A shop that sends emails later queues them as the request ends, so there it goes after that. */
    public static function end(\WC_Order $order): void
    {
        if (array_filter(self::events($order), [self::class, 'isQueued']) === []) {
            $order->delete_meta_data(self::META);
            return;
        }

        $orderId = $order->get_id();
        add_action('shutdown', function () use ($orderId) {
            $order = wc_get_order($orderId);
            if (!$order instanceof \WC_Order) return;

            $order->delete_meta_data(self::META);
            $order->save_meta_data();
        }, self::AFTER_EMAIL_QUEUE);
    }

    /**
     * Written after an email went out, not before: killed in between, the shop
     * sends that one again, where the other order would lose it.
     */
    public static function keepSent($wasSent, $emailId, $email): void
    {
        if (!$wasSent) return;

        $order = $email->object ?? null;
        $kept = $order instanceof \WC_Order ? self::kept($order) : null;
        if ($kept === null) return;

        $kept['sent'][] = $emailId;
        $order->update_meta_data(self::META, $kept);
        $order->save_meta_data();
    }

    public static function finish($orderId, $try): void
    {
        $order = wc_get_order($orderId);
        if (!$order instanceof \WC_Order || self::kept($order) === null) return;

        // First, as this run can be killed too.
        if ($try < self::TRIES) self::schedule($orderId, $try + 1);
        PayLink::finish($orderId);
    }

    public static function kept(\WC_Order $order): ?array
    {
        $kept = $order->get_meta(self::META);
        return is_array($kept) ? $kept : null;
    }

    /** WooCommerce marks each of these on the order once done, so none happens twice. */
    public static function doTheRest(\WC_Order $order): void
    {
        if (self::kept($order) === null || !$order->is_paid()) return;

        wc_maybe_reduce_stock_levels($order->get_id());
        wc_downloadable_product_permissions($order->get_id());
        wc_update_total_sales_counts($order->get_id());
        wc_update_coupon_usage_counts($order->get_id());
    }

    public static function sendMissing(\WC_Order $order): void
    {
        $kept = self::kept($order);
        if ($kept === null || !$order->is_paid()) return;

        foreach ($kept['sent'] as $emailId) add_filter("woocommerce_email_enabled_$emailId", '__return_false', PHP_INT_MAX);
        WC()->mailer();
        foreach (self::events($order) as $event) {
            if (self::isEmailed($event)) do_action("{$event}_notification", $order->get_id(), $order);
        }
        foreach ($kept['sent'] as $emailId) remove_filter("woocommerce_email_enabled_$emailId", '__return_false', PHP_INT_MAX);
    }

    /** What WooCommerce announced as this order was paid. */
    private static function events(\WC_Order $order): array
    {
        $from = self::kept($order)['from'] ?? '';
        $status = $order->get_status();
        return ["woocommerce_order_status_$status", "woocommerce_order_status_{$from}_to_$status"];
    }

    /** A shop can take an event off the list WooCommerce emails for. */
    private static function isEmailed($event): bool
    {
        return has_action($event, ['WC_Emails', 'send_transactional_email']) !== false || self::isQueued($event);
    }

    private static function isQueued($event): bool
    {
        return has_action($event, ['WC_Emails', 'queue_transactional_email']) !== false;
    }

    private static function schedule($orderId, $try): void
    {
        WC()->queue()->schedule_single(time() + self::AFTER_S, self::FINISH, [$orderId, $try], 'd3-dna');
    }
}
