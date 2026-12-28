<?php
// WooCommerce > Agent payments: connect the shop to DNA, see that it works, test it.

namespace D3\Dna;

final class AgentPaymentsPage
{
    const KEY_ACTION = 'd3_dna_save_key';
    const DISCONNECT_ACTION = 'd3_dna_disconnect';
    const ASSETS = 'd3-dna-agent-payments';

    /** WordPress's name for this screen, or false where the user may not open it. */
    private static $screen = false;

    public static function register(): void
    {
        add_action('admin_menu', [self::class, 'addPage'], 55);
        add_action('admin_enqueue_scripts', [self::class, 'addStyle']);
        add_filter('plugin_action_links_' . plugin_basename(dirname(__DIR__, 2) . '/d3-dna.php'), [self::class, 'addLink']);
        add_filter('removable_query_args', [self::class, 'dropNews']);
        add_action('admin_post_' . Connect::START_ACTION, [self::class, 'handleConnect']);
        add_action('admin_post_' . Connect::RETURN_ACTION, [self::class, 'handleReturn']);
        add_action('admin_post_' . self::KEY_ACTION, [self::class, 'handleKey']);
        add_action('admin_post_' . self::DISCONNECT_ACTION, [self::class, 'handleDisconnect']);
    }

    public static function addPage(): void
    {
        self::$screen = add_submenu_page('woocommerce', 'Agent payments', 'Agent payments' . SetupReminder::menuMark(), 'manage_options', Admin::PAGE, [self::class, 'render']);
    }

    public static function addStyle($screen): void
    {
        $style = self::asset('agent-payments.css');
        if ($screen === self::$screen && $style !== null) wp_enqueue_style(self::ASSETS, $style, [], self::version());
    }

    /** An asset's address, or null where an update half done left the file out. */
    private static function asset($file): ?string
    {
        $plugin = dirname(__DIR__, 2);
        return is_file("$plugin/assets/$file") ? plugins_url("assets/$file", "$plugin/d3-dna.php") : null;
    }

    private static function version(): string
    {
        return explode(':', Runtime::DNA_ADAPTER)[1];
    }

    public static function addLink($links)
    {
        if (!current_user_can('manage_options')) return $links;

        $text = ShopSetup::hasKey() ? 'Settings' : 'Connect to DNA';
        return array_merge(['d3-dna' => sprintf('<a href="%s">%s</a>', esc_url(AdminHtml::pageUrl()), $text)], $links);
    }

    /** So a reload shows the shop as it is now, not the last result again. */
    public static function dropNews($args)
    {
        return self::asked('page') === Admin::PAGE ? array_merge($args, ['tested', 'connect', 'disconnected']) : $args;
    }

    public static function handleConnect(): void
    {
        self::allow(Connect::START_ACTION);
        $address = Connect::start();
        // Not wp_safe_redirect(): the dashboard is another site.
        if ($address !== '') wp_redirect($address);
        else wp_safe_redirect(AdminHtml::pageUrl());
        exit;
    }

    /** Redirects, so the code does not stay in the address bar. */
    public static function handleReturn(): void
    {
        $done = Connect::finish(wp_unslash($_GET));
        wp_safe_redirect(AdminHtml::pageUrl($done ? [] : ['connect' => Connect::error()]));
        exit;
    }

    public static function handleKey(): void
    {
        self::allow(self::KEY_ACTION);
        $problem = Connect::saveKey(wp_unslash($_POST['key'] ?? null));
        wp_safe_redirect(AdminHtml::pageUrl($problem === null ? [] : ['connect' => $problem]));
        exit;
    }

    public static function handleDisconnect(): void
    {
        self::allow(self::DISCONNECT_ACTION);
        Connect::disconnect();
        wp_safe_redirect(AdminHtml::pageUrl(['disconnected' => 1]));
        exit;
    }

    public static function render(): void
    {
        if (!current_user_can('manage_options')) return;

        echo '<div class="wrap d3-dna">';
        echo '<h1>Agent payments</h1><hr class="wp-header-end">';
        $failure = self::asked('connect');
        if ($failure !== '') AgentPaymentsNotices::connectFailure($failure);

        if (Connect::isUnderWay()) self::renderConnecting();
        else ShopSetup::hasKey() ? self::renderConnected() : self::renderStart();
        echo '</div>';
    }

    private static function renderConnecting(): void
    {
        AgentPaymentsNotices::show('info', 'Connecting this shop to DNA', 'This usually takes a few seconds. The page updates by itself.');
        self::watch('connection');
        self::renderCheckAgain();
    }

