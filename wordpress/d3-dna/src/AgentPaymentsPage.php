<?php
// WooCommerce > Agent payments: connect the shop to DNA, see that it works, test it.

namespace D3\Dna;

final class AgentPaymentsPage
{
    const CONNECT_ACTION = 'd3_dna_connect';
    const KEY_ACTION = 'd3_dna_save_key';
    const DISCONNECT_ACTION = 'd3_dna_disconnect';
    const LIMIT_MS = 4000;
    const CLOSE_MS = 3000;
    const ASSETS = 'd3-dna-agent-payments';

    /** WordPress's name for this screen, or false where the user may not open it. */
    private static $screen = false;

    public static function register(): void
    {
        add_action('admin_menu', [self::class, 'addPage'], 55);
        add_action('admin_enqueue_scripts', [self::class, 'addStyle']);
        add_filter('plugin_action_links_' . plugin_basename(dirname(__DIR__) . '/d3-dna.php'), [self::class, 'addLink']);
        add_filter('removable_query_args', [self::class, 'dropNews']);
        add_action('admin_post_' . self::CONNECT_ACTION, [self::class, 'handleConnect']);
        add_action('admin_post_' . self::KEY_ACTION, [self::class, 'handleKey']);
        add_action('admin_post_' . self::DISCONNECT_ACTION, [self::class, 'handleDisconnect']);
    }

    public static function addPage(): void
    {
        self::$screen = add_submenu_page('woocommerce', 'Agent payments', 'Agent payments', 'manage_options', Admin::PAGE, [self::class, 'render']);
    }

    public static function addStyle($screen): void
    {
        $style = self::asset('agent-payments.css');
        if ($screen === self::$screen && $style !== null) wp_enqueue_style(self::ASSETS, $style, [], self::version());
    }

    /** An asset's address, or null where an update half done left the file out. */
    private static function asset($file): ?string
    {
        $plugin = dirname(__DIR__);
        return is_file("$plugin/assets/$file") ? plugins_url("assets/$file", "$plugin/d3-dna.php") : null;
    }

    private static function version(): string
    {
        return explode(':', Runtime::DNA_ADAPTER)[1];
    }

    public static function addLink($links)
    {
        if (!current_user_can('manage_options')) return $links;

        $text = self::hasKey() ? 'Settings' : 'Set up';
        return array_merge(['d3-dna' => sprintf('<a href="%s">%s</a>', esc_url(self::url()), $text)], $links);
    }

    /** So a reload shows the shop as it is now, not the last result again. */
    public static function dropNews($args)
    {
        return self::asked('page') === Admin::PAGE ? array_merge($args, ['tested', 'connect', 'disconnected']) : $args;
    }

    private static function hasKey(): bool
    {
        return (string) Runtime::settings()['api_key'] !== '';
    }

    public static function url(array $query = []): string
    {
        return add_query_arg($query, admin_url('admin.php?page=' . Admin::PAGE));
    }

    public static function handleConnect(): void
    {
        self::allow(self::CONNECT_ACTION);
        $address = Connect::start();
        // Not wp_safe_redirect(): the dashboard is another site.
        if ($address !== '') wp_redirect($address);
        else wp_safe_redirect(self::url());
        exit;
    }

    public static function handleKey(): void
    {
        self::allow(self::KEY_ACTION);
        $problem = Connect::saveKey(wp_unslash($_POST['key'] ?? null));
        wp_safe_redirect(self::url($problem === null ? [] : ['connect' => $problem]));
        exit;
    }

    public static function handleDisconnect(): void
    {
        self::allow(self::DISCONNECT_ACTION);
        Connect::disconnect();
        wp_safe_redirect(self::url(['disconnected' => 1]));
        exit;
    }

    public static function render(): void
    {
        if (!current_user_can('manage_options')) return;

        echo '<div class="wrap d3-dna">';
        echo '<h1>Agent payments</h1><hr class="wp-header-end">';
        $failure = self::asked('connect');
        if ($failure !== '') AgentPaymentsNotices::connectFailure($failure);

        self::hasKey() ? self::renderConnected() : self::renderStart();
        echo '</div>';
    }

    private static function renderStart(): void
    {
        if (self::asked('disconnected') !== '') {
            AgentPaymentsNotices::show('info', 'Disconnected from DNA', "Agents can't pay on this shop now. Its rule and key are still in DNA until you remove them there. " . AdminHtml::link(SiteApi::dashboard(), 'Open DNA'));
        } elseif (Settings::unreadable()) {
            AgentPaymentsNotices::show('warning', "The saved key can't be read", "WordPress's secret keys changed since it was saved. Connect again.");
        }

        $problems = Connect::problems();
        if ($problems !== []) AgentPaymentsNotices::problems("This shop can't connect yet", $problems);

        echo '<div class="card"><p><strong>Let AI agents buy from your shop. They pay in USDC, and WooCommerce completes the order.</strong></p>';
        echo '<ol><li>Sign in to DNA.</li><li>Set the most an agent can pay for one order, and approve.</li><li>DNA checks that the shop is yours.</li></ol>';
        self::connectButton('Connect to DNA', $problems !== [], 'button-hero');
        echo '<p class="description">No DNA account? You can create one on the next page. Shoppers keep your normal checkout.</p></div>';
        self::renderKeyForm();
        Admin::renderServerDetails();
    }

