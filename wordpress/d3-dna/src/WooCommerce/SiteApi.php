<?php
// The calls this shop makes to its own page in DNA: connecting, status and the checkout test.

namespace D3\Dna;

final class SiteApi
{
    const ERRORS = [
        'code_invalid', 'site_mismatch', 'not_allowed', 'rate_limited', 'invalid_key',
        'not_connected', 'not_confirmed', 'invalid_pay_url', 'not_found',
    ];

    /** DNA's answer, or one of ERRORS, 'unreachable', 'bad_answer' or 'dna_address' as text. */
    public static function call($method, $path, $body = null, $key = null, $timeout = 20)
    {
        $api = self::api();
        if ($api === null) return 'dna_address';

        $headers = ['accept' => 'application/json'];
        if ($body !== null) $headers['content-type'] = 'application/json';
        if ($key !== null) $headers['authorization'] = 'Bearer ' . $key;
        $response = wp_remote_request($api . '/v1/site-connect/' . $path, [
            'method' => $method,
            'timeout' => $timeout,
            'redirection' => 0,
            'limit_response_size' => 65536,
            'headers' => $headers,
            'body' => $body === null ? null : wp_json_encode($body),
        ]);
        if (is_wp_error($response)) return 'unreachable';

        $status = wp_remote_retrieve_response_code($response);
        $answer = json_decode(wp_remote_retrieve_body($response), true);
        if (is_array($answer) && ($status === 200 || $status === 202)) return $answer;

        $said = $answer['error']['code'] ?? null;
        if (in_array($said, self::ERRORS, true)) return $said;
        return $status >= 500 ? 'unreachable' : 'bad_answer';
    }

    /** The key to ask with. Null for one of another DNA, which only DNA_API_URL can name: this key is not for d3.com to see. */
    public static function key(): ?string
    {
        $settings = Runtime::settings();
        $key = $settings['api_key'];
        if ($key === null || $key === '') return null;

        $isSaved = !Runtime::isSetBySite('DNA_API_KEY');
        $from = Settings::get(Settings::KEY_FROM);
        $isOfAnotherDna = $from !== null && self::api() !== null && $from !== self::api();
        if ($isSaved && $isOfAnotherDna) return null;

        $isConnected = $isSaved && Runtime::setting('DNA_ENDPOINT') === Settings::get('DNA_ENDPOINT');
        $ours = $isConnected
            || Runtime::setting('DNA_API_URL') !== null
            || Runtime::hostOf($settings['endpoint']) === Runtime::hostOf(Protocol::DEFAULT_ENDPOINT);
        return $ours ? $key : null;
    }

    public static function dashboard(): ?string
    {
        return self::address('DNA_CONNECT_URL', 'https://dashboard.d3.com');
    }

    public static function api(): ?string
    {
        return self::address('DNA_API_URL', 'https://api.d3.com');
    }

    /** Whether DNA itself runs on this machine, in the clear. */
    public static function isLocal(): bool
    {
        return wp_parse_url((string) self::api(), PHP_URL_SCHEME) === 'http';
    }

    /** https, or http to this machine where `$local` allows it: a secret goes there. */
    public static function isSafeAddress($address, $local = true): bool
    {
        $parts = is_string($address) ? wp_parse_url($address) : false;
        $host = $parts['host'] ?? '';
        if ($host === '' || isset($parts['user'])) return false;

        $scheme = $parts['scheme'] ?? '';
        $isThisMachine = preg_match('/^(?:(?:.+\.)?localhost|127\.0\.0\.1|\[::1\])$/Di', $host) === 1;
        return $scheme === 'https' || ($local && $scheme === 'http' && $isThisMachine);
    }

    private static function address($name, $default): ?string
    {
        $address = rtrim(Runtime::setting($name) ?? $default, '/');
        return self::isSafeAddress($address) ? $address : null;
    }
}
