<?php
// Gives an agent the files its user paid for, in the checkout session it bought them with.

namespace D3\Dna;

final class AgentDownloads
{
    const LINK_TYPE = 'download';

    /**
     * On rest_request_after_callbacks. The session's id is the only credential an
     * agent has, and WooCommerce already answers it with the order's page and key.
     * Reads only: WooCommerce keeps its answers to a POST, and these links must not be kept.
     */
    public static function addTo($response, $handler, $request)
    {
        if (!$response instanceof \WP_REST_Response || $response->get_status() !== 200) return $response;
        if ($request->get_method() !== 'GET' || preg_match(AgentHint::CHECKOUTS, $request->get_route()) !== 1) return $response;

        $data = $response->get_data();
        if (!is_array($data) || ($data['status'] ?? null) !== 'completed') return $response;

        $links = self::linksOf(wc_get_order((int) ($data['order']['id'] ?? 0)));
        if ($links === []) return $response;

        $data['links'] = array_merge(is_array($data['links'] ?? null) ? $data['links'] : [], $links);
        $response->set_data($data);
        return $response;
    }

    private static function linksOf($order): array
    {
        if (!$order instanceof \WC_Order || !$order->get_date_paid()) return [];
        // WooCommerce asks only a customer with an account to log in.
        if ($order->get_customer_id() && get_option('woocommerce_downloads_require_login') === 'yes') return [];

        $links = [];
        // None for an order refunded or cancelled since, whose session stays completed.
        foreach ($order->get_downloadable_items() as $file) {
            if (!self::isUsable($file, $order)) continue;

            $links[] = ['type' => self::LINK_TYPE, 'url' => $file['download_url'], 'title' => 'Download ' . wp_strip_all_tags((string) $file['download_name'])];
        }
        return $links;
    }

    /** WooCommerce's own link for this order, that still opens: other plugins can put theirs in the list. */
    private static function isUsable(array $file, \WC_Order $order): bool
    {
        $url = (string) ($file['download_url'] ?? '');
        wp_parse_str((string) wp_parse_url($url, PHP_URL_QUERY), $query);
        if (strpos($url, trailingslashit(home_url()) . '?') !== 0 || ($query['order'] ?? null) !== $order->get_order_key()) return false;
        if ((string) ($file['downloads_remaining'] ?? '') === '0') return false;

        $expires = $file['access_expires'] ?? null;
        // As WooCommerce has it: the last day counts.
        return !$expires || wc_string_to_datetime($expires)->getTimestamp() >= strtotime('midnight');
    }
}
