<?php
// Pieces of HTML the Agent payments screen and its notices share.

namespace D3\Dna;

final class AdminHtml
{
    public static function pageUrl(array $query = []): string
    {
        return add_query_arg($query, admin_url('admin.php?page=' . Admin::PAGE));
    }

    public static function link($address, $label): string
    {
        return $address === null ? '' : '<a href="' . esc_url($address) . '">' . esc_html($label) . '</a>';
    }

    public static function dollars($amount): string
    {
        return '$' . number_format((float) $amount, 2);
    }

    public static function connectButton($label, $disabled = false, $class = ''): void
    {
        Admin::openForm(Connect::START_ACTION);
        $attributes = 'class="button button-primary ' . esc_attr($class) . '"' . ($disabled ? ' disabled' : '');
        echo "<p><button type=\"submit\" $attributes>" . esc_html($label) . '</button></p></form>';
    }
}
