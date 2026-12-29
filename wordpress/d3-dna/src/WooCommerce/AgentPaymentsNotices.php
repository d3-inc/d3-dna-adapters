<?php
// The notices on WooCommerce > Agent payments: what is wrong, and what to do about it.

namespace D3\Dna;

final class AgentPaymentsNotices
{
    const TEST_FAILURES = [
        'no_402' => ['Agents get no price', "Your shop answered, but didn't ask the agent to pay. If a page cache or another plugin answers your payment page, leave that page out of it, then test again."],
        'not_yet' => ['This shop may not be ready yet', 'After you connect, it can take a minute or two before every agent gets a price. Nothing was paid. Wait a minute, then test again.'],
        'too_slow' => ["An agent couldn't get a price", 'Your shop took longer than 4 seconds to answer. Nothing was paid. Try again, and if it keeps happening, ask your host for more PHP workers.'],
        'blocked' => ['Something blocked the agent', 'Your shop refused the request before DNA could ask for a price. Check your security plugin, firewall and host for a rule that blocks bots on the payment page.'],
        'shop_error' => ["Your shop's server had an error", 'It gave an error or no answer during the test. Nothing was paid. Test again, and if it keeps happening, ask your host.'],
        'unreachable' => ["DNA couldn't be reached", 'The test did not run. Nothing was paid. Try again in a minute.'],
        'price_mismatch' => ['The agent was asked for another price', "The price wasn't the total of the test order. Nothing was paid. Check for a plugin that changes order totals, then test again."],
        'unsteady' => ['Your checkout works for agents only some of the time', 'Some agents will get no price. The usual cause is a server that is too slow or has an error. Nothing was paid. Test again, and if it keeps happening, ask your host.'],
        'not_confirmed' => ["The test can't run yet", 'It needs a confirmed shop, a payment rule that is on, and a checkout agents can use.'],
        'rate_limited' => ['Too many tests', 'DNA allows a few tests an hour for each shop. Try again later.'],
        'invalid_pay_url' => ["DNA couldn't test this address", "The payment page must be on https, on this shop's own address. Check the site address in Settings > General."],
        'not_found' => ['The test ran out of time', 'No result came back. Nothing was paid. Try again.'],
        'invalid_key' => ["DNA doesn't accept this shop's key", 'The test did not run. Reload this page to see what to do.'],
    ];

    const CONNECT_FAILURES = [
        'state_invalid' => 'That connection was not started here, or it took more than an hour. Connect again.',
        'not_finished' => 'The connection stopped before it was done. Connect again.',
        'code_invalid' => 'The approval was used already or ran out of time. Connect again.',
        'site_mismatch' => 'The approval was for another site address. Connect again from this shop.',
        'not_allowed' => 'Your account may not connect this shop. Ask an administrator of this site and of your DNA organization.',
        'rate_limited' => 'Too many tries. Wait a few minutes, then connect again.',
        'unreachable' => "DNA couldn't be reached. Try again in a minute.",
        'bad_answer' => "DNA's answer was not one this shop can use, so nothing was saved. Try again.",
        'not_saved' => "The key couldn't be saved in WordPress's database. Try again.",
        'bad_key' => "That doesn't look like a DNA key. Copy it again from your DNA dashboard.",
    ];

    public static function connectFailure($code): void
    {
        self::show('error', "The shop wasn't connected", self::CONNECT_FAILURES[$code] ?? self::CONNECT_FAILURES['bad_answer']);
    }

    /** What is wrong on this site comes first: DNA can't tell, and its answer would mislead. */
    public static function status(array $status): void
    {
        self::show(...(self::onThisSite() ?? self::fromError($status['error'] ?? null) ?? self::fromStatus($status)));
    }

    /** Each of these gives show()'s arguments, or null when there is nothing to say. */
    private static function onThisSite(): ?array
    {
        $settings = Runtime::settings();
        if ($settings['endpoint'] === null) {
            return ['error', 'DNA is turned off', "Agents can't pay until <code>DNA_ENABLED</code> or <code>DNA_ENDPOINT</code> is changed in <code>wp-config.php</code> or on your server."];
        }

        if (!function_exists('curl_init')) {
            return ['error', "DNA can't run", "Install PHP's curl extension. Until then every page is served as if DNA could not be reached."];
        }

        if ($settings['pay_link_path'] === null && Runtime::isSetBySite('DNA_API_KEY') && ShopSetup::payPath() !== null) {
            $line = esc_html("define('DNA_PAY_LINK_PATH', '" . ShopSetup::payPath() . "');");
            return ['info', "Agent payments aren't set up", "This site has a DNA key, but doesn't let agents pay orders. To turn that on, add <code>$line</code> to <code>wp-config.php</code>, and a payment rule for that path in DNA. " . self::openDna()];
        }

        $problems = ShopSetup::problems();
        if ($problems !== []) return ['error', "Agents can't pay on this shop now", self::textOf($problems)];

        return ShopSetup::checkoutMoved() ? self::movedNotice() : null;
    }

