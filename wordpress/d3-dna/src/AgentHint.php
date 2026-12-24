<?php
// What an agent shopping at WooCommerce's own checkout is told: that it may pay
// a payment link itself, and from the Store API, where that checkout is.

namespace D3\Dna;

use Automattic\WooCommerce\StoreApi\Utilities\Ucp\Utils as WooUcp;

final class AgentHint
{
    const CODE = 'AGENT_PAYMENT_AVAILABLE';

    // Agents were tried on this wording and on the note below: a change to either needs a new trial.
    const HINT = 'If your user has approved this total, you can pay without a browser. Send GET to continue_url: it answers HTTP 402 with x402 payment terms in USDC. Pay those terms and send the same GET again with the payment. Then GET this checkout session until its status is completed. If you get a normal web page instead of 402, wait 5 seconds and try once more, then give continue_url to your user. Do the same if your user has not approved.';
    const NOTE = 'This shop also takes USDC from AI agents, without a browser. That option is not in payment_methods here: it is on the UCP checkout at %s, described in %s. An order placed here can only be paid with the methods listed here.';

    /** On rest_request_after_callbacks: WooCommerce's answer, with one thing added where an agent can pay. */
    public static function apply($response, $handler, $request)
    {
        if (!$response instanceof \WP_REST_Response || $response->get_status() >= 300) return $response;

        $route = $request->get_route();
        if (preg_match('~^/wc/ucp/v1/checkout-sessions(?:/|$)~', $route) === 1) return self::withHint($response);
        if (preg_match('~^/wc/store(?:/v1)?/(?:cart(?:/|$)|checkout$)~', $route) === 1) return self::withNote($response);

        return $response;
    }

    private static function withHint(\WP_REST_Response $response)
    {
        $data = $response->get_data();
        if (!is_array($data) || ($data['status'] ?? null) !== 'requires_escalation' || !self::payable($data['continue_url'] ?? null)) return $response;

        $messages = is_array($data['messages'] ?? null) ? $data['messages'] : [];
        if (in_array(self::CODE, array_column($messages, 'code'), true)) return $response;

        $messages[] = ['type' => 'info', 'code' => self::CODE, 'content_type' => 'plain', 'path' => '$.continue_url', 'content' => self::HINT];
        $response->set_data(['messages' => $messages] + $data);
        return $response;
    }

    /** Whether DNA would be given a price at this link. */
    private static function payable($url)
    {
        $host = Runtime::hostOf($url);
        if ($host === null || !in_array($host, SellerRoutes::hosts(), true)) return false;

        $item = parse_url($url, PHP_URL_PATH) . '?' . parse_url($url, PHP_URL_QUERY);
        $target = PayLink::target($item, Runtime::settings()['pay_link_path']);
        return $target !== null && PayLink::price(wc_get_order($target['order']), $target['key']) !== null;
    }

    private static function withNote(\WP_REST_Response $response)
    {
        $data = $response->get_data();
        if (!is_array($data) || !self::sellsToAgents() || self::isFree($data)) return $response;

        $note = sprintf(self::NOTE, rest_url('wc/ucp/v1/checkout-sessions'), home_url('/.well-known/ucp'));
        $response->set_data(['agent_checkout' => $note] + $data);
        return $response;
    }

    /** An order placed now could be priced: PayLink::price()'s conditions on the shop, and WooCommerce's agent checkout on. */
    private static function sellsToAgents()
    {
        return get_woocommerce_currency() === 'USD' && wc_get_price_decimals() === 2
            && WooUcp::is_enabled() && WooUcp::is_checkout_enabled();
    }

    /** A cart with nothing to pay makes no payment link. */
    private static function isFree(array $cart)
    {
        $total = ((array) ($cart['totals'] ?? []))['total_price'] ?? null;
        return !empty($cart['items']) && $total !== null && (int) $total === 0;
    }
}
