<?php
// A line in WooCommerce > Settings > Payments, where sellers look first, that opens Agent payments.

namespace D3\Dna;

final class PaymentsEntry extends \WC_Payment_Gateway
{
    public function __construct()
    {
        $this->id = 'd3_dna_agents';
        $this->method_title = 'AI agents (DNA)';
        $this->method_description = 'Let AI agents buy from your shop. They pay in USDC, and people keep your normal checkout.';
        $this->enabled = 'no';
    }

    /**
     * On woocommerce_admin_field_payment_gateways, which WooCommerce fires only to list
     * them for that screen: registered as a payment method, people could be offered it.
     * Not once connected: WooCommerce would then warn that people can't see it in the
     * checkout, and offer to disable it, which it can't.
     */
    public static function add(): void
    {
        if (!SetupReminder::isDue()) return;

        $registry = WC()->payment_gateways();
        foreach ($registry->payment_gateways as $gateway) {
            if ($gateway instanceof self) return;
        }
        $registry->payment_gateways[] = new self();
    }

    public function is_available()
    {
        return false;
    }

    public function needs_setup()
    {
        return true;
    }

    public function is_account_connected(): bool
    {
        return false;
    }

    public function get_settings_url(): string
    {
        return AdminHtml::pageUrl();
    }
}