    private static function renderKeyForm(): void
    {
        echo '<details><summary>Already have a key? Enter it by hand</summary>';
        if (!Settings::canSave()) {
            echo '<p>Add it to <code>wp-config.php</code>, above the line that requires <code>wp-settings.php</code>:</p><pre>' . esc_html(Admin::configLines()) . '</pre></details>';
            return;
        }

        if (Runtime::isSetBySite('DNA_API_KEY')) {
            echo '<p>Set it as <code>DNA_API_KEY</code> in <code>wp-config.php</code>, or remove that line and reload this page.</p></details>';
            return;
        }

        AdminHtml::openForm(self::KEY_ACTION);
        echo '<p><label for="d3-dna-key">DNA key</label></p>';
        echo '<p><input type="password" id="d3-dna-key" name="key" class="regular-text" required autocomplete="off" spellcheck="false"';
        echo ' aria-describedby="d3-dna-key-help"></p>';
        $path = Connect::payPath();
        $page = 'your order payment page' . ($path === null ? '' : ', <code>' . esc_html($path) . '</code>,');
        echo '<p class="description" id="d3-dna-key-help">Make one in DNA, and set up a payment rule for ' . $page . ' there too. ' . AdminHtml::link(SiteApi::dashboard(), 'Open DNA') . '</p>';
        echo '<p><button type="submit" class="button">Save key</button></p></form></details>';
    }

    private static function renderConnected(): void
    {
        $status = SiteStatus::read();
        $last = CheckoutTest::lastResult();
        $limit = Connect::isReady() ? SiteStatus::limitToTest($status) : null;
        if (self::asked('tested') !== '' && $last !== null) AgentPaymentsNotices::test($last);
        else AgentPaymentsNotices::status($status);

        if (($status['ownership'] ?? null) === 'checking') {
            self::renderRows([self::connectionRow($status, 'Done'), self::ruleRow($status), self::ownershipRow($status)]);
        } else {
            if ($limit !== null) self::renderTest();
            $rows = [self::connectionRow($status, 'Working')];
            if (!isset($status['error'])) array_push($rows, self::ownershipRow($status), self::payoutRow($status), self::limitRow($status));
            if ($limit !== null || $last !== null) $rows[] = self::speedRow($last);
            self::renderRows($rows);
        }
        if (($status['ownership'] ?? null) !== 'confirmed') echo '<p><a class="button" href="' . esc_url(self::url()) . '">Check again</a></p>';

        Admin::renderServerDetails();
        self::renderDisconnect($status);
    }

    private static function renderTest(): void
    {
        $script = self::asset('agent-payments.js');
        echo '<div class="card"><h2 class="title">Test my checkout</h2>';
        echo '<p class="description">DNA opens a temporary order as an agent would, reads the price and stops before paying.</p>';
        if ($script === null) {
            echo '<p>Part of the plugin is missing: reinstall it.</p></div>';
            return;
        }

        echo '<p><button type="button" class="button button-primary" id="d3-dna-test">Test my checkout</button> ';
        echo '<span id="d3-dna-testing" role="status"></span></p></div>';
        $settings = wp_json_encode([
            'url' => admin_url('admin-ajax.php'),
            'nonce' => wp_create_nonce(CheckoutTest::START_ACTION),
            'start' => CheckoutTest::START_ACTION,
            'read' => CheckoutTest::READ_ACTION,
            'done' => self::url(['tested' => 1]),
        ], JSON_HEX_TAG | JSON_UNESCAPED_SLASHES);
        wp_enqueue_script(self::ASSETS, $script, [], self::version(), true);
        wp_add_inline_script(self::ASSETS, "var d3DnaCheckoutTest = $settings;", 'before');
    }

    private static function renderRows(array $rows): void
    {
        echo '<table class="widefat"><tbody>';
        foreach ($rows as list($label, $text, $note, $state, $tone)) {
            echo '<tr><th scope="row">' . esc_html($label) . '</th><td>' . $text . ($note === '' ? '' : '<p class="description">' . $note . '</p>') . '</td>';
            echo '<td class="d3-dna-state d3-dna-' . esc_attr($tone) . '">' . esc_html($state) . '</td></tr>';
        }
        echo '</tbody></table>';
    }

    private static function connectionRow(array $status, $done): array
    {
        $error = $status['error'] ?? null;
        if ($error !== null) {
            $states = ['invalid_key' => ['Refused', 'bad'], 'not_connected' => ['By hand', 'good'], 'other_dna' => ['By hand', 'good']];
            list($state, $tone) = $states[$error] ?? ['Unknown', 'warn'];
            return ['Connection', 'This shop has a DNA key', '', $state, $tone];
        }

        $name = $status['organization'];
        return ['Connection', $name === '' ? 'Connected to DNA' : 'Connected to your ' . esc_html($name) . ' organization', '', $done, 'good'];
    }