    private static function movedNotice(): array
    {
        $path = esc_html((string) ShopSetup::payPath());
        $page = esc_html(ShopSetup::site()) . $path;
        $byHand = array_intersect_key([
            'DNA_PAY_LINK_PATH' => "Set <code>DNA_PAY_LINK_PATH</code> to <code>$path</code>",
            'DNA_HOSTS' => 'Add <code>' . esc_html((string) ShopSetup::host()) . '</code> to <code>DNA_HOSTS</code>',
        ], array_flip(array_intersect(ShopSetup::movedSettings(), Settings::overridden())));
        $fix = $byHand === []
            ? self::howToReplaceKey()
            : implode('. ', $byHand) . ' in <code>wp-config.php</code> or on your server, and check that your payment rule in DNA covers this address.';

        return ['error', "DNA isn't charging on your payment page", "The page is at <code>$page</code>, and this shop was set up for another address, so agents can't pay. $fix", $byHand === []];
    }

    private static function fromError(?string $error): ?array
    {
        switch ($error) {
            case null:
                return null;
            case 'dna_address':
                return ['error', "This shop can't reach DNA", self::textOf(['dna_address'])];
            case 'invalid_key':
                return ['error', self::TEST_FAILURES['invalid_key'][0], "It may have been removed in DNA. Agents can't pay until this is fixed. " . self::howToReplaceKey(), true];
            case 'not_connected':
                $next = Connect::problems() === [] ? 'Connect the shop to see it on this page.' : 'See it in DNA.';
                return ['info', 'This shop uses a key entered by hand', "DNA can't show its status here. $next " . self::openDna(), true];
            case 'other_dna':
                return ['info', 'This shop uses its own DNA address', 'To see its status here, set <code>DNA_API_URL</code> in <code>wp-config.php</code> to the API address of that DNA.'];
            default:
                return ['warning', "DNA couldn't be reached", 'Your shop still works as usual. The status will be back when DNA answers.'];
        }
    }

    private static function fromStatus(array $status): array
    {
        $site = esc_html(Admin::siteHost());
        $rule = $status['rule'];
        if ($status['ownership'] === 'taken') {
            return ['error', "Another DNA account already proved that $site is theirs", "Agents can't pay into this account. If that account is yours, connect the shop with it, or remove the site there first. " . self::openDna(), true];
        }

        if ($rule === null) {
            return ['error', 'This shop has no payment rule', "It was removed or turned off in DNA, so agents can't pay. Turn it on there, or connect again. " . self::openDna(), true];
        }

        if ($rule['overridden']) {
            $open = AdminHtml::link($rule['overriding_url'] ?? SiteApi::dashboard(), 'Open that rule');
            return ['error', 'Another rule in DNA answers agents first', "Agents that rule answers can't pay until you change it. $open"];
        }

        if ($rule['mode'] === 'dry-run' || $status['ownership'] === null) {
            return ['warning', "Agents can't pay yet", "The shop is connected, but payments aren't switched on for this DNA account. " . self::openDna()];
        }

        if ($status['ownership'] === 'checking') {
            return ['warning', 'Checking that this shop is yours', "This usually takes about a minute, and this page updates by itself. You can also leave it. Agents can't pay until the check finishes."];
        }

        if (SiteStatus::isGettingReady($status)) {
            return ['info', 'DNA is getting this shop ready', "The shop is connected. DNA usually needs a minute or two before agents can pay, and this page updates by itself. Then you can test your checkout."];
        }

        if (SiteStatus::isUnconfirmed($status)) {
            return ['warning', "DNA hasn't confirmed this shop's key yet", "This page has no answer from DNA about it, so it can't say whether agents can pay. Test your checkout to find out, or check again in a minute."];
        }

        return ['success', "Agents can pay on $site", $status['test_money'] ? 'This shop takes test money only.' : 'Payments go to your DNA wallet, in USDC.'];
    }

    private static function howToReplaceKey(): string
    {
        if (Runtime::isSetBySite('DNA_API_KEY')) return 'Replace <code>DNA_API_KEY</code> in <code>wp-config.php</code> or on your server.';

        return Connect::problems() === [] ? 'Connect the shop again.' : 'Disconnect below, then enter a new key by hand.';
    }

    private static function openDna(): string
    {
        return AdminHtml::link(SiteApi::dashboard(), 'Open DNA');
    }

    public static function testResult(array $last): void
    {
        if ($last['state'] === 'passed') {
            $price = $last['price_usd'] === null ? 'the right price' : AdminHtml::dollars($last['price_usd']);
            $asked = ($last['tries'] ?? 1) > 1
                ? "DNA opened a test order as an agent {$last['tries']} times and was asked for $price each time."
                : "DNA opened a test order as an agent and was asked for $price.";
            self::show('success', 'Your checkout works for agents', "$asked Nothing was paid, and the test order was removed.");
            return;
        }

        list($title, $text) = self::TEST_FAILURES[$last['reason']] ?? ["The test didn't finish", "DNA's answer was not one this shop knows. Nothing was paid. Try again."];
        if ($last['reason'] === 'unsteady' && isset($last['tries'], $last['passed_tries'])) $text = "{$last['passed_tries']} of {$last['tries']} tries worked. $text";
        self::show($last['reason'] === 'not_yet' ? 'info' : 'error', $title, esc_html($text));
    }

