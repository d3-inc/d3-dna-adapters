<?php
// A WooCommerce order an agent pays at its payment link: what it costs, and
// marking it paid from DNA's signed note. SellerRoutes.php is the HTTP around it.

namespace D3\Dna;

use Automattic\WooCommerce\Caches\OrderCache;
use Automattic\WooCommerce\StoreApi\Utilities\OrderController;

final class PayLink
{
    const PRICE_HOLDS_S = 900;
    // DNA completes and reads a session after its price has lapsed.
    const SESSION_KEPT_S = 3600;

    const METHOD = 'd3_dna';
    const METHOD_TITLE = 'AI agent payment (DNA)';

    const ORDER_META = '_d3_dna_order';
    const SESSION_META = '_d3_dna_session';
    const PAYER_META = '_d3_dna_payer';
    const REFUSED_META = '_d3_dna_refused';
    const SECOND_META = '_d3_dna_second_payment';

    /** The order and key a payment link names, or null for anything else. */
    public static function target($item, $payPath)
    {
        if (!is_string($item) || !is_string($payPath)) return null;

        list($path, $query) = explode('?', $item, 2) + [1 => ''];
        if (preg_match('~^' . preg_quote($payPath, '~') . '/([1-9][0-9]{0,17})/?$~D', $path, $found) !== 1) return null;

        parse_str($query, $params);
        $key = $params['key'] ?? null;
        return is_string($key) && $key !== '' ? ['order' => (int) $found[1], 'key' => $key] : null;
    }

    /** What an agent pays for this order, in cents, or null when it must not be sold to one. */
    public static function price($order, $key)
    {
        if (!$order instanceof \WC_Order || $order->get_type() !== 'shop_order') return null;
        if ($order->get_order_key() === '' || !hash_equals($order->get_order_key(), (string) $key)) return null;
        // A signed-in customer's order asks for that login on the payment page.
        if ($order->get_customer_id() !== 0 || !$order->needs_payment() || $order->has_status('checkout-draft')) return null;
        if ($order->get_currency() !== 'USD' || wc_get_price_decimals() !== 2 || !self::inStock($order)) return null;

        $cents = (int) round((float) $order->get_total() * 100);
        return $cents > 0 ? $cents : null;
    }

    /** The payment page's own stock check (WC_Shortcode_Checkout::order_pay), for a pending order too: its hold may have run out. */
    private static function inStock(\WC_Order $order)
    {
        if ($order->get_data_store()->get_stock_reduced($order->get_id())) return true;

        $products = [];
        $wanted = [];
        foreach ($order->get_items() as $item) {
            $product = $item->get_product();
            if (!$product) continue;

            $products[] = $product;
            $id = $product->get_stock_managed_by_id();
            $wanted[$id] = ($wanted[$id] ?? 0) + $item->get_quantity();
        }
        foreach ($products as $product) {
            if (!apply_filters('woocommerce_pay_order_product_in_stock', $product->is_in_stock(), $product, $order)) return false;
            if (!$product->managing_stock() || $product->backorders_allowed()) continue;

            $needed = wc_get_held_stock_quantity($product, $order->get_id()) + $wanted[$product->get_stock_managed_by_id()];
            if (!apply_filters('woocommerce_pay_order_product_has_enough_stock', $product->get_stock_quantity() >= $needed, $product, $order)) return false;
        }

        return true;
    }

    /** A session id that carries its own order, price and expiry, signed: pricing an order writes nothing to the shop. */
    public static function sessionId($order, $cents, $expires)
    {
        $body = "wcp_{$order}_{$cents}_{$expires}_" . bin2hex(random_bytes(6));
        return $body . '_' . self::sign($body);
    }

    /** The order, cents and expiry of a session this shop made, or null for another's or one too old. */
    public static function readSessionId($id, $now)
    {
        $session = self::parseSessionId($id);
        return $session !== null && $session['expires'] + self::SESSION_KEPT_S >= $now ? $session : null;
    }

    private static function parseSessionId($id)
    {
        if (!is_string($id) || preg_match('/^(wcp_([0-9]+)_([0-9]+)_([0-9]+)_[0-9a-f]{12})_([0-9a-f]{40})$/D', $id, $found) !== 1) return null;
        if (!hash_equals(self::sign($found[1]), $found[5])) return null;

        return ['order' => (int) $found[2], 'cents' => (int) $found[3], 'expires' => (int) $found[4]];
    }

    private static function sign($body)
    {
        return substr(hash_hmac('sha256', 'd3-dna-session ' . $body, wp_salt('auth')), 0, 40);
    }

    /** A dollar amount as DNA signs it, `12.490000`, in cents; null for one with a part of a cent. */
    public static function centsOf($usd)
    {
        if (!is_string($usd) || preg_match('/^([0-9]{1,12})(?:\.([0-9]{2})0{0,4})?$/D', $usd, $found) !== 1) return null;

        return (int) $found[1] * 100 + (int) ($found[2] ?? 0);
    }

    /** A session's order once this session paid it, however old the session is. */
    public static function paidOrder($id)
    {
        $session = self::parseSessionId($id);
        $order = $session === null ? null : wc_get_order($session['order']);
        return $order instanceof \WC_Order && $order->get_date_paid() && $order->get_meta(self::SESSION_META) === $id ? $order : null;
    }

