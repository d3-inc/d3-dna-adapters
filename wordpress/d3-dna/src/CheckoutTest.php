<?php
// "Test my checkout": DNA asks for the price of a temporary order as an agent
// would, and stops before paying. The browser asks for the result, so no PHP
// worker waits: DNA's own calls to a small shop need them.

namespace D3\Dna;

final class CheckoutTest
{
    const START_ACTION = 'd3_dna_test_start';
    const READ_ACTION = 'd3_dna_test_read';
    const CLEAN_UP = 'd3_dna_remove_test_order';
    const VIA = 'd3-dna-test';
    const RUNNING = 'd3_dna_test_running';
    const RESULT = 'd3_dna_test_result';
    const KEPT_S = 900;
    const STARTING_S = 60;
    const PRICE_USD = 1.0;
    const REASONS = ['no_402', 'too_slow', 'blocked', 'unreachable', 'price_mismatch'];

    public static function register()
    {
        add_action('wp_ajax_' . self::START_ACTION, [self::class, 'handleStart']);
        add_action('wp_ajax_' . self::READ_ACTION, [self::class, 'handleRead']);
        add_action(self::CLEAN_UP, [self::class, 'remove']);
    }

    public static function handleStart()
    {
        self::answer(function () {
            return self::start();
        });
    }

    public static function handleRead()
    {
        self::answer(function () {
            return self::read();
        });
    }

    public static function start(): array
    {
        // Another would delete the order DNA is reading.
        if (get_transient(self::RUNNING)) return ['state' => 'running'];

        $limit = SiteStatus::limitToTest(SiteStatus::read());
        if ($limit === null || !Connect::isReady()) return self::finish(['state' => 'failed', 'reason' => 'not_confirmed']);

        $starting = ['id' => null, 'order' => null, 'mark' => bin2hex(random_bytes(8))];
        $isFirst = self::alone(function () use ($starting) {
            if (get_transient(self::RUNNING)) return false;

            // Or a test that gets lost would end with the last one's result.
            delete_option(self::RESULT);
            return set_transient(self::RUNNING, $starting, self::STARTING_S);
        });
        if (!$isFirst) return ['state' => 'running'];

        self::removeLeftOvers();
        $price = number_format(min(self::PRICE_USD, floor((float) $limit * 100) / 100), 2, '.', '');
        $order = self::temporaryOrder($price);
        WC()->queue()->schedule_single(time() + self::KEPT_S, self::CLEAN_UP, [$order->get_id()], 'd3-dna');

        $answer = SiteApi::call('POST', 'tests', ['pay_url' => $order->get_checkout_payment_url(), 'price_usd' => $price], SiteApi::key());
        $id = is_array($answer) ? $answer['id'] ?? null : null;
        if (!is_string($id) || preg_match('/^[A-Za-z0-9_-]{1,128}$/D', $id) !== 1) {
            self::remove($order->get_id());
            return self::end($starting, ['state' => 'failed', 'reason' => is_string($answer) ? $answer : 'bad_answer']);
        }

        $isKept = self::alone(function () use ($starting, $id, $order) {
            return get_transient(self::RUNNING) === $starting
                && set_transient(self::RUNNING, ['id' => $id, 'order' => $order->get_id()] + $starting, self::KEPT_S);
        });
        if (!$isKept) self::remove($order->get_id());
        return $isKept ? ['state' => 'running'] : self::read();
    }

