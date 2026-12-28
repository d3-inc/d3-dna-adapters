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

    /** A long address or hash, which on a phone breaks in half and not one character short. */
    public static function halved(string $text): string
    {
        return implode('<wbr>', array_map('esc_html', str_split($text, (int) ceil(strlen($text) / 2))));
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
