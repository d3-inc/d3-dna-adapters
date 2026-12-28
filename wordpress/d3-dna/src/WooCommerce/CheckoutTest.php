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
    const STATE = 'd3_dna_test';
    const UNKNOWN_KEY = '_d3_dna_unknown_key';
    const KEPT_S = 900;
    const STARTING_S = 60;
    const PRICE_USD = 1.0;
    const REASONS = ['no_402', 'too_slow', 'blocked', 'unreachable', 'price_mismatch', 'unsteady'];

    public static function register(): void
    {
        add_action('wp_ajax_' . self::START_ACTION, [self::class, 'handleStart']);
        add_action('wp_ajax_' . self::READ_ACTION, [self::class, 'handleRead']);
        add_action(self::CLEAN_UP, [self::class, 'remove']);
        add_action('wp_loaded', [self::class, 'noteUnknownKey']);
    }

    /** On the test's own requests: only this shop sees that DNA did not know its key, and not some other fault. */
    public static function noteUnknownKey(): void
    {
        if (Runtime::keyAnswer() !== 'unknown') return;

        $order = PayLink::orderAt(strtok(Runtime::requestTarget($_SERVER), '?'), Runtime::settings()['pay_link_path']);
        if ($order === null || $order->get_created_via() !== self::VIA) return;

        $order->update_meta_data(self::UNKNOWN_KEY, '1');
        $order->save_meta_data();
    }

    public static function handleStart(): void
    {
        self::answer(function () {
            return self::start();
        });
    }

    public static function handleRead(): void
    {
        self::answer(function () {
            return self::read();
        });
    }

    public static function start(): array
    {
        $before = self::stored();
        // Another would delete the order DNA is reading.
        if (self::isRunning($before)) return ['state' => 'running'];

        $status = SiteStatus::read();
        if (SiteStatus::isGettingReady($status)) return ['state' => 'getting_ready'];
        if (($status['error'] ?? null) === 'invalid_key') return self::finish($before, ['state' => 'failed', 'reason' => 'invalid_key']);

        $limit = SiteStatus::limitToTest($status);
        if ($limit === null || !ShopSetup::isReady()) return self::finish($before, ['state' => 'failed', 'reason' => 'not_confirmed']);

        $starting = self::running(null, null, self::STARTING_S);
        if (!self::change($before, $starting)) return ['state' => 'running'];

        self::removeLeftOvers();
        $price = number_format(min(self::PRICE_USD, floor((float) $limit * 100) / 100), 2, '.', '');
        $order = self::temporaryOrder($price);
        WC()->queue()->schedule_single(time() + self::KEPT_S, self::CLEAN_UP, [$order->get_id()], 'd3-dna');

        $answer = SiteApi::call('POST', 'tests', ['pay_url' => $order->get_checkout_payment_url(), 'price_usd' => $price], SiteApi::key());
        $id = is_array($answer) ? $answer['id'] ?? null : null;
        $isAnId = is_string($id) && preg_match('/^[A-Za-z0-9_-]{1,128}$/D', $id) === 1;
        if ($isAnId && self::change($starting, self::running($id, $order->get_id(), self::KEPT_S))) return ['state' => 'running'];

        self::remove($order->get_id());
        if ($isAnId) return self::now();

        return self::finish($starting, ['state' => 'failed', 'reason' => is_string($answer) ? $answer : 'bad_answer']);
    }

    public static function read(): array
    {
        $stored = self::stored();
        $test = self::isRunning($stored) ? json_decode($stored, true) : null;
        if ($test === null || $test['id'] === null) return self::now();

        $answer = SiteApi::call('GET', 'tests/' . $test['id'], null, SiteApi::key(), 5);
        // One lost answer is not the test's result: the browser asks again.
        if ($answer === 'unreachable' || $answer === 'rate_limited' || ($answer['state'] ?? null) === 'running') return ['state' => 'running'];

        $order = wc_get_order($test['order']);
        $isKeyUnknown = $order instanceof \WC_Order && $order->get_meta(self::UNKNOWN_KEY) === '1';
        $result = is_array($answer) ? self::resultOf($answer, $isKeyUnknown) : ['state' => 'failed', 'reason' => $answer];
        // A payment link always asks DNA, whatever the site samples.
        if ($result['state'] === 'passed') NewKey::confirm();
        $result = self::finish($stored, $result);
        // Not before the result is saved: another tab that reads it now looks at this order too.
        self::remove($test['order']);
        return $result;
    }

    private static function resultOf(array $answer, bool $isKeyUnknown): array
    {
        $passed = ($answer['state'] ?? null) === 'passed';
        $reason = in_array($answer['reason'] ?? null, self::REASONS, true) ? $answer['reason'] : 'bad_answer';
        if ($isKeyUnknown && in_array($reason, ['no_402', 'unsteady'], true)) $reason = 'not_yet';
        // DNA got no answer from this shop, or a 5xx. From SiteApi the same word means that DNA gave none.
        if ($reason === 'unreachable') $reason = 'shop_error';
        return [
            'state' => $passed ? 'passed' : 'failed',
            'reason' => $passed ? null : $reason,
            'price_usd' => is_numeric($answer['price_usd'] ?? null) ? (string) $answer['price_usd'] : null,
            'ms' => self::wholeNumber($answer, 'slowest_ms') ?? self::wholeNumber($answer, 'ms'),
            'tries' => self::wholeNumber($answer, 'tries'),
            'passed_tries' => self::wholeNumber($answer, 'passed_tries'),
        ];
    }

    private static function wholeNumber(array $answer, $name): ?int
    {
        $value = $answer[$name] ?? null;
        return is_int($value) && $value >= 0 ? $value : null;
    }

    public static function lastResult(): ?array
    {
        return self::resultIn(self::stored());
    }

    private static function resultIn(?string $stored): ?array
    {
        return json_decode((string) $stored, true)['result'] ?? null;
    }

    public static function forget(): void
    {
        $order = json_decode((string) self::stored(), true)['order'] ?? null;
        delete_option(self::STATE);
        if ($order !== null) self::remove($order);
    }

    private static function now(): array
    {
        $stored = self::stored();
        if (self::isRunning($stored)) return ['state' => 'running'];

        $result = self::resultIn($stored);
        if ($result !== null) return $result;

        $lost = ['state' => 'failed', 'reason' => 'not_found'];
        if ($stored !== null) self::change($stored, self::ended($lost));
        return $lost;
    }

    /** Saves how this test ended, unless another tab did or a newer one runs. */
    private static function finish(?string $test, array $result): array
    {
        if ($result['reason'] === 'invalid_key') SiteStatus::forget();
        return self::change($test, self::ended($result)) ? $result : self::now();
    }

    private static function ended(array $result): string
    {
        return json_encode(['result' => $result + ['at' => time()]]);
    }

    private static function running(?string $id, ?int $order, int $seconds): string
    {
        return json_encode(['until' => time() + $seconds, 'mark' => bin2hex(random_bytes(8)), 'id' => $id, 'order' => $order]);
    }

    private static function isRunning(?string $stored): bool
    {
        return (json_decode((string) $stored, true)['until'] ?? 0) > time();
    }

    /** Not get_option(), which answers from a copy this request made before another changed it. */
    private static function stored(): ?string
    {
        global $wpdb;
        return $wpdb->get_var($wpdb->prepare("SELECT option_value FROM {$wpdb->options} WHERE option_name = %s", self::STATE));
    }

    /** One statement each, so of two requests that saw the same `$from` only one goes on. */
    private static function change(?string $from, string $to): bool
    {
        global $wpdb;
        if ($from === null) {
            $insert = "INSERT IGNORE INTO {$wpdb->options} (option_name, option_value, autoload) VALUES (%s, %s, 'no')";
            return $wpdb->query($wpdb->prepare($insert, self::STATE, $to)) === 1;
        }

        $update = "UPDATE {$wpdb->options} SET option_value = %s WHERE option_name = %s AND option_value = %s";
        return $wpdb->query($wpdb->prepare($update, $to, self::STATE, $from)) === 1;
    }

    /** Only an order made here, and never one that was paid. */
    public static function remove($id): void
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

    private static function removeLeftOvers(): void
    {
        foreach (wc_get_orders(['created_via' => self::VIA, 'limit' => 20, 'return' => 'ids']) as $id) self::remove($id);
    }

    private static function answer(callable $do): void
    {
        check_ajax_referer(self::START_ACTION);
        if (!current_user_can('manage_options')) wp_send_json(['state' => 'failed', 'reason' => 'not_allowed'], 403);

        wp_send_json($do());
    }
}
