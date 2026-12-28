<?php
// The five calls DNA makes to a shop that sells its orders to agents, in UCP's
// checkout shape, under /wp-json/d3-dna/v1/ucp. PayLink.php decides; this is HTTP.

namespace D3\Dna;

final class SellerRoutes
{
    const SPACE = 'd3-dna/v1';
    const BASE = '/ucp';
    const UCP_VERSION = '2026-04-08';
    const HANDLER = 'com.d3.dna.stamp';
    const STATUS_AUTH = 'x-d3-status-auth';

    // A stamp we cannot check is no refusal: DNA has the buyer's money by then, and asks again on a 503.
    const ASK_AGAIN = 503;

    public static function register(): void
    {
        $session = '/checkout-sessions/(?P<id>[A-Za-z0-9_]{1,200})';
        // The others stay with the setting off: DNA may hold money for an order it sold before.
        if (WooCommerce::payLinksAreOn()) self::route('POST', '/checkout-sessions', 'create');
        self::route('GET', $session, 'read');
        self::route('POST', $session . '/complete', 'complete');
        self::route('POST', $session . '/cancel', 'cancel');
        self::route('GET', '/orders/(?P<id>[0-9]{1,18})', 'order');
    }

    private static function route($method, $path, $handler): void
    {
        register_rest_route(self::SPACE, self::BASE . $path, [
            'methods' => $method,
            'callback' => [self::class, $handler],
            // Public: pricing needs the order's key, and paying or reading an order needs DNA's signature.
            'permission_callback' => '__return_true',
        ]);
    }

    public static function create(\WP_REST_Request $request): \WP_REST_Response
    {
        $target = PayLink::target(self::onlyItem($request), Runtime::settings()['pay_link_path']);
        $cents = $target === null || !self::askedByOwnName() ? null : PayLink::price(wc_get_order($target['order']), $target['key']);
        $issuer = Stamp::issuer();
        if ($cents === null || $issuer === null || Stamp::keys($issuer) === []) {
            return self::error(200, 'not_payable', 'This order cannot be paid by an agent.');
        }

        $expires = time() + PaySession::PRICE_HOLDS_S;
        $id = PaySession::create($target['order'], $cents, $expires);
        return self::session($id, ['order' => $target['order'], 'cents' => $cents, 'expires' => $expires], 'ready_for_complete', 201);
    }

    /** The payment link asked for, or null unless it is the one thing asked for, once. */
    private static function onlyItem(\WP_REST_Request $request)
    {
        $lines = self::json($request)['line_items'] ?? null;
        $line = is_array($lines) && count($lines) === 1 ? reset($lines) : null;
        if (!is_array($line) || ($line['quantity'] ?? null) !== 1 || !is_array($line['item'] ?? null)) return null;

        return $line['item']['id'] ?? null;
    }

    public static function read(\WP_REST_Request $request): \WP_REST_Response
    {
        return self::withSession($request, function ($id, $session, $paid) {
            return self::session($id, $session, $paid ? 'completed' : 'ready_for_complete');
        });
    }

    public static function cancel(\WP_REST_Request $request): \WP_REST_Response
    {
        return self::withSession($request, function ($id, $session, $paid) {
            return self::session($id, $session, $paid ? 'completed' : 'canceled');
        });
    }

    public static function complete(\WP_REST_Request $request): \WP_REST_Response
    {
        $token = self::json($request)['payment']['instruments'][0]['credential']['token'] ?? null;
        $claims = Stamp::read($token, Stamp::PAID, self::hosts());
        if ($claims === null) return self::error(self::ASK_AGAIN, 'stamp_not_verified', 'The payment note could not be checked. Try again.');

        $id = $request->get_url_params()['id'];
        $result = PayLink::complete($claims, $id);
        if ($result === 'busy') return self::error(self::ASK_AGAIN, 'busy', 'The order is in use. Try again.');

        $session = PaySession::read($id, 0);
        if ($session === null) return self::error(200, 'not_found', 'No such session.', $result);

        return self::session($id, $session, $result);
    }

