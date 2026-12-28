<?php
// Pieces of HTML the Agent payments screen and its notices share.

namespace D3\Dna;

final class AdminHtml
{
    public static function link($address, $label): string
    {
        return $address === null ? '' : '<a href="' . esc_url($address) . '">' . esc_html($label) . '</a>';
    }

    public static function dollars($amount): string
    {
        return '$' . number_format((float) $amount, 2);
    }

    public static function openForm($action): void
    {
        echo '<form method="post" action="' . esc_url(admin_url('admin-post.php')) . '"><input type="hidden" name="action" value="' . esc_attr($action) . '">';
        wp_nonce_field($action, '_wpnonce', false);
    }
}
