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
}
