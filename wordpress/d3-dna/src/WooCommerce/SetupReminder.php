<?php
// Shows the owner of a shop that is not connected yet where to connect it.

namespace D3\Dna;

final class SetupReminder
{
    public static function register(): void
    {
        add_action('admin_init', [self::class, 'openOnce']);
        add_action('admin_notices', [self::class, 'show']);
        add_action('woocommerce_admin_field_payment_gateways', [PaymentsEntry::class, 'add']);
    }

    /** The first screen after a single activation is the setup. */
    public static function openOnce(): void
    {
        // The browser's own next page, not a call some other screen makes meanwhile.
        if (wp_doing_ajax() || ($GLOBALS['pagenow'] ?? '') === 'admin-post.php') return;
        if ((int) get_transient(WooCommerce::ACTIVATED) !== get_current_user_id() || get_current_user_id() === 0) return;

        delete_transient(WooCommerce::ACTIVATED);
        if (is_network_admin() || !self::isDue()) return;

        wp_safe_redirect(AdminHtml::pageUrl());
        exit;
    }

    public static function show(): void
    {
        if (!self::isDue() || !self::isShownOn(get_current_screen())) return;

        echo '<div class="notice notice-info"><p><strong>Let AI agents buy from your shop</strong><br>';
        echo "DNA by D3 is on, but this shop isn't connected yet, so agents can't pay.</p>";
        echo '<p><a class="button button-primary" href="' . esc_url(AdminHtml::pageUrl()) . '">Connect to DNA</a></p></div>';
    }

    /** What stands behind "Agent payments" in the menu. */
    public static function menuMark(): string
    {
        return self::isDue() ? ' <span class="awaiting-mod" aria-hidden="true">1</span><span class="screen-reader-text">Not connected yet</span>' : '';
    }

    /** Whether this user can still connect the shop, and has not. */
    public static function isDue(): bool
    {
        return current_user_can('manage_options') && !ShopSetup::hasKey();
    }

    private static function isShownOn($screen): bool
    {
        if (!$screen instanceof \WP_Screen || strpos($screen->id, '_page_' . Admin::PAGE) !== false) return false;

        return $screen->id === 'plugins' || $screen->parent_base === 'woocommerce' || in_array($screen->id, wc_get_screen_ids(), true);
    }
}