    public static function order(\WP_REST_Request $request): \WP_REST_Response
    {
        $claims = Stamp::read($request->get_header(self::STATUS_AUTH), Stamp::STATUS, self::hosts());
        $order = $claims === null ? null : wc_get_order((int) $request->get_url_params()['id']);
        if (!$order instanceof \WC_Order || !$order->get_date_paid() || $order->get_meta(PayLink::ORDER_META) !== $claims['order']) {
            return self::error(404, 'not_found', 'No such order.');
        }

        // What DNA sold is the payment of this order, which is done. Sending the goods is between the shop and its buyer.
        return self::answer(200, [
            'ucp' => self::envelope('success'),
            'id' => (string) $order->get_id(),
            'checkout_id' => $order->get_meta(PayLink::SESSION_META),
            'line_items' => [['id' => 'li_1', 'status' => 'fulfilled', 'quantity' => ['original' => 1, 'total' => 1, 'fulfilled' => 1]]],
        ]);
    }

    /** The names a stamp may be addressed to: the shop's own address, and the hosts its rules are for. */
    public static function hosts(): array
    {
        return array_values(array_unique(array_filter(array_merge([ShopSetup::host()], Runtime::siteHosts()))));
    }

    /** DNA addresses the stamp to the name it called, so an order is priced only where that stamp will check out. */
    private static function askedByOwnName(): bool
    {
        $asked = Runtime::decidedHost(strtolower(Runtime::requestHost($_SERVER)), Runtime::siteHosts());
        return in_array($asked, self::hosts(), true);
    }

    private static function withSession(\WP_REST_Request $request, callable $answer): \WP_REST_Response
    {
        $id = $request->get_url_params()['id'];
        $paid = PayLink::paidOrder($id) !== null;
        $session = PaySession::read($id, $paid ? 0 : time());
        return $session === null ? self::error(404, 'not_found', 'No such session.') : $answer($id, $session, $paid);
    }

    private static function session($id, array $session, $status, $http = 200): \WP_REST_Response
    {
        $order = wc_get_order($session['order']);
        $handler = ['id' => 'd3_stamp', 'version' => self::UCP_VERSION];
        if ($order instanceof \WC_Order) $handler['config'] = ['pay_once' => PayLink::purchase($order)];
        $body = [
            'ucp' => self::envelope('success') + ['payment_handlers' => [self::HANDLER => [$handler]]],
            'id' => $id,
            'status' => $status,
            'currency' => 'USD',
            'expires_at' => gmdate('Y-m-d\TH:i:s\Z', $session['expires']),
            'line_items' => [[
                'id' => 'li_1',
                'quantity' => 1,
                'item' => ['id' => (string) $session['order'], 'title' => 'Payment for order ' . $session['order'], 'price' => $session['cents']],
                'totals' => [['type' => 'total', 'amount' => $session['cents']]],
            ]],
            'totals' => [['type' => 'total', 'amount' => $session['cents']]],
            'links' => [],
        ];
        if ($status === 'completed') $body['order'] = ['id' => (string) $session['order']];

        return self::answer($http, $body);
    }

    private static function error($http, $code, $text, $status = null): \WP_REST_Response
    {
        $body = [
            'ucp' => self::envelope('error'),
            'messages' => [[
                'type' => 'error',
                'code' => $code,
                'content' => $text,
                'content_type' => 'plain',
                'severity' => $http === self::ASK_AGAIN ? 'recoverable' : 'unrecoverable',
            ]],
        ];
        return self::answer($http, $status === null ? $body : $body + ['status' => $status]);
    }

    private static function envelope($status): array
    {
        return ['version' => self::UCP_VERSION, 'status' => $status];
    }

    private static function answer($http, array $body): \WP_REST_Response
    {
        return new \WP_REST_Response($body, $http, ['Cache-Control' => 'no-store, private', 'X-LiteSpeed-Cache-Control' => 'no-cache']);
    }

    private static function json(\WP_REST_Request $request): array
    {
        $body = json_decode((string) $request->get_body(), true, 16);
        return is_array($body) ? $body : [];
    }
}