    public static function read(): array
    {
        $running = get_transient(self::RUNNING);
        if (!is_array($running)) return self::lastResult() ?? ['state' => 'failed', 'reason' => 'not_found'];
        if ($running['id'] === null) return ['state' => 'running'];

        $answer = SiteApi::call('GET', 'tests/' . $running['id'], null, SiteApi::key(), 5);
        // One lost answer is not the test's result: the browser asks again.
        if ($answer === 'unreachable' || $answer === 'rate_limited' || ($answer['state'] ?? null) === 'running') return ['state' => 'running'];

        self::remove($running['order']);
        if (!is_array($answer)) return self::end($running, ['state' => 'failed', 'reason' => $answer]);

        $passed = ($answer['state'] ?? null) === 'passed';
        $reason = in_array($answer['reason'] ?? null, self::REASONS, true) ? $answer['reason'] : 'bad_answer';
        return self::end($running, [
            'state' => $passed ? 'passed' : 'failed',
            'reason' => $passed ? null : $reason,
            'price_usd' => is_numeric($answer['price_usd'] ?? null) ? (string) $answer['price_usd'] : null,
            'ms' => is_int($answer['ms'] ?? null) ? $answer['ms'] : null,
        ]);
    }

    public static function lastResult(): ?array
    {
        $last = get_option(self::RESULT);
        return is_array($last) ? $last : null;
    }

    public static function forget()
    {
        self::alone(function () {
            delete_transient(self::RUNNING);
            delete_option(self::RESULT);
        });
        self::removeLeftOvers();
    }

    /** Saves how this test ended, unless another tab did or a newer test runs: then that one's state. */
    private static function end(array $running, array $result): array
    {
        $isMine = self::alone(function () use ($running, $result) {
            if (get_transient(self::RUNNING) !== $running) return false;

            delete_transient(self::RUNNING);
            self::finish($result);
            return true;
        });
        if ($isMine) return $result;

        return get_transient(self::RUNNING) ? ['state' => 'running'] : self::lastResult() ?? ['state' => 'failed', 'reason' => 'not_found'];
    }

    /** One request at a time: a transient alone can't be claimed, as two may both find it empty. */
    private static function alone(callable $change)
    {
        global $wpdb;
        $lock = 'd3_dna_test_' . md5(DB_NAME . $wpdb->prefix);
        $wpdb->get_var($wpdb->prepare('SELECT GET_LOCK(%s, 5)', $lock));
        try {
            return $change();
        } finally {
            $wpdb->get_var($wpdb->prepare('SELECT RELEASE_LOCK(%s)', $lock));
        }
    }

    /** Only an order made here, and never one that was paid. */
    public static function remove($id)
    {
        $order = wc_get_order($id);
        if (!$order instanceof \WC_Order || $order->get_created_via() !== self::VIA || $order->get_date_paid()) return;

        self::quietly(function () use ($order) {
            $order->delete(true);
        });
    }

    /** A guest's unpaid order with a fee and no product: nothing to hold in stock or count as sold. */
    private static function temporaryOrder($price): \WC_Order
    {
        return self::quietly(function () use ($price) {
            $fee = new \WC_Order_Item_Fee();
            $fee->set_props(['name' => 'Checkout test by DNA', 'tax_status' => 'none', 'amount' => $price, 'total' => $price]);
            $order = new \WC_Order();
            $order->set_created_via(self::VIA);
            $order->set_currency('USD');
            $order->set_status('pending');
            $order->add_item($fee);
            $order->set_total($price);
            $order->save();
            return $order;
        });
    }

    /** The shop's webhooks would tell its other systems of an order that never was. */
    private static function quietly(callable $change)
    {
        add_filter('woocommerce_webhook_should_deliver', '__return_false', PHP_INT_MAX);
        try {
            return $change();
        } finally {
            remove_filter('woocommerce_webhook_should_deliver', '__return_false', PHP_INT_MAX);
        }
    }

    private static function removeLeftOvers()
    {
        foreach (wc_get_orders(['created_via' => self::VIA, 'limit' => 20, 'return' => 'ids']) as $id) self::remove($id);
    }

    private static function finish(array $result): array
    {
        update_option(self::RESULT, $result + ['at' => time()], false);
        if ($result['reason'] === 'invalid_key') SiteStatus::forget();
        return $result;
    }

    private static function answer(callable $do)
    {
        check_ajax_referer(self::START_ACTION);
        if (!current_user_can('manage_options')) wp_send_json(['state' => 'failed', 'reason' => 'not_allowed'], 403);

        wp_send_json($do());
    }
}
