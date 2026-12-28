<?php
// The signed notes DNA sends a shop: "this order is paid" (dna-stamp+jwt) and
// "I am DNA, asking about this order" (dna-status+jwt). One that does not check
// out is null, whatever is wrong with it.

namespace D3\Dna;

final class Stamp
{
    const PAID = 'dna-stamp+jwt';
    const STATUS = 'dna-status+jwt';

    // DNA signs at most 2048 characters.
    const TOKEN_MAX_BYTES = 4096;
    const CLOCK_SLACK_S = 60;

    const KEYS_KEPT_S = 3600;
    const KEYS_TIMEOUT_S = 4;
    // An unknown key id asks again, and anyone can send one: this bounds how often that reaches DNA.
    const ASK_AGAIN_S = 60;
    const ASK_AGAIN_EMPTY_S = 10;

    // DNA may hold money for an order when its shop disconnects. A price lasts 15 minutes, and its session an hour more.
    const LAST = 'd3_dna_last_connection';
    const LAST_KEPT_S = 4500;

    /** The claims of a token addressed to this shop, checked against DNA's published keys. */
    public static function read($token, $typ, array $hosts): ?array
    {
        $now = self::issuer();
        $claims = $now === null ? null : self::readFrom($now, $token, $typ, $hosts);
        foreach (self::lastConnections() as $last) {
            $claims = $claims ?? self::readFrom($last['issuer'], $token, $typ, array_merge($hosts, $last['hosts']));
        }

        return $claims;
    }

    private static function lastConnections(): array
    {
        return array_values(array_filter((array) get_option(self::LAST, []), function ($last) {
            return is_array($last) && ($last['until'] ?? 0) > time();
        }));
    }

    private static function readFrom($issuer, $token, $typ, array $hosts): ?array
    {
        $kid = self::keyIdOf($token);
        if ($kid === null) return null;

        $keys = self::keys($issuer);
        if (!isset($keys[$kid])) $keys = self::keys($issuer, true);

        return self::verify($token, $keys, ['typ' => $typ, 'iss' => $issuer, 'hosts' => $hosts, 'now' => time()]);
    }

    /** The claims, or null. `$want` is typ, iss, hosts (the names this shop answers to) and now. */
    public static function verify($token, array $keys, array $want): ?array
    {
        $kid = self::keyIdOf($token);
        if ($kid === null) return null;

        list($head, $body, $tail) = explode('.', $token);
        $header = self::jsonPart($head);
        if (($header['alg'] ?? null) !== 'EdDSA' || ($header['typ'] ?? null) !== $want['typ']) return null;

        $key = isset($keys[$kid]) ? self::unbase64($keys[$kid]) : '';
        $signature = self::unbase64($tail);
        // sodium throws on any other length.
        if (strlen($key) !== SODIUM_CRYPTO_SIGN_PUBLICKEYBYTES || strlen($signature) !== SODIUM_CRYPTO_SIGN_BYTES) return null;
        if (!sodium_crypto_sign_verify_detached($signature, $head . '.' . $body, $key)) return null;

        $claims = self::jsonPart($body);
        return self::fits($claims, $want) ? $claims : null;
    }

    private static function fits(array $claims, array $want): bool
    {
        $iat = $claims['iat'] ?? null;
        $exp = $claims['exp'] ?? null;
        if (!is_int($iat) || !is_int($exp)) return false;
        if ($iat > $want['now'] + self::CLOCK_SLACK_S || $exp < $want['now'] - self::CLOCK_SLACK_S) return false;
        if (($claims['iss'] ?? null) !== $want['iss'] || !in_array($claims['aud'] ?? null, $want['hosts'], true)) return false;
        if (!is_string($claims['order'] ?? null) || $claims['order'] === '') return false;

        return $want['typ'] !== self::PAID
            || (($claims['funds'] ?? null) === 'taken' && in_array($claims['host'] ?? null, $want['hosts'], true));
    }

    private static function keyIdOf($token): ?string
    {
        if (!is_string($token) || strlen($token) > self::TOKEN_MAX_BYTES || substr_count($token, '.') !== 2) return null;

        $kid = self::jsonPart(explode('.', $token)[0])['kid'] ?? null;
        return is_string($kid) && $kid !== '' ? $kid : null;
    }

    private static function jsonPart($part): array
    {
        $value = json_decode(self::unbase64($part), true, 8);
        return is_array($value) ? $value : [];
    }

    private static function unbase64($text): string
    {
        return (string) base64_decode(strtr((string) $text, '-_', '+/'), true);
    }

    /** The DNA this shop is set up with: a note from any other one is not for it. */
    public static function issuer(): ?string
    {
        return self::issuerOf(Runtime::settings()['endpoint']);
    }

    /** Notes about orders sold until now still count, though nothing more is sold. */
    public static function keepLast(array $hosts): void
    {
        $issuer = self::issuer();
        if ($issuer === null) return;

        $ended = ['issuer' => $issuer, 'hosts' => $hosts, 'until' => time() + self::LAST_KEPT_S];
        update_option(self::LAST, array_merge(self::lastConnections(), [$ended]), false);
    }

    public static function issuerOf($endpoint): ?string
    {
        $host = Runtime::hostOf($endpoint);
        // Whoever could answer for its signing keys could mark any order paid.
        return $host !== null && strtolower((string) parse_url($endpoint, PHP_URL_SCHEME)) === 'https' ? 'https://' . $host : null;
    }

    /** DNA's public keys by id, kept for an hour. `$fresh` asks again for one that is not among them. */
    public static function keys($issuer, $fresh = false): array
    {
        $name = 'd3_dna_keys_' . md5($issuer);
        $kept = get_transient($name);
        if (!is_array($kept)) $kept = [];
        if ($kept !== [] && !$fresh) return $kept;
        if (get_transient($name . '_asked')) return $kept;

        set_transient($name . '_asked', 1, $kept === [] ? self::ASK_AGAIN_EMPTY_S : self::ASK_AGAIN_S);
        $answer = wp_remote_get($issuer . '/.well-known/d3-dna-keys.json', ['timeout' => self::KEYS_TIMEOUT_S, 'redirection' => 0]);
        $keys = wp_remote_retrieve_response_code($answer) === 200 ? self::keysIn(wp_remote_retrieve_body($answer)) : [];
        if ($keys === []) {
            Runtime::logEvery('signing keys', 60, "could not read DNA's signing keys, so no order can be marked paid until they are read");
            return $kept;
        }

        set_transient($name, $keys, self::KEYS_KEPT_S);
        return $keys;
    }

    /** The Ed25519 keys in DNA's published list, by id. */
    public static function keysIn($json): array
    {
        $list = json_decode((string) $json, true);
        $keys = [];
        foreach (is_array($list['keys'] ?? null) ? $list['keys'] : [] as $key) {
            if (!is_array($key) || ($key['kty'] ?? null) !== 'OKP' || ($key['crv'] ?? null) !== 'Ed25519') continue;
            if (is_string($key['kid'] ?? null) && is_string($key['x'] ?? null)) $keys[$key['kid']] = $key['x'];
        }

        return $keys;
    }

    /** A dollar amount as DNA signs it, `12.490000`, in cents; null for one with a part of a cent. */
    public static function centsOf($usd): ?int
    {
        if (!is_string($usd) || preg_match('/^([0-9]{1,12})(?:\.([0-9]{2})0{0,4})?$/D', $usd, $found) !== 1) return null;

        return (int) $found[1] * 100 + (int) ($found[2] ?? 0);
    }
}