    private static function renderCheckAgain(): void
    {
        echo '<p><a class="button" href="' . esc_url(AdminHtml::pageUrl()) . '">Check again</a></p>';
    }

    /** Without the script, "Check again" does the same. */
    private static function watch($for): void
    {
        self::addScript('d3DnaWatch', [
            'url' => admin_url('admin-ajax.php'),
            'body' => ['action' => SetupWatch::ACTION, '_ajax_nonce' => wp_create_nonce(SetupWatch::ACTION), 'for' => $for],
            'every' => SetupWatch::EVERY_MS[$for],
        ]);
    }

    /** False where an update half done left the script out. */
    private static function addScript($variable, array $settings): bool
    {
        $script = self::asset('agent-payments.js');
        if ($script === null) return false;

        wp_enqueue_script(self::ASSETS, $script, [], self::version(), true);
        wp_add_inline_script(self::ASSETS, "var $variable = " . wp_json_encode($settings, JSON_HEX_TAG | JSON_UNESCAPED_SLASHES) . ';', 'before');
        return true;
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
        AdminHtml::connectButton('Connect to DNA', $problems !== [], 'button-hero');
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

        Admin::openForm(self::KEY_ACTION);
        echo '<p><label for="d3-dna-key">DNA key</label></p>';
        echo '<p><input type="password" id="d3-dna-key" name="key" class="regular-text" required autocomplete="off" spellcheck="false"';
        echo ' aria-describedby="d3-dna-key-help"></p>';
        $path = ShopSetup::payPath();
        $page = 'your order payment page' . ($path === null ? '' : ', <code>' . esc_html($path) . '</code>,');
        echo '<p class="description" id="d3-dna-key-help">Make one in DNA, and set up a payment rule for ' . $page . ' there too. ' . AdminHtml::link(SiteApi::dashboard(), 'Open DNA') . '</p>';
        echo '<p><button type="submit" class="button">Save key</button></p></form></details>';
    }

    private static function renderConnected(): void
    {
        $status = SiteStatus::read();
        $last = CheckoutTest::lastResult();
        $canTest = ShopSetup::isReady() && SiteStatus::limitToTest($status) !== null;
        $isGettingReady = SiteStatus::isGettingReady($status);
        if (self::asked('tested') !== '' && $last !== null && !$isGettingReady) {
            AgentPaymentsNotices::testResult($last);
        } else {
            AgentPaymentsNotices::status($status);
        }

        AgentPaymentsNotices::unfinished($status['unfinished'] ?? null);
        if (($status['ownership'] ?? null) === 'checking') self::watch('ownership');
        if ($isGettingReady) self::watch('key');

        if ($canTest) self::renderTest();
        AgentPaymentsTable::render($status, $last, $canTest);
        if ($isGettingReady || SiteStatus::isUnconfirmed($status) || ($status['ownership'] ?? null) !== 'confirmed') self::renderCheckAgain();

        Admin::renderServerDetails();
        self::renderDisconnect($status);
    }

    private static function renderTest(): void
    {
        $hasScript = self::addScript('d3DnaCheckoutTest', [
            'url' => admin_url('admin-ajax.php'),
            'nonce' => wp_create_nonce(CheckoutTest::START_ACTION),
            'start' => CheckoutTest::START_ACTION,
            'read' => CheckoutTest::READ_ACTION,
            'done' => AdminHtml::pageUrl(['tested' => 1]),
        ]);
        echo '<div class="card"><h2 class="title">Test my checkout</h2>';
        echo '<p class="description">DNA opens a temporary order as an agent would, reads the price and stops before paying.</p>';
        if (!$hasScript) {
            echo '<p>Part of the plugin is missing: reinstall it.</p></div>';
            return;
        }

        echo '<p><button type="button" class="button button-primary" id="d3-dna-test">Test my checkout</button> ';
        echo '<span id="d3-dna-testing" role="status"></span></p></div>';
    }

    private static function renderDisconnect(array $status): void
    {
        if (Runtime::isSetBySite('DNA_API_KEY')) {
            echo '<p class="description">The key is set in <code>wp-config.php</code> or on your server. To disconnect, remove <code>DNA_API_KEY</code> there.</p>';
            return;
        }

        echo '<details><summary>Disconnect from DNA</summary><p>This shop forgets its key, and agents can no longer pay. ';
        echo 'The rule and the key stay in DNA until you remove them there. ' . AdminHtml::link($status['rule']['url'] ?? SiteApi::dashboard(), 'Open DNA') . '</p>';
        Admin::openForm(self::DISCONNECT_ACTION);
        echo '<p><button type="submit" class="button">Disconnect</button></p></form></details>';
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