    /**
     * Marks the order paid from the claims of a stamp Stamp::read() accepted.
     * 'completed' and 'canceled' are final; 'busy' has DNA ask again. DNA has
     * the money by now, so 'canceled' tells the shop to send it back.
     */
    public static function complete(array $claims, $sessionId)
    {
        $session = self::parseSessionId($sessionId);
        $target = self::target(($claims['path'] ?? '') . '?' . ($claims['query'] ?? ''), Runtime::settings()['pay_link_path']);
        if ($session === null || $target === null || ($claims['quote_ref'] ?? null) !== $sessionId) return 'canceled';
        if ($target['order'] !== $session['order'] || self::centsOf($claims['amount_usd'] ?? null) !== $session['cents']) return 'canceled';
        if (!OrderController::lock_order($session['order'], 0)) return 'busy';

        $order = self::fresh($session['order']);
        if (!$order instanceof \WC_Order) return 'canceled';
        if (self::isPaidBy($order, $claims['order'])) return 'completed';
        if (self::hasMeta($order, self::REFUSED_META, $claims['order'])) return 'canceled';

        $expired = $session['expires'] + self::SESSION_KEPT_S < time();
        if ($expired || self::price($order, $target['key']) !== $session['cents']) {
            self::refuse($order, $claims);
            return 'canceled';
        }

        $order->set_payment_method(self::METHOD);
        $order->set_payment_method_title(self::METHOD_TITLE);
        $order->update_meta_data(self::ORDER_META, $claims['order']);
        $order->update_meta_data(self::SESSION_META, $sessionId);
        $order->update_meta_data(self::PAYER_META, self::payerOf($claims));
        $order->payment_complete($claims['order']);

        // payment_complete() answers true even when it left the order as it was.
        $order = self::fresh($session['order']);
        if (!$order instanceof \WC_Order || !self::isPaidBy($order, $claims['order'])) return 'busy';

        $order->add_order_note(sprintf(
            'An AI agent paid $%s in USDC through DNA (%s). The money is in your D3 wallet. To refund it, send it from there to %s.',
            self::dollars($claims),
            Runtime::hostOf($claims['iss']),
            self::payerOf($claims)
        ));
        return 'completed';
    }

    private static function isPaidBy(\WC_Order $order, $dnaOrder)
    {
        // A card payment that lands later overwrites the transaction id, and never this.
        return $order->get_date_paid() && $order->get_meta(self::ORDER_META) === $dnaOrder;
    }

    private static function refuse(\WC_Order $order, array $claims)
    {
        $order->add_meta_data(self::REFUSED_META, $claims['order']);
        $order->save_meta_data();
        self::tellShop($order, sprintf('Refund an AI agent\'s payment for order %s', $order->get_order_number()), sprintf(
            'An AI agent paid $%s in USDC through DNA (%s), but this order could no longer take the payment: it was paid, cancelled or changed in the meantime. The money is in your D3 wallet, so send it back from there to %s. DNA order: %s.',
            self::dollars($claims),
            Runtime::hostOf($claims['iss']),
            self::payerOf($claims),
            $claims['order']
        ));
    }

    /**
     * On woocommerce_pre_payment_complete. The normal payment page takes no
     * lock, so a person can pay an order an agent paid a moment before.
     */
    public static function flagSecondPayment($orderId, $transaction = '')
    {
        $order = self::fresh((int) $orderId);
        if (!$order instanceof \WC_Order || !$order->get_date_paid()) return;

        $dnaOrder = (string) $order->get_meta(self::ORDER_META);
        $second = (string) $transaction === '' ? 'no transaction id' : (string) $transaction;
        if ($dnaOrder === '' || $second === $dnaOrder || self::hasMeta($order, self::SECOND_META, $second)) return;

        $order->add_meta_data(self::SECOND_META, $second);
        $order->save_meta_data();
        self::tellShop($order, sprintf('Order %s was paid twice', $order->get_order_number()), sprintf(
            'This order was paid twice: by an AI agent through DNA (DNA order %s), and by a second payment (%s). Refund one of them. The agent\'s money is in your D3 wallet, and came from %s.',
            $dnaOrder,
            $second,
            $order->get_meta(self::PAYER_META)
        ));
    }

    /** Money the shop has to send back: an order note, and an email to whoever hears of new orders. */
    private static function tellShop(\WC_Order $order, $subject, $text)
    {
        $order->add_order_note($text);

        $to = get_option('woocommerce_new_order_settings', [])['recipient'] ?? '';
        wp_mail(
            is_string($to) && $to !== '' ? $to : get_option('admin_email'),
            '[' . wp_specialchars_decode(get_bloginfo('name'), ENT_QUOTES) . '] ' . $subject,
            $text . "\n\n" . $order->get_edit_order_url()
        );
    }

    private static function hasMeta(\WC_Order $order, $name, $value)
    {
        foreach ($order->get_meta($name, false) as $meta) {
            if ($meta->value === $value) return true;
        }

        return false;
    }

    private static function dollars(array $claims)
    {
        $cents = self::centsOf($claims['amount_usd']);
        return sprintf('%d.%02d', intdiv($cents, 100), $cents % 100);
    }

    private static function payerOf(array $claims)
    {
        $payer = $claims['payer'] ?? null;
        return is_string($payer) && preg_match('/^[A-Za-z0-9:._-]{1,128}$/D', $payer) === 1 ? $payer : 'the payer named on the DNA dashboard';
    }

    /** The order as the database has it now, past every copy this request or an object cache holds. */
    private static function fresh($id)
    {
        clean_post_cache($id);
        wp_cache_delete('order-items-' . $id, 'orders');
        wc_get_container()->get(OrderCache::class)->remove($id);
        $store = \WC_Data_Store::load('order');
        if ($store->has_callable('clear_cached_data')) $store->clear_cached_data([$id]);

        return wc_get_order($id);
    }
}
