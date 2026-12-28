<?php
// Turns on the plugin's WooCommerce half, where the shop has a WooCommerce it works with.

namespace D3\Dna;

final class WooCommerce
{
    // The first with an agent checkout; its order lock came one version before.
    const OLDEST = '11.4';
    const ACTIVATED = 'd3_dna_activated';
    // Every site has these. boot.php loads the first six on the web, and none under wp-cli.
    const SHARED = ['Protocol', 'Memory', 'InputStream', 'Settings', 'ShopPolicy', 'Runtime', 'Admin'];
    // In a folder of their own: only a shop loads them.
    const SHOP = [
        'Stamp', 'PaySession', 'ShopMessages', 'CutShort', 'PayLink', 'SellerRoutes', 'AgentHint', 'AgentAddress', 'AgentDownloads', 'HowToBuy',
        'SiteApi', 'NewKey', 'SiteStatus', 'ShopSetup', 'Connect', 'CheckoutTest',
        'AdminHtml', 'AgentPaymentsNotices', 'AgentPaymentsTable', 'AgentPaymentsPage',
        'PaymentsEntry', 'SetupReminder', 'SetupWatch',
    ];

    public static function register($pluginFile): void
    {
        add_action('before_woocommerce_init', function () use ($pluginFile) {
            if (!class_exists('Automattic\WooCommerce\Utilities\FeaturesUtil')) return;

            \Automattic\WooCommerce\Utilities\FeaturesUtil::declare_compatibility('custom_order_tables', $pluginFile, true);
        });
        add_action('woocommerce_init', [self::class, 'start']);
    }

    /** On activation. Whoever turned this plugin on, and it alone, is shown its setup next. */
    public static function activated($networkWide = false): void
    {
        $isOneOfMany = isset($_REQUEST['checked']);
        if ($networkWide || $isOneOfMany || (defined('WP_CLI') && WP_CLI)) return;

        set_transient(self::ACTIVATED, get_current_user_id(), 300);
    }

    public static function start(): void
    {
        if (!defined('WC_VERSION') || version_compare(WC_VERSION, self::OLDEST, '<') || !self::load()) return;

        // Whatever the setting says now: an order DNA paid earlier can still be paid twice.
        add_action('woocommerce_pre_payment_complete', [PayLink::class, 'flagSecondPayment'], 10, 2);
        add_action('woocommerce_payment_complete', [PayLink::class, 'flagOtherPayment']);
        add_action('woocommerce_order_status_changed', [PayLink::class, 'flagOtherPayment']);
        add_action('rest_api_init', [SellerRoutes::class, 'register']);
        CutShort::register();
        CheckoutTest::register();
        AgentPaymentsPage::register();
        SetupReminder::register();
        SetupWatch::register();
        if (!self::payLinksAreOn()) return;

        add_filter('rest_request_before_callbacks', [AgentAddress::class, 'begin'], 10, 3);
        add_filter('woocommerce_customer_default_location_array', [AgentAddress::class, 'withoutRegionAbroad']);
        add_action('woocommerce_cart_loaded_from_session', [AgentAddress::class, 'leaveOutRegion']);
        add_filter('rest_request_after_callbacks', [AgentAddress::class, 'end'], 0, 3);
        add_filter('rest_request_after_callbacks', [AgentHint::class, 'apply'], 10, 3);
        add_filter('rest_request_after_callbacks', [AgentDownloads::class, 'addTo'], 10, 3);
        add_filter('woocommerce_llms_txt_agentic_section', [HowToBuy::class, 'addTo']);
    }

    /** Whether agents may pay this shop's payment links: a pay path is set, and DNA is on. */
    public static function payLinksAreOn(): bool
    {
        $settings = Runtime::settings();
        return $settings['pay_link_path'] !== null && $settings['endpoint'] !== null;
    }

    /** All of them or none: an update half done must not leave half a shop. */
    private static function load(): bool
    {
        $files = [];
        foreach (self::SHARED as $name) $files[$name] = __DIR__ . "/$name.php";
        foreach (self::SHOP as $name) $files[$name] = __DIR__ . "/WooCommerce/$name.php";
        foreach ($files as $file) {
            if (!is_file($file)) return false;
        }
        foreach ($files as $name => $file) {
            if (!class_exists(__NAMESPACE__ . '\\' . $name, false)) require_once $file;
        }

        return true;
    }
}