    private static function ruleRow(array $status): array
    {
        $rule = $status['rule'];
        return $rule === null
            ? ['Checkout rule', 'None', '', 'Missing', 'bad']
            : ['Checkout rule', 'Orders up to ' . AdminHtml::dollars($rule['limit_usd']), '', 'Done', 'good'];
    }

    private static function ownershipRow(array $status): array
    {
        $site = esc_html(Admin::siteHost());
        $checked = $status['checked_at'];
        switch ($status['ownership']) {
            case 'confirmed':
                return ['Shop ownership', "Confirmed for $site", '', 'Confirmed', 'good'];
            case 'taken':
                return ['Shop ownership', 'Proved by another DNA account', '', 'Taken', 'bad'];
            case 'checking':
                $ago = $checked === null ? '' : 'Last checked ' . esc_html(human_time_diff($checked, time())) . ' ago';
                return ['Shop ownership', 'DNA is asking your shop to confirm its key', $ago, 'Checking', 'warn'];
            default:
                return ['Shop ownership', 'DNA checks this once a payment rule is on', '', 'Not started', 'warn'];
        }
    }

    private static function payoutRow(array $status): array
    {
        $payout = $status['payout'];
        if ($payout === null) return ['Payout wallet', "DNA didn't give its details. Try again in a minute.", '', 'Unknown', 'warn'];

        $token = $status['test_money'] ? 'test USDC' : 'USDC';
        $balance = $payout['balance_usd'] === null ? '' : 'Balance ' . AdminHtml::dollars($payout['balance_usd']) . " in $token";
        // On a phone it breaks in half, not one character short.
        $address = implode('<wbr>', array_map('esc_html', str_split($payout['address'], (int) ceil(strlen($payout['address']) / 2))));
        return ['Payout wallet', "<code>$address</code>", $balance, 'Ready', 'good'];
    }

    private static function limitRow(array $status): array
    {
        $rule = $status['rule'];
        if ($rule === null) return ['Order limit', 'No payment rule', '', 'Off', 'bad'];

        $text = 'Up to ' . AdminHtml::dollars($rule['limit_usd']) . ' for one order ' . AdminHtml::link($rule['url'], 'Change in DNA');
        if ($rule['mode'] !== 'enforce' || $status['ownership'] !== 'confirmed' || !Connect::isReady()) return ['Order limit', $text, '', 'Not in use', 'warn'];
        return $rule['overridden'] ? ['Order limit', $text, '', 'Not for all agents', 'warn'] : ['Order limit', $text, '', 'On', 'good'];
    }

    private static function speedRow(?array $last): array
    {
        $note = 'The limit is 4 seconds. A slower shop makes agents try again.';
        $ms = $last['ms'] ?? null;
        if (($last['reason'] ?? null) === 'too_slow') return ['Shop speed', 'More than 4 seconds in the last test', $note, 'Too slow', 'bad'];
        if ($ms === null) return ['Shop speed', 'Test your checkout to measure it', $note, 'Not tested', 'warn'];

        $text = number_format($ms / 1000, 1) . ' seconds in the last test';
        if ($ms > self::LIMIT_MS) return ['Shop speed', $text, $note, 'Too slow', 'bad'];
        return ['Shop speed', $text, $note, $ms > self::CLOSE_MS ? 'Close to limit' : 'Good', $ms > self::CLOSE_MS ? 'warn' : 'good'];
    }

    private static function renderDisconnect(array $status): void
    {
        if (Runtime::isSetBySite('DNA_API_KEY')) {
            echo '<p class="description">The key is set in <code>wp-config.php</code> or on your server. To disconnect, remove <code>DNA_API_KEY</code> there.</p>';
            return;
        }

        echo '<details><summary>Disconnect from DNA</summary><p>This shop forgets its key, and agents can no longer pay. ';
        echo 'The rule and the key stay in DNA until you remove them there. ' . AdminHtml::link($status['rule']['url'] ?? SiteApi::dashboard(), 'Open DNA') . '</p>';
        AdminHtml::openForm(self::DISCONNECT_ACTION);
        echo '<p><button type="submit" class="button">Disconnect</button></p></form></details>';
    }

    public static function connectButton($label, $disabled = false, $class = ''): void
    {
        AdminHtml::openForm(self::CONNECT_ACTION);
        $attributes = 'class="button button-primary ' . $class . '"' . ($disabled ? ' disabled' : '');
        echo "<p><button type=\"submit\" $attributes>" . esc_html($label) . '</button></p></form>';
    }

    private static function asked($name): string
    {
        return is_string($_GET[$name] ?? null) ? sanitize_key($_GET[$name]) : '';
    }

    private static function allow($action): void
    {
        if (!current_user_can('manage_options')) wp_die('', 403);
        check_admin_referer($action);
    }
}
