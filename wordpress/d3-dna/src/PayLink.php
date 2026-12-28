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
    const NOTED_META = '_d3_dna_noted';
    const REFUSED_META = '_d3_dna_refused';
    const TOLD_META = '_d3_dna_refusal_told';
    const SECOND_META = '_d3_dna_second_payment';

    /** The order and key a payment link names, or null for anything else. */
    public static function target($item, $payPath): ?array
    {
        return is_string($payPath) ? self::read($item, preg_quote($payPath, '~')) : null;
    }

    private static function read($link, $pathPattern): ?array
    {
        if (!is_string($link)) return null;

        list($path, $query) = explode('?', $link, 2) + [1 => ''];
        if (preg_match('~^' . $pathPattern . '/([1-9][0-9]{0,17})/?$~D', $path, $found) !== 1) return null;

        parse_str($query, $params);
        $key = $params['key'] ?? null;
        return is_string($key) && $key !== '' ? ['order' => (int) $found[1], 'key' => $key] : null;
    }

    /** What an agent pays for this order, in cents, or null when it must not be sold to one. */
    public static function price($order, $key): ?int
    {
        if (!$order instanceof \WC_Order || $order->get_type() !== 'shop_order') return null;
        if ($order->get_order_key() === '' || !hash_equals($order->get_order_key(), (string) $key)) return null;
        // A signed-in customer's order asks for that login on the payment page.
        if ($order->get_customer_id() !== 0 || !$order->needs_payment() || $order->has_status('checkout-draft')) return null;
        // Paid once already, and opened again since: what is still owed is for a person to say.
        if ($order->get_date_paid()) return null;
        if ($order->get_currency() !== 'USD' || wc_get_price_decimals() !== 2 || !self::inStock($order)) return null;

        $cents = (int) round((float) $order->get_total() * 100);
        return $cents > 0 ? $cents : null;
    }

    /** The payment page's own stock check (WC_Shortcode_Checkout::order_pay), for a pending order too: its hold may have run out. */
    private static function inStock(\WC_Order $order): bool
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

    /**
     * The name DNA takes one payment for: the same through every link to this
     * order, and unlike another shop's order with the same number.
     */
    public static function purchase(\WC_Order $order): string
    {
        return 'wco_' . substr(hash('sha256', 'd3-dna-order ' . $order->get_id() . ' ' . $order->get_order_key()), 0, 40);
    }

    /** A session id that carries its own order, price and expiry, signed: pricing an order writes nothing to the shop. */
    public static function sessionId($order, $cents, $expires): string
    {
        $body = "wcp_{$order}_{$cents}_{$expires}_" . bin2hex(random_bytes(6));
        return $body . '_' . self::sign($body);
    }

    /** The order, cents and expiry of a session this shop made, or null for another's or one too old. */
    public static function readSessionId($id, $now): ?array
    {
        $session = self::parseSessionId($id);
        return $session !== null && $session['expires'] + self::SESSION_KEPT_S >= $now ? $session : null;
    }

    private static function parseSessionId($id): ?array
    {
        if (!is_string($id) || preg_match('/^(wcp_([0-9]+)_([0-9]+)_([0-9]+)_[0-9a-f]{12})_([0-9a-f]{40})$/D', $id, $found) !== 1) return null;
        if (!hash_equals(self::sign($found[1]), $found[5])) return null;

        return ['order' => (int) $found[2], 'cents' => (int) $found[3], 'expires' => (int) $found[4]];
    }

    private static function sign($body): string
    {
        return substr(hash_hmac('sha256', 'd3-dna-session ' . $body, wp_salt('auth')), 0, 40);
    }

    /** A dollar amount as DNA signs it, `12.490000`, in cents; null for one with a part of a cent. */
    public static function centsOf($usd): ?int
    {
        if (!is_string($usd) || preg_match('/^([0-9]{1,12})(?:\.([0-9]{2})0{0,4})?$/D', $usd, $found) !== 1) return null;

        return (int) $found[1] * 100 + (int) ($found[2] ?? 0);
    }

    /** A session's order once this session paid it, however old the session is. */
    public static function paidOrder($id): ?\WC_Order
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
    public static function complete(array $claims, $sessionId): string
    {
        if (($claims['quote_ref'] ?? null) !== $sessionId) return 'busy';

        // The path as it was priced: the setting may have changed since.
        $target = self::read(($claims['path'] ?? '') . '?' . ($claims['query'] ?? ''), '.*');
        $session = self::parseSessionId($sessionId);
        $id = $session['order'] ?? $target['order'] ?? null;
        if ($id === null || !OrderController::lock_order($id, 0)) return 'busy';

        $order = self::fresh($id);
        $order = $order instanceof \WC_Order ? $order : null;
        if ($order !== null && self::hasMeta($order, self::REFUSED_META, $claims['order'])) return self::refuse($order, $claims);
        if ($order !== null && self::landed($order, $claims['order'])) return self::confirm($order, $claims, $sessionId, true);

        // A stamp outlives the deadline it carries, and DNA may refund from there on.
        $late = self::isLate($claims);
        // Signed with secret keys the shop has changed since, so its price is unknown.
        if ($session === null && !$late) return 'busy';
        if ($late || $order === null || !self::sellsAt($order, $target, $session, $claims) || self::isLate($claims)) return self::refuse($order, $claims);

        self::record($order, $claims, $sessionId);
        $order->payment_complete($claims['order']);

        // payment_complete() answers true even when it left the order as it was.
        $order = self::fresh($id);
        return $order instanceof \WC_Order && self::landed($order, $claims['order']) ? self::confirm($order, $claims, $sessionId, false) : 'busy';
    }

    private static function isLate(array $claims): bool
    {
        return !is_int($claims['fulfil_by'] ?? null) || $claims['fulfil_by'] <= time();
    }

    private static function sellsAt(\WC_Order $order, $target, array $session, array $claims): bool
    {
        return $target !== null
            && $target['order'] === $session['order']
            && self::centsOf($claims['amount_usd'] ?? null) === $session['cents']
            && $session['expires'] + self::SESSION_KEPT_S >= time()
            && self::price($order, $target['key']) === $session['cents'];
    }

    private static function record(\WC_Order $order, array $claims, $sessionId): void
    {
        $order->set_payment_method(self::METHOD);
        $order->set_payment_method_title(self::METHOD_TITLE);
        $order->update_meta_data(self::ORDER_META, $claims['order']);
        $order->update_meta_data(self::SESSION_META, $sessionId);
        $order->update_meta_data(self::PAYER_META, self::payerOf($claims));
    }

    /**
     * Whether this DNA order's payment reached the order, all of it or a part.
     * One storage saves the meta first and the paid date last, the other the
     * reverse, so a shop that died between them has only one of the two.
     */
    private static function landed(\WC_Order $order, $dnaOrder): bool
    {
        if ($order->get_meta(self::ORDER_META) !== $dnaOrder && $order->get_transaction_id() !== $dnaOrder) return false;

        return $order->get_date_paid() || !$order->has_status(['pending', 'failed', 'on-hold', 'cancelled', 'refunded', 'trash', 'checkout-draft']);
    }

    /** Finishes what a shop that died left undone, and writes the payment note once. */
    private static function confirm(\WC_Order $order, array $claims, $sessionId, $again): string
    {
        if (!$order->get_date_paid() || $order->get_meta(self::ORDER_META) !== $claims['order']) {
            self::record($order, $claims, $sessionId);
            if (!$order->get_date_paid()) $order->set_date_paid(time());
            if ($order->get_transaction_id() === '') $order->set_transaction_id($claims['order']);
            $order->save();

            $order = self::fresh($order->get_id());
            if (!$order instanceof \WC_Order || !$order->get_date_paid() || $order->get_meta(self::ORDER_META) !== $claims['order']) return 'busy';
        }

        if (!self::hasMeta($order, self::NOTED_META, $claims['order'])) {
            $order->add_order_note(sprintf(
                'An AI agent paid %s in USDC through DNA (%s). The money is in your D3 wallet. To refund it, send it from there to %s.',
                self::amountText($claims),
                Runtime::hostOf($claims['iss']),
                self::payerOf($claims)
            ) . ($again ? ' The shop stopped part-way while it marked this order paid, so check its stock, downloads and emails.' : ''));
            $order->add_meta_data(self::NOTED_META, $claims['order']);
            $order->save_meta_data();
        }
        self::flagOtherPayment($order->get_id());

        return 'completed';
    }

    private static function refuse($order, array $claims): string
    {
        if ($order !== null && self::hasMeta($order, self::TOLD_META, $claims['order'])) return 'canceled';

        // Kept before the shop is told, so an answer already given is never taken back.
        if ($order !== null && !self::hasMeta($order, self::REFUSED_META, $claims['order'])) {
            $order->add_meta_data(self::REFUSED_META, $claims['order']);
            // A shop that died while it saved this payment may have left it here.
            if ($order->get_meta(self::ORDER_META) === $claims['order']) {
                $order->delete_meta_data(self::ORDER_META);
                $order->delete_meta_data(self::SESSION_META);
            }
            $order->save_meta_data();

            $order = self::fresh($order->get_id());
            if (!$order instanceof \WC_Order || !self::hasMeta($order, self::REFUSED_META, $claims['order'])) return 'busy';
        }

        $subject = 'Refund an AI agent\'s payment' . ($order === null ? '' : ' for order ' . $order->get_order_number());
        self::tellShop($order, $subject, sprintf(
            'An AI agent paid %s in USDC through DNA (%s), but %s could no longer take the payment: it was paid, cancelled, changed or deleted in the meantime, or the payment came too late. The money is in your D3 wallet, so send it back from there to %s. DNA order: %s.',
            self::amountText($claims),
            Runtime::hostOf($claims['iss']),
            $order === null ? 'its order' : 'this order',
            self::payerOf($claims),
            $claims['order']
        ));
        if ($order !== null) {
            $order->add_meta_data(self::TOLD_META, $claims['order']);
            $order->save_meta_data();
        }

        return 'canceled';
    }

    /**
     * On woocommerce_pre_payment_complete. The normal payment page takes no
     * lock, so a person can pay an order an agent paid a moment before.
     */
    public static function flagSecondPayment($orderId, $transaction = ''): void
    {
        $order = self::fresh((int) $orderId);
        if ($order instanceof \WC_Order && $order->get_date_paid()) self::flag($order, (string) $transaction);
    }

    /** After a payment or a new status: one that was saved over DNA's, or came with no call to payment_complete(). */
    public static function flagOtherPayment($orderId): void
    {
        $order = self::fresh((int) $orderId);
        if ($order instanceof \WC_Order && $order->get_transaction_id() !== '') self::flag($order, $order->get_transaction_id());
    }

    private static function flag(\WC_Order $order, $transaction): void
    {
        $dnaOrder = (string) $order->get_meta(self::ORDER_META);
        $second = $transaction === '' ? 'no transaction id' : $transaction;
        if ($dnaOrder === '' || $second === $dnaOrder || self::hasMeta($order, self::SECOND_META, $second)) return;

        $agent = sprintf('An AI agent paid this order through DNA (DNA order %s). That money is in your D3 wallet, and came from %s.', $dnaOrder, $order->get_meta(self::PAYER_META));
        if ($transaction === '') {
            self::tellShop($order, sprintf('Check order %s for a second payment', $order->get_order_number()), $agent
                . ' The order was then marked paid once more, with no transaction id: check whether a second payment arrived, and if it did, refund one of them.');
        } else {
            self::tellShop($order, sprintf('Order %s was paid twice', $order->get_order_number()), $agent
                . sprintf(' It was paid twice: a second payment (%s) arrived as well. Refund one of them.', $second));
        }
        $order->add_meta_data(self::SECOND_META, $second);
        $order->save_meta_data();
    }

    /** Money the shop has to send back: a note on its order if there still is one, and an email to whoever hears of new orders. */
    private static function tellShop($order, $subject, $text): void
    {
        if ($order !== null) $order->add_order_note($text);

        $to = get_option('woocommerce_new_order_settings', [])['recipient'] ?? '';
        wp_mail(
            is_string($to) && $to !== '' ? $to : get_option('admin_email'),
            '[' . wp_specialchars_decode(get_bloginfo('name'), ENT_QUOTES) . '] ' . $subject,
            $order === null ? $text : $text . "\n\n" . $order->get_edit_order_url()
        );
    }

    private static function hasMeta(\WC_Order $order, $name, $value): bool
    {
        foreach ($order->get_meta($name, false) as $meta) {
            if ($meta->value === $value) return true;
        }

        return false;
    }

    private static function amountText(array $claims): string
    {
        $cents = self::centsOf($claims['amount_usd'] ?? null);
        return $cents === null ? 'an amount' : sprintf('$%d.%02d', intdiv($cents, 100), $cents % 100);
    }

    private static function payerOf(array $claims): string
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