    /** Orders DNA was paid for that WooCommerce did not complete. Only said: what to do with one is the owner's to decide. */
    public static function unfinished(?array $unfinished): void
    {
        if ($unfinished === null) return;

        $items = array_map([self::class, 'unfinishedOrder'], $unfinished['orders']);
        $more = $unfinished['count'] - count($items);
        if ($more > 0) $items[] = ($items === [] ? '' : 'And ') . ($more === 1 ? '1 order' : "$more orders") . ($items === [] ? ', listed in DNA' : ' more, in DNA');
        $title = $unfinished['count'] === 1 ? "Money arrived for an order that didn't finish" : "Money arrived for {$unfinished['count']} orders that didn't finish";
        $advice = 'Check the payment in DNA before you complete or refund an order yourself: it may still finish, or be refunded. ' . self::openDna();
        self::show('warning', $title, '<ul class="ul-disc"><li>' . implode('</li><li>', $items) . "</li></ul>$advice");
    }

    private static function unfinishedOrder(array $paid): string
    {
        $order = PayLink::orderAt($paid['path'], Runtime::settings()['pay_link_path']);
        $where = $paid['path'] === '' ? '' : ' at <code>' . esc_html(substr($paid['path'], 0, 200)) . '</code>';
        $name = $order === null ? "An order this shop can't find$where" : AdminHtml::link($order->get_edit_order_url(), 'Order #' . $order->get_order_number());
        $amount = $paid['amount_usd'] === null ? '' : ', ' . AdminHtml::dollars($paid['amount_usd']);
        $when = $paid['paid_at'] === null ? '' : ', paid ' . esc_html(human_time_diff($paid['paid_at'], time())) . ' ago';
        $status = $order === null ? '' : '. WooCommerce shows it as ' . esc_html(wc_get_order_status_name($order->get_status()));
        $payment = $paid['transaction'] === null ? '' : '<br>Transaction <code>' . AdminHtml::halved($paid['transaction']) . '</code>';
        return "$name$amount$when$status.$payment";
    }

    public static function problems($title, array $problems): void
    {
        self::show('error', $title, self::textOf($problems));
    }

    private static function textOf(array $problems): string
    {
        $texts = [
            'plain_permalinks' => 'Payment links need readable addresses. Choose any structure other than Plain. ' . AdminHtml::link(admin_url('options-permalink.php'), 'Open permalink settings'),
            'agent_checkout_off' => 'AI shopping is off in WooCommerce, so agents can\'t place an order. ' . AdminHtml::link(admin_url('admin.php?page=wc-settings&tab=ai-tools&section=shopping'), 'Open AI shopping'),
            'guest_checkout_off' => 'Agents check out as guests, and guest checkout is off. ' . AdminHtml::link(admin_url('admin.php?page=wc-settings&tab=account'), 'Open account settings'),
            'currency' => 'Agents pay in US dollars. The shop\'s currency must be USD with 2 decimals. ' . AdminHtml::link(admin_url('admin.php?page=wc-settings'), 'Open currency settings'),
            'no_checkout_page' => 'WooCommerce has no checkout page. ' . AdminHtml::link(admin_url('admin.php?page=wc-settings&tab=advanced'), 'Choose one'),
            'no_salts' => 'WordPress has no secret keys of its own, so a DNA key can\'t be stored safely. Add them to <code>wp-config.php</code>. ' . AdminHtml::link('https://api.wordpress.org/secret-key/1.1/salt/', 'Get secret keys'),
            'admin_elsewhere' => 'WordPress is in a folder, or its admin has another address than the shop. Connecting isn\'t supported for that yet. You can still enter a key by hand.',
            'key_elsewhere' => 'DNA uses the <code>DNA_API_KEY</code> in <code>wp-config.php</code>. It is set there, but it is empty. Remove that line, then connect.',
            'dna_address' => '<code>DNA_CONNECT_URL</code> and <code>DNA_API_URL</code> must be https addresses.',
        ];
        $shown = array_values(array_intersect_key($texts, array_flip($problems)));
        return count($shown) === 1 ? $shown[0] : '<ul class="ul-disc"><li>' . implode('</li><li>', $shown) . '</li></ul>';
    }

    /** `$title` and `$html` are printed as they are: the caller escapes what comes from the shop or from DNA. */
    public static function show($type, $title, $html, $offersConnect = false): void
    {
        echo '<div class="notice notice-' . esc_attr($type) . '" role="' . ($type === 'error' ? 'alert' : 'status') . "\"><p><strong>$title</strong><br>$html</p>";
        if ($offersConnect && Connect::problems() === []) AdminHtml::connectButton('Connect again');
        echo '</div>';
    }
}
