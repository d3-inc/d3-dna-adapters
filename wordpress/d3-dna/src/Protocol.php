<?php
// The DNA wire contract for PHP, ported from @d3-inc/d3-dna-protocol. Pure
// functions only: Runtime.php does the request I/O. test/unit.php checks each
// against the package's own answers (openresty/test/parity.json), so the TS
// function named above each one is the spec.
//
// JSON objects are stdClass and JSON arrays are lists throughout, as
// json_decode($s, false) reads them: an assoc array cannot tell `{}` from `[]`.

namespace D3\Dna;

final class Protocol
{
    const ADAPTER_SET = 3;
    const FORWARDED_HEADER_SET = 2;
    const FORWARDS_ALL_SINCE = 2;
    const CARRIES_MCP_SINCE = 3;

    const FORWARDED_MAX_COOKIES = 256;
    const FORWARDED_MAX_NAMES = 128;
    const FORWARDED_VALUE_MAX_LENGTH = 2048;
    const FORWARDED_MAX_TOTAL_LENGTH = 16384;
    const MAX_DEBUG_HEADERS = 64;
    const MAX_DEBUG_HEADER_LENGTH = 2048;
    const MCP_BODY_MAX_BYTES = 1048576;
    const MCP_RESULT_MAX_BYTES = 4194304;
    const MCP_METHOD_MAX_LENGTH = 128;
    const MCP_NAME_MAX_LENGTH = 256;

    const DEFAULT_ENDPOINT = 'https://edge-api.d3.com/v1/decision';
    // Not the SDKs' 2 s: PHP opens a fresh TLS connection per request, and every page waits on it.
    const DEFAULT_TIMEOUT_MS = 5000;
    const DEFAULT_PAYMENT_TIMEOUT_MS = 15000;

    const PAY_SESSION_COOKIE = '__Host-d3pay';
    const PAY_SESSION_HEADER = 'd3pay-session';
    const PERSON_PASS_COOKIE = '__Host-d3person';
    const PERSON_PASS_HEADER = 'd3pay-person';
    const COOKIE_TOKEN_MAX = 4096;
    const VISITOR_ID_ZONE_COOKIE = '__Secure-d3visitor';
    const VISITOR_ID_HOST_COOKIE = '__Host-d3visitor';
    const PAY_HANDOFF_PARAM = 'd3pay_handoff';
    const MCP_DNA_KEY_HEADER = 'mcp-param-dna-key';
    const MCP_KEY_ARGUMENT = 'dna_account_key';
    const MCP_X402_META = 'x402/payment';
    const MCP_DNA_KEY_META = 'dna.d3.com/key';

    const NAMESPACE_MAX_COOKIES = 8;
    const NAMESPACE_MAX_TOTAL_LENGTH = 4096;
    const NAMESPACE_NAME_MAX_LENGTH = 256;

    const JSON_TYPE = 'application/json; charset=utf-8';

    const FORWARDED_HEADERS = [
        'signature', 'signature-input', 'signature-agent', 'user-agent', 'content-digest', 'accept',
        'sec-fetch-mode', 'sec-fetch-dest', 'upgrade-insecure-requests',
        'sec-ch-ua', 'sec-ch-ua-platform', 'sec-ch-ua-mobile', 'accept-language',
        'sec-purpose', 'x-purpose', 'purpose',
        'x-scitt-receipt', 'x-ans-status-token', 'dpop',
        'payment-signature', 'x-payment', 'payment-authorization',
    ];

    const HEADER_LENGTH_CAPS = [
        'x-scitt-receipt' => 1398104, 'x-ans-status-token' => 1398104, 'dpop' => 8192,
        'accept' => 256,
        'sec-fetch-mode' => 32, 'sec-fetch-dest' => 32, 'upgrade-insecure-requests' => 32,
        'sec-ch-ua' => 256, 'sec-ch-ua-platform' => 256, 'sec-ch-ua-mobile' => 256, 'accept-language' => 256,
        'payment-signature' => 4096, 'x-payment' => 4096, 'payment-authorization' => 4096,
        'd3pay-session' => self::COOKIE_TOKEN_MAX,
    ];

    const NEVER_FORWARDED_HEADERS = [
        'connection', 'transfer-encoding', 'content-length', 'host', 'authorization', 'proxy-authorization',
        'cookie', 'mcp-param-dna-key', 'x-vercel-oidc-token',
        'cf-access-jwt-assertion', 'cf-access-client-id', 'cf-access-client-secret',
    ];

    // Asks for nothing beyond what every call carries.
    const NO_VALUES = ['headers' => [], 'cookies' => []];

    const SECRET_WORD = '/auth|token|secret|key|session|cookie|passw|csrf|xsrf|jwt|credential|oidc|nonce/';

    // Secret-looking names whose value DNA itself verifies, or that hold no secret.
    const ALWAYS_SENT_HEADERS = ['payment-authorization', 'x-ans-status-token', 'idempotency-key', 'signature-key'];

    // Presenting one of these under its cap is a payment, and buys the payment budget.
    const PAYMENT_HEADER_CAPS = [
        'payment-signature' => 4096, 'x-payment' => 4096, 'payment-authorization' => 4096,
        'd3pay-session' => self::COOKIE_TOKEN_MAX,
    ];

    // payment-header.ts ORIGIN_STRIPPED_HEADERS: never to the origin.
    const ORIGIN_STRIPPED_HEADERS = [
        'payment-signature', 'x-payment', 'payment-authorization', 'd3pay-session', 'd3pay-person',
        'mcp-param-dna-key',
    ];

    // Only DNA's verdict may reach the site under these names, never a visitor's.
    const VERDICT_HEADERS = ['x-d3-tier', 'x-d3-identity'];

    // Appended to the origin's own; every other payment header replaces the origin's.
    const MERGED_HEADERS = ['access-control-expose-headers', 'set-cookie'];

    const SETTING_NAMES = [
        'api_key' => ['DNA_API_KEY', 'POLICY_ADAPTER_KEY', 'POLICY_SHARED_SECRET'],
        'endpoint' => ['DNA_ENDPOINT', 'POLICY_WORKER_URL'],
        'enabled' => ['DNA_ENABLED'],
        'fail_mode' => ['DNA_FAIL_MODE', 'FAIL_MODE'],
        'timeout_ms' => ['DNA_TIMEOUT_MS', 'POLICY_TIMEOUT_MS'],
        'payment_timeout_ms' => ['DNA_PAYMENT_TIMEOUT_MS', 'POLICY_PAYMENT_TIMEOUT_MS'],
        'debug' => ['DNA_DEBUG_LOG_RAW_PAYLOAD', 'DEBUG_LOG_RAW_PAYLOAD'],
        'exclude_headers' => ['DNA_EXCLUDE_HEADERS'],
        'exclude_cookies' => ['DNA_EXCLUDE_COOKIES'],
        'sample_rate' => ['DNA_SAMPLE_RATE'],
        'local_rules' => ['DNA_LOCAL_RULES'],
        'send_body' => ['DNA_SEND_BODY'],
        'send_headers' => ['DNA_SEND_HEADERS'],
        'send_cookies' => ['DNA_SEND_COOKIES'],
        'relay' => ['DNA_RELAY'],
        'relay_carry' => ['DNA_RELAY_CARRY'],
    ];

    public static function mcpKeyArgumentSchema()
    {
        return (object) [
            'type' => 'string',
            'description' => 'A DNA account key that pays for this call. Leave it out to be told how to pay.',
            'x-mcp-header' => 'Dna-Key',
        ];
    }

    // ── Small helpers ────────────────────────────────────────────────────────

    public static function startsWith($s, $prefix)
    {
        return strncmp($s, $prefix, strlen($prefix)) === 0;
    }

    public static function isRecord($v)
    {
        return $v instanceof \stdClass;
    }

    private static function stringOrNull($v)
    {
        return is_string($v) && $v !== '' ? $v : null;
    }

    // String.prototype.trim's whitespace in the ASCII range, which is all a header carries.
    public static function trim($s)
    {
        return trim($s, " \t\n\r\x0B\x0C");
    }

    public static function prop($record, $name)
    {
        return self::isRecord($record) && property_exists($record, $name) ? $record->{$name} : null;
    }

    public static function has($record, $name)
    {
        return self::isRecord($record) && property_exists($record, $name);
    }

    // ── JSON ─────────────────────────────────────────────────────────────────

    /** JSON as JSON.stringify writes it; a host's serialize_precision of 17 would write 0.1 as 0.10000000000000001. */
    public static function jsonEncode($value)
    {
        $previous = ini_get('serialize_precision');
        ini_set('serialize_precision', '-1');
        try {
            $out = json_encode($value, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);
        } finally {
            ini_set('serialize_precision', $previous);
        }

        return $out === false ? null : $out;
    }

    /** Objects as stdClass; null for anything that does not parse. A UTF-8 BOM is dropped, as TextDecoder drops it. */
    public static function jsonDecode($s)
    {
        if (!is_string($s)) return null;

        if (strncmp($s, "\xEF\xBB\xBF", 3) === 0) $s = substr($s, 3);
        $parsed = json_decode($s, false, 512);
        return json_last_error() === JSON_ERROR_NONE ? $parsed : null;
    }

    // ── Settings (adapter-settings.ts) ───────────────────────────────────────

    /** parseExclusionList: names, trimmed, blanks and repeats dropped, never capped. */
    public static function parseExclusionList($raw, $lowercase)
    {
        $names = [];
        $seen = [];
        foreach (explode(',', (string) $raw) as $part) {
            $name = self::trim($part);
            if ($lowercase) $name = strtolower($name);
            if ($name !== '' && !isset($seen[$name])) {
                $seen[$name] = true;
                $names[] = $name;
            }
        }

        return $names;
    }

    /** dnaEndpoint: DNA_ENABLED=false, an empty endpoint, or no DNA_API_KEY is off. */
    public static function dnaEndpoint($endpoint, $hasDnaApiKey, $enabled)
    {
        if (self::isSwitchedOff($enabled)) return null;

        if ($endpoint !== null) return $endpoint === '' ? null : $endpoint;

        return $hasDnaApiKey ? self::DEFAULT_ENDPOINT : null;
    }

    private static function firstSetting(callable $lookup, array $names, $countsEmpty)
    {
        foreach ($names as $name) {
            $value = $lookup($name);
            if ($value !== null && ($countsEmpty || $value !== '')) return [$name, $value];
        }

        return [null, null];
    }

    private static function positiveNumber($raw, $fallback)
    {
        if ($raw === null || !is_numeric(self::trim($raw))) return $fallback;

        $n = (float) $raw;
        return $n > 0 && is_finite($n) ? $n : $fallback;
    }

    /** readAdapterSettings. `$lookup(name)` is a string or null. */
    public static function settings(callable $lookup)
    {
        $names = self::SETTING_NAMES;
        $read = function (array $list) use ($lookup) {
            return self::firstSetting($lookup, $list, false)[1];
        };
        $endpoint = self::firstSetting($lookup, $names['endpoint'], true)[1];
        list($keyName, $apiKey) = self::firstSetting($lookup, $names['api_key'], false);
        // A host's own DEBUG_LOG_RAW_PAYLOAD would forward every header to us, so that
        // generic name counts only on an install still using POLICY_WORKER_URL.
        $debugNames = $lookup('POLICY_WORKER_URL') !== null ? $names['debug'] : ['DNA_DEBUG_LOG_RAW_PAYLOAD'];

        return [
            'endpoint' => self::dnaEndpoint($endpoint, $keyName === 'DNA_API_KEY', $read($names['enabled'])),
            'api_key' => $apiKey,
            'fail_mode' => $read($names['fail_mode']) === 'closed' ? 'closed' : 'open',
            'timeout_ms' => self::positiveNumber($read($names['timeout_ms']), self::DEFAULT_TIMEOUT_MS),
            'payment_timeout_ms' => self::positiveNumber(
                $read($names['payment_timeout_ms']),
                self::DEFAULT_PAYMENT_TIMEOUT_MS
            ),
            'debug_log_raw_payload' => $read($debugNames) === 'true',
            'exclude' => [
                'headers' => self::parseExclusionList($read($names['exclude_headers']), true),
                'cookies' => self::parseExclusionList($read($names['exclude_cookies']), false),
            ],
            'sample_rate' => self::siteSampleRate($read($names['sample_rate'])),
            'local_rules' => !self::isSwitchedOff($read($names['local_rules'])),
            'send_body' => !self::isSwitchedOff($read($names['send_body'])),
            'relay' => !self::isSwitchedOff($read($names['relay'])),
            'relay_carry' => $read($names['relay_carry']) === 'true',
            'send_values' => [
                'headers' => self::parseExclusionList($read($names['send_headers']), true),
                'cookies' => self::parseExclusionList($read($names['send_cookies']), false),
            ],
            'chosen_by_site' => [
                'timeout_ms' => $read($names['timeout_ms']) !== null,
                'payment_timeout_ms' => $read($names['payment_timeout_ms']) !== null,
                'sample_rate' => $read($names['sample_rate']) !== null,
            ],
        ];
    }

    public static function isSwitchedOff($value)
    {
        return $value !== null && strtolower(self::trim($value)) === 'false';
    }

    /** sampleRate: 1/n, at most 1/1000; anything unusable sends every request, so a typo never drops traffic. */
    public static function siteSampleRate($raw)
    {
        $n = self::positiveNumber($raw, 0);
        return $n > 0 && $n <= 1 ? 1.0 / min((int) round(1 / $n), 1000) : 1.0;
    }

    /** exclusionOverflowWarning: what to tell a site whose list is longer than DNA is sent. */
    public static function exclusionOverflowWarning(array $exclude)
    {
        $lines = [];
        foreach (['headers' => 'header', 'cookies' => 'cookie'] as $kind => $one) {
            $n = count($exclude[$kind]);
            if ($n > self::FORWARDED_MAX_NAMES) {
                $lines[] = sprintf(
                    'DNA_EXCLUDE_%s lists %d names, past the %d DNA is sent: it reads any %s a request lacks as kept back, and skips the rules that check one',
                    strtoupper($kind),
                    $n,
                    self::FORWARDED_MAX_NAMES,
                    $one
                );
            }
        }

        return $lines === [] ? null : implode('; ', $lines);
    }

    // ── Cookies and our URL params (pay-session.ts, namespace.ts) ────────────

    /** Ours on a site. The lowercase letter keeps out our own apps' `__Host-d3_*` and `__Secure-d3-*`. */
    public static function isNamespaceCookie($name)
    {
        if (!is_string($name)) return false;

        if (self::startsWith($name, '__Host-d3')) {
            $next = substr($name, 9, 1);
        } elseif (self::startsWith($name, '__Secure-d3')) {
            $next = substr($name, 11, 1);
        } else {
            return false;
        }

        return $next !== false && $next >= 'a' && $next <= 'z' && strlen($next) === 1;
    }

    public static function isNamespaceParam($name)
    {
        return is_string($name) && self::startsWith($name, 'd3pay_');
    }

    private static function isReservedCookie($name)
    {
        return in_array(
            $name,
            [self::PAY_SESSION_COOKIE, self::PERSON_PASS_COOKIE, self::VISITOR_ID_ZONE_COOKIE, self::VISITOR_ID_HOST_COOKIE],
            true
        );
    }

    private static function cookieName($pair)
    {
        $eq = strpos($pair, '=');
        return self::trim($eq === false ? $pair : substr($pair, 0, $eq));
    }

    /** cookiesOf: every cookie as [name, value], in order. */
    public static function cookiesOf($header)
    {
        $out = [];
        if ($header === null || $header === '') return $out;

        foreach (explode(';', $header) as $pair) {
            $eq = strpos($pair, '=');
            if ($eq === false) continue;

            $name = self::cookieName($pair);
            if ($name !== '') $out[] = [$name, self::trim(substr($pair, $eq + 1))];
        }

        return $out;
    }

    public static function readCookie($header, $name)
    {
        if ($header === null || $header === '') return null;

        foreach (explode(';', $header) as $pair) {
            $eq = strpos($pair, '=');
            if ($eq !== false && self::cookieName($pair) === $name) return self::trim(substr($pair, $eq + 1));
        }

        return null;
    }

    /** stripOwnCookies: by name as read, never a prefix, so `__Host-d3person =x` goes too. Null when nothing is left. */
    public static function stripOwnCookies($header)
    {
        return self::cookieHeaderWithout($header, [self::class, 'isNamespaceCookie']);
    }

    /** The Cookie header without each cookie whose name `$drops`, the rest as sent; null when nothing is left. */
    public static function cookieHeaderWithout($header, callable $drops)
    {
        $kept = [];
        foreach (explode(';', $header) as $pair) {
            $trimmed = self::trim($pair);
            if ($trimmed !== '' && !$drops(self::cookieName($trimmed))) $kept[] = $trimmed;
        }

        return $kept === [] ? null : implode('; ', $kept);
    }

    public static function holdsOwnCookie($header)
    {
        foreach (explode(';', (string) $header) as $pair) {
            if (self::isNamespaceCookie(self::cookieName(self::trim($pair)))) return true;
        }

        return false;
    }

    // URLSearchParams' decoding: `+` is a space, then percent escapes.
    private static function unescape($s)
    {
        return rawurldecode(str_replace('+', ' ', $s));
    }

    /** splitHandoffToken: a 22-char id, a dot, a 43-char signature, base64url both. */
    private static function isHandoffToken($token)
    {
        return preg_match('/^[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/D', $token) === 1;
    }

    /** handoffFromUrl, from the query string: the first d3pay_handoff, if well formed. */
    public static function handoffFromQuery($query)
    {
        if ($query === null || $query === '') return null;

        foreach (explode('&', $query) as $pair) {
            $eq = strpos($pair, '=');
            $name = $eq === false ? $pair : substr($pair, 0, $eq);
            if (self::unescape($name) === self::PAY_HANDOFF_PARAM) {
                $value = self::unescape($eq === false ? '' : substr($pair, $eq + 1));
                return self::isHandoffToken($value) ? $value : null;
            }
        }

        return null;
    }

    /** stripPayParams: the URL without our params; the rest keep their order and escapes. */
    public static function stripPayParams($url)
    {
        return self::queryWithout($url, function ($written) {
            return self::isNamespaceParam(self::unescape($written));
        });
    }

    /** The URL without each parameter whose name, as the query writes it, `$drops`. */
    public static function queryWithout($url, callable $drops)
    {
        $query = strpos($url, '?');
        if ($query === false) return $url;

        $kept = [];
        foreach (explode('&', substr($url, $query + 1)) as $pair) {
            if (!$drops(explode('=', $pair, 2)[0])) $kept[] = $pair;
        }

        return $kept === [] ? substr($url, 0, $query) : substr($url, 0, $query + 1) . implode('&', $kept);
    }

    // ── Forwarding (forward-all.ts, extract.ts) ──────────────────────────────

    /** Header pairs as fetch's Headers iterates them: lowercase, sorted, repeats joined. */
    public static function headerEntries(array $raw)
    {
        $byName = [];
        foreach ($raw as $name => $value) {
            $lower = strtolower((string) $name);
            if (is_array($value)) $value = implode($lower === 'cookie' ? '; ' : ', ', $value);
            $byName[$lower] = isset($byName[$lower])
                ? $byName[$lower] . ($lower === 'cookie' ? '; ' : ', ') . $value
                : (string) $value;
        }
        ksort($byName, SORT_STRING);

        $out = [];
        foreach ($byName as $name => $value) $out[] = [(string) $name, $value];
        return $out;
    }

    public static function lookup(array $entries)
    {
        $byName = [];
        foreach ($entries as $entry) $byName[$entry[0]] = $entry[1];
        return $byName;
    }

    private static function drop(array &$out, array $candidate)
    {
        if ($candidate['kind'] === 'header') {
            $out['droppedHeaders'][] = $candidate['name'];
        } else {
            $out['droppedCookies'][] = $candidate['name'];
        }
    }

    /** withinTotal: each over-long value goes, then the longest until the rest fit, ties in arrival order. */
    private static function withinTotal(array $pooled, array &$out)
    {
        $fitting = [];
        foreach ($pooled as $candidate) {
            if (strlen($candidate['value']) > self::FORWARDED_VALUE_MAX_LENGTH) {
                self::drop($out, $candidate);
            } else {
                $fitting[] = $candidate;
            }
        }

        $size = function ($c) {
            return strlen($c['name']) + strlen($c['value']);
        };
        $total = 0;
        foreach ($fitting as $c) $total += $size($c);
        if ($total <= self::FORWARDED_MAX_TOTAL_LENGTH) return $fitting;

        $order = array_keys($fitting);
        // usort is not stable before PHP 8, so the index breaks ties.
        usort($order, function ($a, $b) use ($fitting, $size) {
            $sa = $size($fitting[$a]);
            $sb = $size($fitting[$b]);
            return $sa !== $sb ? $sb - $sa : $a - $b;
        });

        $dropped = [];
        foreach ($order as $i) {
            if ($total <= self::FORWARDED_MAX_TOTAL_LENGTH) break;

            $dropped[$i] = true;
            $total -= $size($fitting[$i]);
            self::drop($out, $fitting[$i]);
        }

        $kept = [];
        foreach ($fitting as $i => $c) {
            if (!isset($dropped[$i])) $kept[] = $c;
        }

        return $kept;
    }

    private static function withListedDrops(array $out)
    {
        $held = array_map([self::class, 'listable'], $out['held']);
        $out['held'] = [
            'headers' => array_slice($held['headers'], 0, self::FORWARDED_MAX_NAMES),
            'cookies' => array_slice($held['cookies'], 0, self::FORWARDED_MAX_NAMES),
        ];
        $out['droppedUnlisted'] = [
            'headers' => count($out['droppedHeaders']) > self::FORWARDED_MAX_NAMES || count($held['headers']) > self::FORWARDED_MAX_NAMES,
            'cookies' => count($out['droppedCookies']) > self::FORWARDED_MAX_NAMES || count($held['cookies']) > self::FORWARDED_MAX_NAMES,
        ];
        $out['droppedHeaders'] = array_slice($out['droppedHeaders'], 0, self::FORWARDED_MAX_NAMES);
        $out['droppedCookies'] = array_slice($out['droppedCookies'], 0, self::FORWARDED_MAX_NAMES);
        return $out;
    }

    /** The endpoint reads no longer name, and no rule can hold one, so it goes unnamed without a flag. */
    private static function listable(array $names)
    {
        return array_values(array_filter($names, function ($name) {
            return strlen($name) <= self::NAMESPACE_NAME_MAX_LENGTH;
        }));
    }

    /** isHeldHeader: a lowercase name that reads like a credential, whose value stays at the site until asked for by name. */
    public static function isHeldHeader($name)
    {
        return preg_match(self::SECRET_WORD, $name) === 1 && !self::startsWith($name, 'sec-')
            && !in_array($name, self::ALWAYS_SENT_HEADERS, true);
    }

    /**
     * keepOurs: ours ride outside the shared caps. The prefix is a label no browser
     * enforces, so the ones we set keep their place and the rest share a budget,
     * dropped unnamed past it: naming them would overflow droppedCookies.
     */
    private static function keepOurs(array &$out, $name, $value, array &$budget)
    {
        if (self::isReservedCookie($name)) {
            if (strlen($value) > self::FORWARDED_VALUE_MAX_LENGTH) {
                $out['droppedCookies'][] = $name;
            } else {
                $out['cookies'][$name] = $value;
            }
            return;
        }

        if (strlen($name) > self::NAMESPACE_NAME_MAX_LENGTH || $budget['count'] >= self::NAMESPACE_MAX_COOKIES) return;

        $size = strlen($name) + strlen($value);
        if ($budget['length'] + $size > self::NAMESPACE_MAX_TOTAL_LENGTH) return;

        $budget['count']++;
        $budget['length'] += $size;
        $out['cookies'][$name] = $value;
    }

    /**
     * forwardAll: every header and cookie but the never-sent, the excluded and our two
     * cookies. A site's cookie, and a header that reads like a credential, goes by name
     * alone in `held` unless `$send` names it. `headers` and `cookies` come back as
     * name => value arrays.
     */
    public static function forwardAll(array $entries, array $exclude, array $caps, array $send = self::NO_VALUES)
    {
        $excludedHeaders = array_flip($exclude['headers']);
        $excludedCookies = array_flip($exclude['cookies']);
        $never = array_flip(self::NEVER_FORWARDED_HEADERS);
        $out = ['headers' => [], 'cookies' => [], 'droppedHeaders' => [], 'droppedCookies' => [], 'held' => self::NO_VALUES];
        $pooled = [];

        foreach ($entries as $entry) {
            list($name, $value) = $entry;
            if (isset($never[$name]) || isset($excludedHeaders[$name])) continue;

            if (isset($caps[$name])) {
                if (strlen($value) > $caps[$name]) {
                    $out['droppedHeaders'][] = $name;
                } else {
                    $out['headers'][$name] = $value;
                }
            } elseif (self::isHeldHeader($name) && !in_array($name, $send['headers'], true)) {
                $out['held']['headers'][] = $name;
            } else {
                $pooled[] = ['kind' => 'header', 'name' => $name, 'value' => $value];
            }
        }

        // The first of a repeated name, as readCookie and most servers read it.
        $seen = [];
        $theirs = 0;
        $budget = ['count' => 0, 'length' => 0];
        $cookieHeader = self::lookup($entries)['cookie'] ?? null;
        foreach (self::cookiesOf($cookieHeader) as $cookie) {
            list($name, $value) = $cookie;
            if ($name === self::PAY_SESSION_COOKIE || $name === self::PERSON_PASS_COOKIE) continue;
            if (isset($excludedCookies[$name]) || isset($seen[$name])) continue;

            $seen[$name] = true;
            if (self::isNamespaceCookie($name)) {
                self::keepOurs($out, $name, $value, $budget);
            } elseif (!in_array($name, $send['cookies'], true)) {
                $out['held']['cookies'][] = $name;
            } elseif (++$theirs > self::FORWARDED_MAX_COOKIES) {
                $out['droppedCookies'][] = $name;
            } else {
                $pooled[] = ['kind' => 'cookie', 'name' => $name, 'value' => $value];
            }
        }

        foreach (self::withinTotal($pooled, $out) as $c) {
            if ($c['kind'] === 'header') {
                $out['headers'][$c['name']] = $c['value'];
            } else {
                $out['cookies'][$c['name']] = $c['value'];
            }
        }

        return self::withListedDrops($out);
    }

    /** Below revision 2: the fixed list, each header under its cap. */
    private static function allowlisted(array $byName)
    {
        $headers = [];
        $dropped = [];
        foreach (self::FORWARDED_HEADERS as $name) {
            if (!isset($byName[$name])) continue;

            $cap = self::HEADER_LENGTH_CAPS[$name] ?? null;
            if ($cap !== null && strlen($byName[$name]) > $cap) {
                $dropped[] = $name;
            } else {
                $headers[$name] = $byName[$name];
            }
        }

        return [
            'headers' => $headers,
            'cookies' => [],
            'droppedHeaders' => $dropped,
            'droppedCookies' => [],
            'held' => self::NO_VALUES,
            'droppedUnlisted' => ['headers' => false, 'cookies' => false],
        ];
    }

    /** withheldOf: the exclusions echoed, and each kind past its lists flagged. */
    public static function withheldOf(array $exclude, array $droppedUnlisted)
    {
        $unlisted = [
            'headers' => $droppedUnlisted['headers'] || count($exclude['headers']) > self::FORWARDED_MAX_NAMES,
            'cookies' => $droppedUnlisted['cookies'] || count($exclude['cookies']) > self::FORWARDED_MAX_NAMES,
        ];
        $out = [];
        if ($unlisted['headers'] || $unlisted['cookies']) $out['droppedUnlisted'] = $unlisted;
        if ($exclude['headers'] !== [] || $exclude['cookies'] !== []) {
            $out['excluded'] = [
                'headers' => array_slice($exclude['headers'], 0, self::FORWARDED_MAX_NAMES),
                'cookies' => array_slice($exclude['cookies'], 0, self::FORWARDED_MAX_NAMES),
            ];
        }

        return $out;
    }

    /** debugHeadersOf: for the request record alone, under DNA_DEBUG_LOG_RAW_PAYLOAD. */
    public static function debugHeadersOf(array $entries, array $excluded)
    {
        $keptBack = array_flip($excluded);
        $never = array_flip(self::NEVER_FORWARDED_HEADERS);
        $out = [];
        foreach ($entries as $entry) {
            if (count($out) === self::MAX_DEBUG_HEADERS) break;

            list($name, $value) = $entry;
            if (isset($never[$name]) || isset($keptBack[$name]) || self::isHeldHeader($name)) continue;

            if (strlen($value) <= self::MAX_DEBUG_HEADER_LENGTH) $out[$name] = $value;
        }

        return $out;
    }

    // ── Payment presence (payment-header.ts) ─────────────────────────────────

    /** hasPaymentHeader over the visitor's headers: presence under the cap, never a decode. */
    public static function hasPaymentHeader(array $byName)
    {
        foreach (self::PAYMENT_HEADER_CAPS as $name => $cap) {
            $value = $byName[$name] ?? null;
            if ($value !== null && $value !== '' && strlen($value) <= $cap) return true;
        }

        $session = self::readCookie($byName['cookie'] ?? null, self::PAY_SESSION_COOKIE);
        return $session !== null && $session !== '' && strlen($session) <= self::COOKIE_TOKEN_MAX;
    }

    /** edgeRequestPresentsPayment: on the request, or lifted from an MCP call onto the payload. */
    public static function presentsPayment(array $byName, $query, array $payloadHeaders)
    {
        return self::hasPaymentHeader($byName)
            || self::handoffFromQuery($query) !== null
            || self::hasPaymentHeader($payloadHeaders);
    }

    // ── MCP (mcp.ts) ─────────────────────────────────────────────────────────

    public static function isJsonType($contentType)
    {
        $semi = strpos((string) $contentType, ';');
        $kind = strtolower(self::trim($semi === false ? (string) $contentType : substr($contentType, 0, $semi)));
        return $kind === 'application/json' || substr($kind, -5) === '+json';
    }

    /** readJsonRpcRequest: one call in a JSON POST body, else null. `hasId` is false when the call has none. */
    public static function readJsonRpcRequest($method, $contentType, $body)
    {
        if ($method !== 'POST' || !self::isJsonType($contentType)) return null;
        if ($body === '' || strlen($body) > self::MCP_BODY_MAX_BYTES) return null;

        $parsed = self::jsonDecode($body);
        if (!self::isRecord($parsed) || self::prop($parsed, 'jsonrpc') !== '2.0' || !is_string(self::prop($parsed, 'method'))) {
            return null;
        }

        $hasId = self::has($parsed, 'id');
        $id = $hasId ? $parsed->id : null;
        if ($id !== null && !is_string($id) && !is_int($id) && !is_float($id)) return null;

        $params = self::prop($parsed, 'params');
        return [
            'hasId' => $hasId,
            'id' => $id,
            'method' => $parsed->method,
            'params' => self::isRecord($params) ? $params : null,
        ];
    }

    // A byte search, not a parse: a key hidden behind JSON escapes is the client hiding its own credential.
    // Each key as JSON spells it, and as PHP's encoder writes `/` (`\/`).
    private static function credentialNeedles()
    {
        $needles = [];
        foreach ([self::MCP_X402_META, self::MCP_DNA_KEY_META, self::MCP_KEY_ARGUMENT] as $key) {
            $quoted = '"' . $key . '"';
            $needles[] = $quoted;
            if (strpos($quoted, '/') !== false) $needles[] = str_replace('/', '\\/', $quoted);
        }

        return $needles;
    }

    private static function findQuoted($body, $needle)
    {
        return strpos($body, $needle) !== false;
    }

    public static function namesCredential($body)
    {
        foreach (self::credentialNeedles() as $needle) {
            if (self::findQuoted($body, $needle)) return true;
        }

        return false;
    }

    /** The first byte of a JSON body's first value, past a UTF-8 BOM and whitespace; null when there is none. */
    public static function firstValueByte($body)
    {
        return self::firstNonSpaceByte($body, strncmp($body, "\xEF\xBB\xBF", 3) === 0 ? 3 : 0);
    }

    /** The first byte past JSON whitespace, or null when there is none: for a body read in parts after its first. */
    public static function firstNonSpaceByte($body, $from = 0)
    {
        $skip = strspn($body, " \t\r\n", $from);
        return $from + $skip < strlen($body) ? $body[$from + $skip] : null;
    }

    public static function opensJson($byte)
    {
        return $byte === '{' || $byte === '[';
    }

    public static function startsAsJson($body)
    {
        return self::opensJson(self::firstValueByte($body));
    }

    /** Whether a call carries one of our credentials where liftMcpPayment takes it from. */
    private static function callCarriesCredential($call)
    {
        $params = self::prop($call, 'params');
        if (!self::isRecord($params)) return false;

        $meta = self::prop($params, '_meta');
        if (self::has($meta, self::MCP_X402_META) || self::has($meta, self::MCP_DNA_KEY_META)) return true;

        return self::prop($call, 'method') === 'tools/call'
            && self::has(self::prop($params, 'arguments'), self::MCP_KEY_ARGUMENT);
    }

    /** A JSON POST past the read cap whose bytes name a credential key: it cannot be stripped. */
    public static function oversizedCallNamesCredential($method, $contentType, $body)
    {
        if ($method !== 'POST' || !self::isJsonType($contentType) || strlen($body) <= self::MCP_BODY_MAX_BYTES) {
            return false;
        }

        return self::namesCredential($body);
    }

    /**
     * unreadCallNamesCredential: a body JSON-RPC at its top level, not read as one call
     * (a batch, another content type), whose calls carry a credential. One that will
     * not parse falls back to the byte search.
     */
    public static function unreadCallNamesCredential($rpc, $body)
    {
        if ($rpc !== null || $body === '' || !self::startsAsJson($body)) return false;

        $readable = strlen($body) <= self::MCP_BODY_MAX_BYTES;
        $parsed = $readable ? self::jsonDecode($body) : null;
        if ($parsed === null) {
            // PHP's objects refuse a key JSON.parse reads (one starting with \u0000), which could hide an
            // escaped credential from the byte search: the same body read as arrays still shows it.
            $arrays = $readable ? json_decode(strncmp($body, "\xEF\xBB\xBF", 3) === 0 ? substr($body, 3) : $body, true) : null;
            if (is_array($arrays)) return self::arraysCarryCredential($arrays);

            return self::findQuoted($body, '"jsonrpc"') && self::namesCredential($body);
        }

        foreach (is_array($parsed) ? $parsed : [$parsed] as $item) {
            // Present, whatever its value: `"jsonrpc": null` is still a call's shape, as `'jsonrpc' in item` reads it.
            if (self::isRecord($item) && self::has($item, 'jsonrpc') && self::callCarriesCredential($item)) {
                return true;
            }
        }

        return false;
    }

    /** callCarriesCredential over a body json_decode could read only as arrays: one call, or a batch of them. */
    private static function arraysCarryCredential(array $parsed)
    {
        $calls = $parsed !== [] && array_keys($parsed) === range(0, count($parsed) - 1) ? $parsed : [$parsed];
        foreach ($calls as $call) {
            if (!is_array($call) || !array_key_exists('jsonrpc', $call) || !is_array($call['params'] ?? null)) continue;

            $params = $call['params'];
            $meta = is_array($params['_meta'] ?? null) ? $params['_meta'] : [];
            if (array_key_exists(self::MCP_X402_META, $meta) || array_key_exists(self::MCP_DNA_KEY_META, $meta)) return true;

            $args = is_array($params['arguments'] ?? null) ? $params['arguments'] : [];
            if (($call['method'] ?? null) === 'tools/call' && array_key_exists(self::MCP_KEY_ARGUMENT, $args)) return true;
        }

        return false;
    }

    /** recordableName: no query, fragment or userinfo in what the record keeps. */
    public static function recordableName($name)
    {
        if ($name === null || $name === '') return null;

        $base = preg_split('/[?#]/', $name, 2)[0];
        if (preg_match('~^([A-Za-z][A-Za-z0-9+.\-]*://)[^/@]*@(.*)$~sD', $base, $m)) return $m[1] . $m[2];

        return $base;
    }

    private static function bounded($value, $max)
    {
        if (is_string($value) && $value !== '' && strlen($value) <= $max && preg_match('/^[\x20-\x7e]+$/D', $value)) {
            return $value;
        }

        return null;
    }

    private static function nameInCall(array $rpc)
    {
        $params = $rpc['params'];
        if ($params === null) return null;

        if ($rpc['method'] === 'resources/read') return self::recordableName(self::stringOrNull(self::prop($params, 'uri')));
        if ($rpc['method'] === 'tools/call' || $rpc['method'] === 'prompts/get') {
            return self::stringOrNull(self::prop($params, 'name'));
        }

        return null;
    }

    /** mcpFactsOf: the body when one call was read, the Mcp-* mirrors otherwise, never a mix. */
    public static function mcpFactsOf(callable $getHeader, $rpc, array $excluded)
    {
        $mirror = function ($name) use ($getHeader, $excluded) {
            return in_array($name, $excluded, true) ? null : $getHeader($name);
        };

        if ($rpc !== null) {
            $method = self::bounded($rpc['method'], self::MCP_METHOD_MAX_LENGTH);
            $tool = self::bounded(self::nameInCall($rpc), self::MCP_NAME_MAX_LENGTH);
        } else {
            $method = self::bounded($mirror('mcp-method'), self::MCP_METHOD_MAX_LENGTH);
            $tool = self::bounded(self::recordableName($mirror('mcp-name')), self::MCP_NAME_MAX_LENGTH);
        }

        if ($method === null && $tool === null) return null;

        $facts = [];
        if ($method !== null) $facts['method'] = $method;
        if ($tool !== null) $facts['tool'] = $tool;
        $facts['source'] = $rpc !== null ? 'body' : 'headers';
        return $facts;
    }

    /**
     * liftMcpPayment: the call's payment as the headers the worker reads, and the
     * body without it (null when unchanged). The third value is true for a call
     * that changed but will not encode again, such as one holding `1e999`, which
     * PHP reads as INF: it cannot be stripped, so it is refused like an unread one.
     */
    public static function liftMcpPayment(array $rpc)
    {
        $params = $rpc['params'];
        if ($params === null) return [[], null, false];

        $lifted = [];
        $meta = self::isRecord(self::prop($params, '_meta')) ? clone $params->_meta : null;
        $args = self::isRecord(self::prop($params, 'arguments')) ? clone $params->arguments : null;
        $changed = false;

        if ($meta !== null && property_exists($meta, self::MCP_X402_META)) {
            $payment = $meta->{self::MCP_X402_META};
            if (self::isRecord($payment)) {
                $encoded = self::jsonEncode($payment);
                if ($encoded === null) return [[], null, true];
                $lifted['payment-signature'] = base64_encode($encoded);
            }
            unset($meta->{self::MCP_X402_META});
            $changed = true;
        }

        if ($meta !== null && property_exists($meta, self::MCP_DNA_KEY_META)) {
            $key = self::stringOrNull($meta->{self::MCP_DNA_KEY_META});
            if ($key !== null) $lifted['payment-authorization'] = 'Payment ' . $key;
            unset($meta->{self::MCP_DNA_KEY_META});
            $changed = true;
        }

        if ($rpc['method'] === 'tools/call' && $args !== null && property_exists($args, self::MCP_KEY_ARGUMENT)) {
            $key = self::stringOrNull($args->{self::MCP_KEY_ARGUMENT});
            if ($key !== null && !isset($lifted['payment-authorization'])) {
                $lifted['payment-authorization'] = 'Payment ' . $key;
            }
            unset($args->{self::MCP_KEY_ARGUMENT});
            $changed = true;
        }

        if (!$changed) return [$lifted, null, false];

        $originParams = new \stdClass();
        foreach (get_object_vars($params) as $k => $v) {
            if ($k !== '_meta' && $k !== 'arguments') $originParams->{$k} = $v;
        }
        if ($args !== null) $originParams->arguments = $args;
        if ($meta !== null && get_object_vars($meta) !== []) $originParams->_meta = $meta;

        $call = (object) ['jsonrpc' => '2.0', 'method' => $rpc['method'], 'params' => $originParams];
        if ($rpc['hasId']) $call->id = $rpc['id'];
        $body = self::jsonEncode($call);
        return $body === null ? [[], null, true] : [$lifted, $body, false];
    }

    /**
     * mcpCarriageOf: everything revision 3 reads off a request. `$body` is null for
     * one too large to hold, whose credential search `$streamed` already holds.
     */
    public static function mcpCarriageOf($method, callable $getHeader, $body, array $excluded, $streamed = null)
    {
        $contentType = $getHeader('content-type');
        $rpc = $body !== null ? self::readJsonRpcRequest($method, $contentType, $body) : null;
        $facts = self::mcpFactsOf($getHeader, $rpc, $excluded);
        $lifted = [];
        $originBody = null;
        $unencodable = false;
        if ($rpc !== null) list($lifted, $originBody, $unencodable) = self::liftMcpPayment($rpc);

        $mirrored = self::stringOrNull($getHeader(self::MCP_DNA_KEY_HEADER));
        if ($mirrored !== null && !isset($lifted['payment-authorization'])) {
            $lifted['payment-authorization'] = 'Payment ' . $mirrored;
        }

        if ($streamed !== null) {
            $tooLarge = $streamed['too_large'] && $streamed['names_credential'];
            $notOneCall = !$tooLarge && $streamed['names_credential'] && $streamed['jsonrpc'];
        } else {
            $tooLarge = self::oversizedCallNamesCredential($method, $contentType, $body);
            $notOneCall = !$tooLarge && ($unencodable || self::unreadCallNamesCredential($rpc, $body));
        }

        return [
            'rpc' => $rpc,
            'facts' => $facts,
            'lifted' => $lifted,
            'origin_body' => $originBody,
            'unreadable_credential' => $tooLarge || $notOneCall,
            'unreadable_reason' => $tooLarge ? 'too-large' : ($notOneCall ? 'not-one-call' : null),
        ];
    }

    /** liftedPaymentToForward: a header the client sent wins over the body, family by family. */
    public static function liftedPaymentToForward(array $sent, array $lifted)
    {
        $out = [];
        foreach ([['payment-signature', 'x-payment'], ['payment-authorization']] as $family) {
            $sentOne = false;
            foreach ($family as $name) {
                if (isset($sent[$name])) $sentOne = true;
            }
            if ($sentOne) continue;

            foreach ($family as $name) {
                if (isset($lifted[$name])) $out[$name] = $lifted[$name];
            }
        }

        return $out;
    }

    // ── The payload (extractEdgeRequest) ─────────────────────────────────────

    /** ownCredentialHeaders: our two cookies as the headers DNA reads them from. */
    public static function ownCredentialHeaders($cookieHeader)
    {
        $headers = [];
        foreach ([[self::PAY_SESSION_COOKIE, self::PAY_SESSION_HEADER], [self::PERSON_PASS_COOKIE, self::PERSON_PASS_HEADER]] as $own) {
            $value = self::readCookie($cookieHeader, $own[0]);
            if ($value !== null && $value !== '' && strlen($value) <= self::COOKIE_TOKEN_MAX) $headers[$own[1]] = $value;
        }

        return $headers;
    }

    public static function contentDigest($body)
    {
        return 'sha-256=:' . base64_encode(hash('sha256', $body, true)) . ':';
    }

    /**
     * The decision payload, and the MCP carriage when revision 3 read one.
     * $req: method, url, host, ip, secure, timestamp, entries, and either `body`
     * (the bytes) or `streamed` (digest and credential search of a body too large
     * to hold), or `body_unavailable` when PHP consumed it (multipart). $opts['send']
     * names the values that go though they would otherwise stay at the site.
     */
    public static function extract(array $req, array $opts)
    {
        $revision = $opts['revision'];
        $exclude = $opts['exclude'];
        $byName = self::lookup($req['entries']);
        $forwardsAll = $revision >= self::FORWARDS_ALL_SINCE;
        $forwarded = $forwardsAll
            ? self::forwardAll($req['entries'], $exclude, self::HEADER_LENGTH_CAPS, $opts['send'] ?? self::NO_VALUES)
            : self::allowlisted($byName);
        $headers = $forwarded['headers'];
        $dropped = $forwarded['droppedHeaders'];

        foreach (self::ownCredentialHeaders($byName['cookie'] ?? null) as $name => $value) $headers[$name] = $value;

        // Overwritten whenever there is a body or a claimed digest: a forged one never passes through.
        $streamed = $req['streamed'] ?? null;
        $body = null;
        if (!empty($req['body_unavailable'])) {
            // Named, not just removed: unnamed, a signature over it reads as covering a header never sent.
            if (isset($headers['content-digest'])) {
                unset($headers['content-digest']);
                $dropped[] = 'content-digest';
            }
        } elseif ($streamed !== null) {
            $headers['content-digest'] = $streamed['digest'];
        } else {
            $body = $req['body'] ?? '';
            if ($body !== '' || isset($headers['content-digest'])) $headers['content-digest'] = self::contentDigest($body);
        }

        $mcp = null;
        if ($revision >= self::CARRIES_MCP_SINCE) {
            $getHeader = function ($name) use ($byName) {
                return $byName[$name] ?? null;
            };
            $mcp = self::mcpCarriageOf($req['method'], $getHeader, $body ?? '', $exclude['headers'], $streamed);
        }

        $lifted = self::liftedPaymentToForward($byName, $mcp !== null ? $mcp['lifted'] : []);
        foreach ($lifted as $name => $value) {
            // The site's exclusion binds a lifted credential as it binds the header.
            if (in_array($name, $exclude['headers'], true)) continue;

            $cap = self::HEADER_LENGTH_CAPS[$name] ?? null;
            if ($cap !== null && strlen($value) > $cap) {
                $dropped[] = $name;
            } else {
                $headers[$name] = $value;
            }
        }

        $payload = [
            'ip' => $req['ip'],
            'headerSet' => self::FORWARDED_HEADER_SET,
            'adapterSet' => $revision,
            'secure' => $req['secure'],
            'method' => $req['method'],
            'url' => $req['url'],
            'host' => $req['host'],
            'timestamp' => $req['timestamp'],
            'headers' => $headers,
        ];
        if ($payload['ip'] === null) unset($payload['ip']);
        if ($dropped !== []) $payload['droppedHeaders'] = array_slice($dropped, 0, self::FORWARDED_MAX_NAMES);
        if ($forwardsAll) {
            $payload['cookies'] = $forwarded['cookies'];
            $payload += self::withheldOf($exclude, $forwarded['droppedUnlisted']);
        }
        if ($forwarded['held'] !== self::NO_VALUES) $payload['held'] = $forwarded['held'];
        if ($forwarded['droppedCookies'] !== []) $payload['droppedCookies'] = $forwarded['droppedCookies'];
        if ($mcp !== null && $mcp['facts'] !== null) $payload['mcp'] = $mcp['facts'];
        if (!empty($opts['debug'])) $payload['debugHeaders'] = self::debugHeadersOf($req['entries'], $exclude['headers']);

        return [$payload, $mcp];
    }

    /**
     * The payload as the wire carries it. Header and cookie values are bytes, which
     * fetch's Headers reads as Latin-1, so each byte becomes the code point it names;
     * every name => value map becomes a JSON object even when empty.
     */
    public static function encodePayload(array $payload)
    {
        $wire = $payload;
        foreach (['headers', 'cookies', 'debugHeaders'] as $map) {
            if (!isset($wire[$map])) continue;

            $object = new \stdClass();
            foreach ($wire[$map] as $name => $value) {
                $object->{self::latin1ToUtf8((string) $name)} = self::latin1ToUtf8($value);
            }
            $wire[$map] = $object;
        }
        $wire['url'] = self::latin1ToUtf8($wire['url']);
        $wire['host'] = self::latin1ToUtf8($wire['host']);
        if (isset($wire['mcp'])) $wire['mcp'] = (object) $wire['mcp'];
        if (isset($wire['held'])) {
            $wire['held'] = array_map(function (array $names) {
                return array_map([self::class, 'latin1ToUtf8'], $names);
            }, $wire['held']);
        }
        foreach (['droppedUnlisted', 'excluded', 'held'] as $record) {
            if (isset($wire[$record])) $wire[$record] = (object) $wire[$record];
        }

        return self::jsonEncode((object) $wire);
    }

    public static function latin1ToUtf8($s)
    {
        if (!preg_match('/[\x80-\xff]/', $s)) return $s;

        return preg_replace_callback('/[\x80-\xff]/', function ($m) {
            $code = ord($m[0]);
            return chr(0xc0 | ($code >> 6)) . chr(0x80 | ($code & 0x3f));
        }, $s);
    }

    // ── Answers (payment-response.ts, edge-response.ts) ──────────────────────

    /** The last place before PHP's header table: a CR or LF through here is response splitting. Dropped, never escaped. */
    public static function headerSafe($name, $value)
    {
        if (!is_string($name) || !is_string($value)) return false;
        if (preg_match("/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/D", $name) !== 1) return false;

        return preg_match('/^[\x20-\x7e]{1,8192}$/D', $value) === 1;
    }

    /** headerSafePaymentHeaders: name => value, in the order the instruction lists them. */
    public static function headerSafePaymentHeaders($headers)
    {
        $safe = [];
        if (!self::isRecord($headers)) return $safe;

        foreach (get_object_vars($headers) as $name => $value) {
            if (self::headerSafe((string) $name, $value)) $safe[(string) $name] = $value;
        }

        return $safe;
    }

    const MAX_SET_COOKIES = 2;

    /** headerSafeSetCookies: the list's entries under the value rule, past the cap dropped. */
    public static function headerSafeSetCookies($cookies)
    {
        $safe = [];
        if (!is_array($cookies) || $cookies !== array_values($cookies)) return $safe;

        foreach ($cookies as $cookie) {
            if (count($safe) >= self::MAX_SET_COOKIES) break;
            if (self::headerSafe('set-cookie', $cookie)) $safe[] = $cookie;
        }

        return $safe;
    }

    /** Every Set-Cookie of an instruction, in order: the one in headers, then setCookies. */
    public static function paymentSetCookies($payment)
    {
        $cookies = [];
        foreach (self::headerSafePaymentHeaders(self::prop($payment, 'headers')) as $name => $value) {
            if (strtolower($name) === 'set-cookie') $cookies[] = $value;
        }

        return array_merge($cookies, self::headerSafeSetCookies(self::prop($payment, 'setCookies')));
    }

    public static function paymentEdgeMode($status)
    {
        if ($status === 402) return 'payment-required';
        if ($status >= 300 && $status <= 399) return 'payment-redirect';
        if ($status === 200) return 'payment-stub';

        return 'fail-closed';
    }

    /**
     * A built answer: headers as [name, value] pairs, later names winning, as a JS object literal spreads.
     * Set-Cookie rides apart, as a list: one header line each, where a pair would keep only the last.
     */
    private static function answer($status, $body, array $headers, $mode, array $setCookies = [])
    {
        $headers[] = ['x-d3-edge', $mode];
        $hasType = false;
        foreach ($headers as $pair) {
            if (strtolower($pair[0]) === 'content-type') $hasType = true;
        }

        return [
            'status' => $status, 'body' => $body, 'headers' => $headers, 'mode' => $mode, 'content_type' => $hasType,
            'set_cookies' => $setCookies,
        ];
    }

    private static function paymentHeaderPairs($payment)
    {
        $pairs = [];
        foreach (self::headerSafePaymentHeaders(self::prop($payment, 'headers')) as $name => $value) {
            if (strtolower($name) !== 'set-cookie') $pairs[] = [$name, $value];
        }

        return $pairs;
    }

    /** The MCP binding answers in band: a 200 with the result, whatever the status says. */
    private static function jsonRpcAnswer($payment, $mode, $id)
    {
        $body = self::prop($payment, 'body');
        $result = is_string($body) ? self::jsonDecode($body) : null;
        if ($result === null) return self::paymentUnavailableAnswer();

        $headers = array_merge([['content-type', self::JSON_TYPE], ['cache-control', 'no-store']], self::paymentHeaderPairs($payment));
        $encoded = self::jsonEncode((object) ['jsonrpc' => '2.0', 'id' => $id, 'result' => $result]);
        return self::answer(200, $encoded, $headers, $mode, self::paymentSetCookies($payment));
    }

    /** buildPaymentResponse. `$rpc` is the call read off the request, or null when none was; a notification has no id to answer. */
    public static function buildPaymentAnswer($payment, $mode, $rpc = null)
    {
        if (self::prop($payment, 'bodyKind') === 'json-rpc' && $rpc !== null && $rpc['hasId']) {
            return self::jsonRpcAnswer($payment, $mode, $rpc['id']);
        }

        $status = self::prop($payment, 'status');
        $status = is_int($status) || (is_float($status) && floor($status) === $status) ? (int) $status : 502;
        $headers = [];
        // A redirect carries no content type: a JSON type on it misleads the client that follows it.
        if (!($status >= 300 && $status <= 399)) $headers[] = ['content-type', self::JSON_TYPE];
        $headers[] = ['cache-control', 'no-store'];
        $headers = array_merge($headers, self::paymentHeaderPairs($payment));
        $body = self::prop($payment, 'body');
        return self::answer($status, is_string($body) ? $body : null, $headers, $mode, self::paymentSetCookies($payment));
    }

    /** blockResponse: the 403 every adapter answers, with the rule and verdict that decided. */
    public static function blockAnswer($decision, $mode)
    {
        $verdict = self::isRecord(self::prop($decision, 'verdict')) ? $decision->verdict : null;
        $body = ['blocked' => true];
        if (is_string(self::prop($decision, 'ruleId'))) $body['ruleId'] = $decision->ruleId;
        if (is_string(self::prop($verdict, 'tier'))) $body['tier'] = $verdict->tier;
        if (is_string(self::prop($verdict, 'identity'))) $body['identity'] = $verdict->identity;
        return self::answer(403, self::jsonEncode((object) $body), [['content-type', self::JSON_TYPE]], $mode);
    }

    public static function paymentUnavailableAnswer()
    {
        return self::failClosedAnswer('payment_unavailable');
    }

    /** failClosedResponse */
    public static function failClosedAnswer($error)
    {
        return self::answer(
            502,
            self::jsonEncode((object) ['error' => $error]),
            [['content-type', self::JSON_TYPE], ['cache-control', 'no-store']],
            'fail-closed'
        );
    }

    /** withPaymentHeaders, on an answer of our own: the agent may have paid, and the receipt is its proof. */
    public static function withPayment(array $answer, array $headers, array $cookies)
    {
        if ($headers === [] && $cookies === []) return $answer;

        $pairs = $answer['headers'];
        foreach ($headers as $name => $value) {
            if (strtolower($name) === 'set-cookie') {
                $answer['set_cookies'][] = $value;
            } else {
                $pairs[] = [$name, $value];
            }
        }
        $cacheControl = null;
        foreach ($pairs as $pair) {
            if (strtolower($pair[0]) === 'cache-control') $cacheControl = $pair[1];
        }
        // Last, as a later name wins: neither is the payment's to say.
        $pairs[] = ['cache-control', self::privateCacheControl($cacheControl)];
        $pairs[] = ['x-d3-edge', $answer['mode']];

        $answer['headers'] = $pairs;
        $answer['set_cookies'] = array_merge($answer['set_cookies'], $cookies);
        return $answer;
    }

    /** unreadableCallResponse: a call we could not read that names our credential. */
    public static function unreadableCallAnswer($reason)
    {
        $tooLarge = $reason !== 'not-one-call';
        return self::answer(
            $tooLarge ? 413 : 400,
            $tooLarge
                ? '{"error":"mcp_call_too_large"}'
                : '{"error":"mcp_call_unreadable","detail":"Send one JSON-RPC request per call, as application/json."}',
            [['content-type', self::JSON_TYPE], ['cache-control', 'no-store']],
            'fail-closed'
        );
    }

    /** privateCacheControl: a receipt or our Set-Cookie is one visitor's, so no shared cache holds it. */
    public static function privateCacheControl($origin)
    {
        $directives = [];
        foreach (explode(',', (string) $origin) as $part) {
            $trimmed = self::trim($part);
            if ($trimmed !== '') $directives[] = $trimmed;
        }
        if ($directives === []) return 'private';

        $shared = null;
        foreach ($directives as $i => $directive) {
            // Only a bare `private` keeps a shared cache out: `private="set-cookie"` lets it store the page.
            $lowered = strtolower($directive);
            if ($lowered === 'private' || $lowered === 'no-store') return implode(', ', $directives);
            if ($lowered === 'public' && $shared === null) $shared = $i;
        }
        if ($shared === null) return 'private, ' . implode(', ', $directives);

        $directives[$shared] = 'private';
        return implode(', ', $directives);
    }

    // ── The origin's MCP answer (mcp-response.ts) ────────────────────────────

    private static function withKeyArgument($tool)
    {
        if (!self::isRecord($tool)) return $tool;

        $schema = self::isRecord(self::prop($tool, 'inputSchema')) ? clone $tool->inputSchema : (object) ['type' => 'object'];
        $properties = self::isRecord(self::prop($schema, 'properties')) ? clone $schema->properties : new \stdClass();
        $properties->{self::MCP_KEY_ARGUMENT} = self::mcpKeyArgumentSchema();
        $schema->properties = $properties;
        $out = clone $tool;
        $out->inputSchema = $schema;
        return $out;
    }

    /** rewriteResult: the result with our _meta and, on tools/list, the key argument; null leaves it alone. */
    public static function rewriteResult($body, $meta, $listsTools)
    {
        $parsed = self::jsonDecode($body);
        if (!self::isRecord($parsed) || self::prop($parsed, 'jsonrpc') !== '2.0' || !self::isRecord(self::prop($parsed, 'result'))) {
            return null;
        }

        $result = clone $parsed->result;
        if ($meta !== null) {
            $merged = self::isRecord(self::prop($result, '_meta')) ? clone $result->_meta : new \stdClass();
            foreach (get_object_vars($meta) as $k => $v) $merged->{$k} = $v;
            $result->_meta = $merged;
        }

        if ($listsTools && is_array(self::prop($result, 'tools'))) {
            $result->tools = array_map([self::class, 'withKeyArgument'], $result->tools);
        }

        $out = clone $parsed;
        $out->result = $result;
        return self::jsonEncode($out);
    }

    /** The edits withMcpResult makes, or null when it would pass the answer untouched. */
    public static function mcpResultEdits($method, $meta, $keyArgument)
    {
        $hasMeta = self::isRecord($meta) && get_object_vars($meta) !== [];
        $listsTools = $keyArgument && $method === 'tools/list';
        if (!$hasMeta && !$listsTools) return null;

        return ['meta' => $hasMeta ? $meta : null, 'lists_tools' => $listsTools];
    }

    // ── The profile (profile.ts) ─────────────────────────────────────────────

    const PROFILE_MAX_BYTES = 16384;
    const PROFILE_MAX_RULES = 64;
    const PROFILE_DEFAULT_TTL_S = 300;
    const PROFILE_MAX_TTL_S = 3600;
    const PROFILE_NAMES_PER_KIND = 16;
    const PROFILE_MAX_METHODS = 16;
    const PROFILE_MAX_IN_VALUES = 32;
    const PROFILE_VALUE_MAX_LENGTH = 1024;
    const PROFILE_NAME_MAX_LENGTH = 256;
    const PROFILE_MAX_CREDENTIALS = 8;
    const PROFILE_MAX_SEND_BODY = 8;
    const PROFILE_MAX_SEND_VALUES = 32;
    const PROFILE_BUDGET_MAX_MS = 600000;

    const PROFILE_ID = '/^[A-Za-z0-9_-]{1,64}$/D';
    const PROFILE_METHOD = '/^[A-Z]{1,16}$/D';
    const PROFILE_HEADER_NAME = "/^[!#$%&'*+.^_`|~0-9a-z-]+$/D";
    const PROFILE_COOKIE_NAME = "/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/D";
    const PROFILE_QUERY_NAME = '/^[\x21-\x7e]+$/D';
    const PRINTABLE = '/^[\x20-\x7e]+$/D';

    const PROFILE_PATH_OPS = ['exact', 'prefix', 'suffix', 'contains'];
    const PROFILE_VALUE_OPS = ['exact', 'prefix', 'suffix', 'contains'];

    // The worker never reads these, or reads a value the adapter wrote: a rule on one could match locally only.
    const PROFILE_UNREADABLE_HEADERS = [
        'payment-authorization', 'd3pay-session', 'd3pay-person', 'payment-signature', 'x-payment',
        'content-digest', 'mcp-method', 'mcp-name', 'd3-visitor',
    ];

    // Sent by nearly every client: a credential named after one would make every request pay, and fail closed.
    const EVERYDAY_HEADERS = [
        'accept', 'accept-encoding', 'accept-language', 'cache-control', 'connection', 'content-length',
        'content-type', 'dnt', 'forwarded', 'origin', 'pragma', 'priority', 'referer', 'te', 'true-client-ip',
        'upgrade-insecure-requests', 'user-agent', 'via', 'x-real-ip',
    ];
    const EVERYDAY_HEADER_PREFIXES = ['sec-', 'x-forwarded-', 'cf-', 'x-vercel-'];

    public static function profileHostOf($host)
    {
        if (!is_string($host) || preg_match('/^[\x21-\x7e]*$/D', $host) !== 1) return null;

        $lowered = strtolower($host);
        if (substr($lowered, 0, 1) === '[') {
            $close = strpos($lowered, ']:');
            $portAt = $close === false ? false : $close + 1;
        } else {
            $portAt = strpos($lowered, ':');
        }
        $named = rtrim($portAt !== false && $portAt > 0 ? substr($lowered, 0, $portAt) : $lowered, '.');
        return preg_match('/^(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)*|\[[0-9a-f:.]+\])$/D', $named) === 1 ? $named : null;
    }

    /**
     * parseProfile: the profile a decision carried, as arrays, or null when any
     * field this build knows is not exactly what it reads: one skipped rule could be
     * the rate-1 rule that keeps a priced path out of the draw. A field it does not
     * know is ignored, `standing` among them: this build runs no standing steps.
     */
    public static function parseProfile($raw)
    {
        if (!self::isRecord($raw) || !self::fitsJsonBytes($raw, self::PROFILE_MAX_BYTES)) return null;

        $id = self::prop($raw, 'id');
        if (!is_string($id) || preg_match(self::PROFILE_ID, $id) !== 1) return null;

        $ttl = self::has($raw, 'ttlSeconds')
            ? self::wholeNumber($raw->ttlSeconds, 1, self::PROFILE_MAX_TTL_S)
            : self::PROFILE_DEFAULT_TTL_S;
        if ($ttl === null) return null;

        $rules = self::parseList(self::prop($raw, 'rules'), 0, self::PROFILE_MAX_RULES, [self::class, 'parseRule']);
        if ($rules === null) return null;

        $profile = ['id' => $id, 'ttlSeconds' => $ttl, 'rules' => $rules];
        if (self::has($raw, 'budgets')) {
            $budgets = self::parseBudgets($raw->budgets);
            if ($budgets === null) return null;
            $profile['budgets'] = $budgets;
        }

        if (self::has($raw, 'credentials')) {
            $credentials = self::parseList($raw->credentials, 1, self::PROFILE_MAX_CREDENTIALS, [self::class, 'parseCredential']);
            if ($credentials === null) return null;
            $profile['credentials'] = $credentials;
        }

        if (self::has($raw, 'sendBody')) {
            $sendBody = self::parseList($raw->sendBody, 1, self::PROFILE_MAX_SEND_BODY, [self::class, 'parsePathedMatch']);
            if ($sendBody === null) return null;
            $profile['sendBody'] = $sendBody;
        }

        if (self::has($raw, 'sendValues')) {
            $sendValues = self::parseSendValues($raw->sendValues);
            if ($sendValues === null) return null;
            $profile['sendValues'] = $sendValues;
        }

        return $profile;
    }

    /** One or both kinds, each a list of 1 to 32 names a rule could name. */
    private static function parseSendValues($raw)
    {
        if (!self::isRecord($raw) || !self::hasOnly($raw, ['headers', 'cookies'])) return null;

        $values = self::NO_VALUES;
        foreach (['headers' => 'header', 'cookies' => 'cookie'] as $list => $kind) {
            if (!self::has($raw, $list)) continue;

            $names = self::parseList($raw->{$list}, 1, self::PROFILE_MAX_SEND_VALUES, function ($name) use ($kind) {
                return self::isReadableName($kind, $name) ? $name : null;
            });
            if ($names === null) return null;
            $values[$list] = $names;
        }

        return $values === self::NO_VALUES ? null : $values;
    }

    /** Each entry parsed, or null when the list is not a list, its length is out of bounds, or any entry is refused. */
    public static function parseList($raw, $min, $max, callable $parseOne)
    {
        if (!is_array($raw) || count($raw) < $min || count($raw) > $max) return null;

        $parsed = [];
        foreach ($raw as $entry) {
            $one = $parseOne($entry);
            if ($one === null) return null;
            $parsed[] = $one;
        }

        return $parsed;
    }

    /** Serialized as JSON.stringify writes it. */
    public static function fitsJsonBytes($raw, $maxBytes)
    {
        $json = self::jsJson($raw);
        return $json !== null && strlen($json) <= $maxBytes;
    }

    /** JSON.stringify of a decoded value: the length the worker measures, which PHP's own encoder writes differently for numbers. */
    public static function jsJson($value)
    {
        if (self::isRecord($value)) {
            $members = [];
            foreach (get_object_vars($value) as $name => $inner) {
                $key = self::jsJson((string) $name);
                $json = self::jsJson($inner);
                if ($key === null || $json === null) return null;
                $members[] = $key . ':' . $json;
            }
            return '{' . implode(',', $members) . '}';
        }
        if (is_array($value)) {
            $items = [];
            foreach ($value as $inner) {
                $json = self::jsJson($inner);
                if ($json === null) return null;
                $items[] = $json;
            }
            return '[' . implode(',', $items) . ']';
        }
        if (is_int($value) || is_float($value)) return is_finite((float) $value) ? self::jsNumberText($value) : 'null';
        if (is_string($value)) {
            $json = json_encode($value, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_LINE_TERMINATORS);
            return $json === false ? null : $json;
        }
        if (is_bool($value)) return $value ? 'true' : 'false';

        return $value === null ? 'null' : null;
    }

    /**
     * A number as JavaScript's String(n) writes it, from the shortest digits that
     * read back as the same double: `1e-7` and `0.00001`, never `1.0e-7` or `1.0e-5`.
     */
    public static function jsNumberText($n)
    {
        if (is_int($n) && abs($n) <= 9007199254740992) return (string) $n;

        $n = (float) $n;
        if ($n == 0) return '0';

        $previous = ini_get('serialize_precision');
        ini_set('serialize_precision', '-1');
        try {
            $shortest = var_export(abs($n), true);
        } finally {
            ini_set('serialize_precision', $previous);
        }
        if (preg_match('/^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/D', $shortest, $m) !== 1) return $shortest;

        $digits = $m[1] . ($m[2] ?? '');
        $point = strlen($m[1]) + (int) ($m[3] ?? 0);
        $leading = strspn($digits, '0');
        $digits = rtrim(substr($digits, $leading), '0');
        $point -= $leading;
        $k = strlen($digits);
        $sign = $n < 0 ? '-' : '';

        if ($k <= $point && $point <= 21) return $sign . $digits . str_repeat('0', $point - $k);
        if (0 < $point && $point <= 21) return $sign . substr($digits, 0, $point) . '.' . substr($digits, $point);
        if (-6 < $point && $point <= 0) return $sign . '0.' . str_repeat('0', -$point) . $digits;

        $exponent = $point - 1;
        $mantissa = $k === 1 ? $digits : $digits[0] . '.' . substr($digits, 1);
        return $sign . $mantissa . 'e' . ($exponent < 0 ? '-' : '+') . abs($exponent);
    }

    /** A whole number JSON wrote, as an int, or null: `300.0` is whole, as Number.isInteger reads it. */
    public static function wholeNumber($value, $min, $max)
    {
        $whole = is_int($value) || (is_float($value) && is_finite($value) && floor($value) === $value);
        return $whole && $value >= $min && $value <= $max ? (int) $value : null;
    }

    public static function hasOnly($record, array $names)
    {
        foreach (array_keys(get_object_vars($record)) as $name) {
            if (!in_array((string) $name, $names, true)) return false;
        }

        return true;
    }

    private static function parseRule($raw)
    {
        $id = self::prop($raw, 'id');
        if (!is_string($id) || preg_match(self::PROFILE_ID, $id) !== 1) return null;

        $match = self::parseMatch(self::prop($raw, 'match'));
        if ($match === null) return null;

        $then = self::prop($raw, 'then');
        if ($then === 'block') {
            if (!self::hasOnly($raw, ['id', 'then', 'match']) || !self::namesPaths($match)) return null;

            return ['id' => $id, 'then' => 'block', 'match' => $match];
        }

        if ($then === 'relay') {
            if (!self::hasOnly($raw, ['id', 'then', 'to', 'budgetMs', 'onFail', 'carry', 'match']) || !self::namesPaths($match)) return null;

            $target = Plan::parseRelayTarget($raw);
            return $target === null ? null : ['id' => $id, 'then' => 'relay', 'match' => $match, 'target' => $target];
        }

        if ($then === 'sample') {
            if (!self::hasOnly($raw, ['id', 'then', 'rate', 'match'])) return null;

            $rate = self::sampleRateOf(self::prop($raw, 'rate'));
            return $rate === null ? null : ['id' => $id, 'then' => 'sample', 'rate' => $rate, 'match' => $match];
        }

        return null;
    }

    private static function parsePathedMatch($raw)
    {
        $match = self::parseMatch($raw);
        return $match !== null && self::namesPaths($match) ? $match : null;
    }

    /** A block or relay on every path would take the site down, and `sendBody` on every path would send every upload. */
    private static function namesPaths(array $match)
    {
        if (!isset($match['path'])) return false;

        $path = $match['path'];
        return $path['op'] === 'prefix' ? $path['value'] !== '/' : $path['op'] === 'exact' || $path['value'] !== '/';
    }

    /** sampleRateOf: exactly 1/n from 1/1 to 1/1000, as a float, or null for a rate this build would have to round. */
    public static function sampleRateOf($raw)
    {
        if (!(is_int($raw) || is_float($raw)) || !is_finite((float) $raw) || $raw <= 0 || $raw > 1) return null;

        $n = (int) round(1 / $raw);
        return $n >= 1 && $n <= 1000 && 1.0 / $n === (float) $raw ? (float) $raw : null;
    }

    private static function parseMatch($raw)
    {
        if (!self::isRecord($raw) || !self::hasOnly($raw, ['path', 'method', 'header', 'query', 'cookie'])) return null;

        $match = [];
        if (self::has($raw, 'path')) {
            $path = self::parsePathTest($raw->path);
            if ($path === null) return null;
            $match['path'] = $path;
        }

        if (self::has($raw, 'method')) {
            $methods = self::parseMethods($raw->method);
            if ($methods === null) return null;
            $match['method'] = $methods;
        }

        foreach (['header', 'query', 'cookie'] as $kind) {
            if (!self::has($raw, $kind)) continue;

            $tests = self::parseNamedTests($raw->{$kind}, $kind);
            if ($tests === null) return null;
            $match[$kind] = $tests;
        }

        return $match;
    }

    private static function parsePathTest($raw)
    {
        if (!self::isRecord($raw) || !self::hasOnly($raw, ['op', 'value'])) return null;

        $op = self::prop($raw, 'op');
        $value = self::prop($raw, 'value');
        if (!in_array($op, self::PROFILE_PATH_OPS, true) || !self::isTestValue($value)) return null;
        if (($op === 'exact' || $op === 'prefix') && $value[0] !== '/') return null;

        return ['op' => $op, 'value' => $value];
    }

    private static function parseMethods($raw)
    {
        if (!is_array($raw) || $raw === [] || count($raw) > self::PROFILE_MAX_METHODS) return null;

        foreach ($raw as $method) {
            if (!is_string($method) || preg_match(self::PROFILE_METHOD, $method) !== 1) return null;
        }

        return $raw;
    }

    /** name => test. Each name as the worker can read it: a header name in capitals would never match, so it is refused. */
    private static function parseNamedTests($raw, $kind)
    {
        if (!self::isRecord($raw)) return null;

        $named = get_object_vars($raw);
        if ($named === [] || count($named) > self::PROFILE_NAMES_PER_KIND) return null;

        $tests = [];
        foreach ($named as $name => $inner) {
            $name = (string) $name;
            if (!self::isReadableName($kind, $name)) return null;

            $test = self::parseValueTest($inner);
            if ($test === null) return null;
            $tests[$name] = $test;
        }

        return $tests;
    }

    private static function isReadableName($kind, $name)
    {
        if (!is_string($name) || strlen($name) > self::PROFILE_NAME_MAX_LENGTH) return false;

        if ($kind === 'header') {
            return preg_match(self::PROFILE_HEADER_NAME, $name) === 1
                && !in_array($name, self::NEVER_FORWARDED_HEADERS, true)
                && !in_array($name, self::PROFILE_UNREADABLE_HEADERS, true);
        }
        if ($kind === 'query') {
            return preg_match(self::PROFILE_QUERY_NAME, $name) === 1 && strpbrk($name, '%+&=;#') === false
                && !self::isNamespaceParam($name);
        }

        return preg_match(self::PROFILE_COOKIE_NAME, $name) === 1 && !self::isReservedCookie($name)
            && !self::isNamespaceCookie($name);
    }

    private static function parseValueTest($raw)
    {
        if (!self::isRecord($raw)) return null;

        $op = self::prop($raw, 'op');
        if ($op === 'present' || $op === 'absent') return self::hasOnly($raw, ['op']) ? ['op' => $op] : null;

        if ($op === 'in') {
            $values = self::prop($raw, 'values');
            if (!self::hasOnly($raw, ['op', 'values']) || !is_array($values)) return null;
            if ($values === [] || count($values) > self::PROFILE_MAX_IN_VALUES) return null;
            foreach ($values as $value) {
                if (!self::isTestValue($value)) return null;
            }

            return ['op' => 'in', 'values' => $values];
        }

        if (!in_array($op, self::PROFILE_VALUE_OPS, true) || !self::hasOnly($raw, ['op', 'value'])) return null;

        $value = self::prop($raw, 'value');
        return self::isTestValue($value) ? ['op' => $op, 'value' => $value] : null;
    }

    /** Printable ASCII only: a value a header table could not hold is never compared as the worker compares it. */
    private static function isTestValue($value)
    {
        return is_string($value) && strlen($value) <= self::PROFILE_VALUE_MAX_LENGTH
            && preg_match(self::PRINTABLE, $value) === 1;
    }

    private static function parseBudgets($raw)
    {
        if (!self::isRecord($raw) || !self::hasOnly($raw, ['decisionMs', 'payingMs'])) return null;

        $budgets = [];
        foreach (['decisionMs', 'payingMs'] as $name) {
            if (!self::has($raw, $name)) continue;

            $ms = self::wholeNumber($raw->{$name}, 1, self::PROFILE_BUDGET_MAX_MS);
            if ($ms === null) return null;
            $budgets[$name] = $ms;
        }

        return $budgets;
    }

    /** Exactly one present-style test on one header or cookie: a credential is something a request carries. */
    private static function parseCredential($raw)
    {
        if (!self::isRecord($raw) || !self::hasOnly($raw, ['header', 'cookie']) || count(get_object_vars($raw)) !== 1) {
            return null;
        }

        $match = self::parseMatch($raw);
        if ($match === null) return null;

        $tests = $match['header'] ?? $match['cookie'];
        if (count($tests) !== 1) return null;

        $name = (string) array_keys($tests)[0];
        if ($tests[$name]['op'] === 'absent') return null;

        return isset($match['header']) && self::isEverydayHeader($name) ? null : $match;
    }

    public static function isEverydayHeader($name)
    {
        if (in_array($name, self::EVERYDAY_HEADERS, true)) return true;

        foreach (self::EVERYDAY_HEADER_PREFIXES as $prefix) {
            if (self::startsWith($name, $prefix)) return true;
        }

        return false;
    }

    // ── Local rules (local-rules.ts) ─────────────────────────────────────────

    // The worker's own well-known pages, which its rules can exempt: no local rule may answer for them.
    const EXEMPT_PATHS = [
        '/robots.txt', '/llms.txt', '/llms-full.txt', '/favicon.ico', '/manifest.json', '/site.webmanifest',
        '/ads.txt', '/app-ads.txt', '/security.txt', '/humans.txt',
    ];
    const EXEMPT_PATTERNS = ['~^/sitemap[^/]*\.xml$~D', '~^/apple-touch-icon[^/]*\.png$~D'];

    const NO_LOCAL_OUTCOME = ['kind' => 'none'];

    // WHATWG URL parsing escapes these in a path, so the worker reads them with a `%` that no rule reads.
    const URL_ESCAPED_PATH_CHARS = '"<>^`{}';

    /**
     * requestFacts: what a profile rule reads of a request, read as the payload
     * names it. `path` is null when the worker might read it another way.
     */
    public static function requestFacts($method, $target, array $entries, array $exclude)
    {
        $byName = self::lookup($entries);
        $cookies = [];
        foreach (self::cookiesOf($byName['cookie'] ?? null) as $cookie) {
            if (!array_key_exists($cookie[0], $cookies)) $cookies[$cookie[0]] = $cookie[1];
        }
        $query = strpos($target, '?');

        return [
            'path' => self::canonicalLocalPath(self::pathOf($target)),
            'method' => $method,
            'headers' => $byName,
            'query' => self::queryValues($query === false ? '' : (string) substr($target, $query + 1)),
            'cookies' => $cookies,
            'exclude' => $exclude,
            // Few enough names that forwarding drops none unnamed, so one missing is known to be absent.
            'absence_known' => [
                'headers' => count($entries) <= self::FORWARDED_MAX_NAMES && count($exclude['headers']) <= self::FORWARDED_MAX_NAMES,
                'cookies' => count($cookies) <= self::FORWARDED_MAX_NAMES && count($exclude['cookies']) <= self::FORWARDED_MAX_NAMES,
            ],
        ];
    }

    /** Every value of each parameter, by name, decoded as URLSearchParams decodes them. */
    public static function queryValues($query)
    {
        $values = [];
        foreach (explode('&', $query) as $pair) {
            if ($pair === '') continue;

            $eq = strpos($pair, '=');
            $name = self::unescape($eq === false ? $pair : substr($pair, 0, $eq));
            $values[$name][] = self::unescape($eq === false ? '' : (string) substr($pair, $eq + 1));
        }

        return $values;
    }

    /**
     * canonicalLocalPath: the worker's canonical path, or null. Every path the
     * worker would decode, refuse or read two ways is null here, so a local rule
     * can match less than the worker's rule and never more.
     */
    public static function canonicalLocalPath($path)
    {
        if (!self::startsWith($path, '/') || preg_match('/^[\x21-\x7e]*$/D', $path) !== 1 || strpbrk($path, '%\\;#?' . self::URL_ESCAPED_PATH_CHARS) !== false) {
            return null;
        }

        $segments = [];
        foreach (explode('/', $path) as $segment) {
            if ($segment === '' || $segment === '.') continue;

            if ($segment === '..') {
                array_pop($segments);
            } else {
                $segments[] = $segment;
            }
        }

        return '/' . implode('/', $segments);
    }

    /** localOutcome: the first rule switched on that matches, as block, relay, sample or none. */
    public static function localOutcome(array $profile, array $facts, array $switches)
    {
        if ($facts['path'] === null) return self::unreadablePathOutcome($profile, $facts, $switches);

        if (self::isExemptPath($facts['path'])) return self::NO_LOCAL_OUTCOME;

        foreach ($profile['rules'] as $rule) {
            if (!self::isSwitchedOn($rule, $switches) || !self::matchesRequest($rule['match'], $facts)) continue;

            if ($rule['then'] === 'block') return ['kind' => 'block', 'ruleId' => $rule['id']];

            return $rule['then'] === 'relay'
                ? ['kind' => 'relay', 'ruleId' => $rule['id'], 'target' => $rule['target']]
                : ['kind' => 'sample', 'ruleId' => $rule['id'], 'rate' => $rule['rate']];
        }

        return self::NO_LOCAL_OUTCOME;
    }

    /**
     * unreadablePathOutcome: a path no rule can read may be a priced path written another way (`/premium/%61`),
     * so it is drawn at the highest rate a sample rule could give it: one with a path test, or one whose other
     * tests hold. Nothing else applies.
     */
    private static function unreadablePathOutcome(array $profile, array $facts, array $switches)
    {
        $highest = null;
        foreach ($profile['rules'] as $rule) {
            if ($rule['then'] !== 'sample' || !self::isSwitchedOn($rule, $switches)) continue;

            if (!isset($rule['match']['path']) && !self::matchesRequest($rule['match'], $facts)) continue;

            if ($highest === null || $rule['rate'] > $highest['rate']) $highest = $rule;
        }

        return $highest === null ? self::NO_LOCAL_OUTCOME : ['kind' => 'sample', 'ruleId' => $highest['id'], 'rate' => $highest['rate']];
    }

    /** DNA's paths, certificate renewals and every other well-known page always reach the call. */
    public static function isExemptPath($path)
    {
        if ($path === '/.well-known' || self::startsWith($path, '/.well-known/')) return true;
        if (in_array($path, self::EXEMPT_PATHS, true)) return true;

        foreach (self::EXEMPT_PATTERNS as $pattern) {
            if (preg_match($pattern, $path) === 1) return true;
        }

        return false;
    }

    /**
     * `blocks` is false under DNA_LOCAL_RULES=false, `relays` where none can run or they are paused; a sample rule
     * applies only where it raises the site's own rate.
     */
    private static function isSwitchedOn(array $rule, array $switches)
    {
        if ($rule['then'] === 'block') return $switches['blocks'];
        if ($rule['then'] === 'relay') return $switches['relays'];

        return $switches['site_sample_rate'] === null || $rule['rate'] > $switches['site_sample_rate'];
    }

    /** matchesRequest: every test present holds, and on any doubt none does. */
    public static function matchesRequest(array $match, array $facts)
    {
        if (isset($match['path']) && ($facts['path'] === null || !self::pathHolds($match['path'], $facts['path']))) return false;

        if (isset($match['method']) && !in_array($facts['method'], $match['method'], true)) return false;

        foreach ($match['header'] ?? [] as $name => $test) {
            $name = (string) $name;
            if (in_array($name, $facts['exclude']['headers'], true)) return false;
            if ($test['op'] === 'absent' && !$facts['absence_known']['headers']) return false;

            $value = $facts['headers'][$name] ?? null;
            if (!self::valueHolds($test, $value === null ? [] : [$value])) return false;
        }

        foreach ($match['query'] ?? [] as $name => $test) {
            $name = (string) $name;
            if (self::isNamespaceParam($name)) return false;

            if (!self::valueHolds($test, $facts['query'][$name] ?? [])) return false;
        }

        foreach ($match['cookie'] ?? [] as $name => $test) {
            $name = (string) $name;
            if (self::isNamespaceCookie($name) || in_array($name, $facts['exclude']['cookies'], true)) return false;
            if ($test['op'] === 'absent' && !$facts['absence_known']['cookies']) return false;

            $value = $facts['cookies'][$name] ?? null;
            // The worker compares the decoded value, so an escape could make the two disagree.
            if ($value !== null && strpos($value, '%') !== false) return false;

            if (!self::valueHolds($test, $value === null ? [] : [$value])) return false;
        }

        return true;
    }

    private static function pathHolds(array $test, $path)
    {
        $value = $test['value'];
        switch ($test['op']) {
            case 'exact':
                return $path === $value;
            case 'prefix':
                return $value === '/' || $path === $value || self::startsWith($path, $value . '/');
            case 'suffix':
                return self::endsWith($path, $value);
            default:
                return strpos($path, $value) !== false;
        }
    }

    /** Any present value satisfying the test is enough, as in the worker; `absent` holds only on none. */
    private static function valueHolds(array $test, array $present)
    {
        if ($test['op'] === 'present') return $present !== [];
        if ($test['op'] === 'absent') return $present === [];

        foreach ($present as $value) {
            $value = (string) $value;
            switch ($test['op']) {
                case 'in':
                    $holds = in_array($value, $test['values'], true);
                    break;
                case 'exact':
                    $holds = $value === $test['value'];
                    break;
                case 'prefix':
                    $holds = self::startsWith($value, $test['value']);
                    break;
                case 'suffix':
                    $holds = self::endsWith($value, $test['value']);
                    break;
                default:
                    $holds = strpos($value, $test['value']) !== false;
            }
            if ($holds) return true;
        }

        return false;
    }

    private static function endsWith($s, $suffix)
    {
        return strlen($s) >= strlen($suffix) && substr($s, -strlen($suffix)) === $suffix;
    }

    /** presentsProfileCredential: whether the request carries a credential the profile names. */
    public static function presentsProfileCredential($profile, array $facts)
    {
        foreach ($profile['credentials'] ?? [] as $credential) {
            if (self::matchesRequest($credential, $facts)) return true;
        }

        return false;
    }

    /** localBlockResponse: the same 403 for a rule the profile matched, tagged so the site can tell DNA was never asked. */
    public static function localBlockAnswer($ruleId)
    {
        return self::blockAnswer((object) ['ruleId' => $ruleId], 'local-block');
    }

    // ── The request body (send-body.ts) ──────────────────────────────────────

    /** Raw bytes. A larger body is named as kept back, never cut: a cut one would parse as something else. */
    const SEND_BODY_MAX_BYTES = 1048576;

    public static function profileAsksForBody($profile, array $facts)
    {
        foreach ($profile['sendBody'] ?? [] as $match) {
            if (self::matchesRequest($match, $facts)) return true;
        }

        return false;
    }

    /** requestBodyField, over what Runtime::readBody read: a site that keeps bodies back says so on every call, so DNA never asks in vain. */
    public static function requestBodyField(array $body, $asked, $allowed)
    {
        if (!$allowed) return ['omitted' => 'site'];
        if (!$asked) return null;

        if (!empty($body['unavailable'])) return ['omitted' => $body['too_large'] ? 'too-large' : 'unreadable'];
        if (!isset($body['data']) || strlen($body['data']) > self::SEND_BODY_MAX_BYTES) return ['omitted' => 'too-large'];
        if (!empty($body['cut'])) return ['omitted' => 'unreadable'];

        return ['base64' => base64_encode($body['data'])];
    }

    // ── Held values (send-values.ts) ─────────────────────────────────────────

    /** valuesToSend: those the site always sends, those the profile names, and those an `again` asks for. */
    public static function valuesToSend(array $site, $profile, array $again = self::NO_VALUES)
    {
        $profiled = $profile['sendValues'] ?? self::NO_VALUES;
        return [
            'headers' => array_merge($site['headers'], $profiled['headers'], $again['headers']),
            'cookies' => array_merge($site['cookies'], $profiled['cookies'], $again['cookies']),
        ];
    }

    /** againAsksForValues: a name it may not ask for, or one past the limit, is left out and the call still goes. */
    public static function againAsksForValues($decision)
    {
        $again = self::prop($decision, 'again');
        $values = self::prop($again, 'values');
        if (!self::againSends($again, 'values') || !self::isRecord($values)) return self::NO_VALUES;

        return [
            'headers' => self::readableNames('header', self::prop($values, 'headers')),
            'cookies' => self::readableNames('cookie', self::prop($values, 'cookies')),
        ];
    }

    private static function readableNames($kind, $raw)
    {
        if (!is_array($raw)) return [];

        $names = array_filter($raw, function ($name) use ($kind) {
            return self::isReadableName($kind, $name);
        });
        return array_slice($names, 0, self::PROFILE_MAX_SEND_VALUES);
    }

    /** The profile a host holds once a decision is taken: the one it carried, none if refused or dropped, else the one held. */
    public static function profileAfterDecision($decision, $held)
    {
        return self::has($decision, 'profile') ? self::parseProfile($decision->profile) : $held;
    }

    /** The payload under a profile: its id, and the body or why it was kept back. Rebuilt for a second call under a new profile. */
    public static function withProfile(array $payload, $profile, $bodyField)
    {
        unset($payload['profileId'], $payload['body']);
        if ($profile !== null) $payload['profileId'] = $profile['id'];
        if ($bodyField !== null) $payload['body'] = $bodyField;

        return $payload;
    }

    // ── Sampling, budgets and again (sampling.ts, budgets.ts, again.ts) ──────

    const SAMPLE_RATE_HEADER = 'x-d3-sample-rate';
    const DECISION_BUDGET_BOUNDS = [1000, 10000];
    const PAYING_BUDGET_BOUNDS = [5000, 25000];

    /**
     * drawSampleRate: the rate to state for a request sent, 1 for one always sent,
     * or null to skip it. `$draw` is uniform in [0, 1). A paying request is never
     * skipped, nor a signed one, nor a request for DNA's own endpoints.
     */
    public static function drawSampleRate($rate, $paying, array $byName, $path, $draw)
    {
        if ($paying || !self::mayBeSkipped($rate, $byName, $path)) return 1.0;

        return $draw < $rate ? (float) $rate : null;
    }

    public static function mayBeSkipped($rate, array $byName, $path)
    {
        if ($rate >= 1 || isset($byName['signature']) || isset($byName['signature-input'])) return false;

        return !self::isDnaEndpoint($path) && !self::isDnaEndpoint(self::canonicalLocalPath($path));
    }

    /** Read raw and dot-resolved: `/x/../.well-known/poppy.json` reaches DNA's endpoint, as URL parsing resolves it. */
    private static function isDnaEndpoint($path)
    {
        return is_string($path) && (self::startsWith($path, '/.well-known/d3/') || $path === '/.well-known/poppy.json');
    }

    /**
     * The answer to a request whose decision call failed, or null to serve WordPress as fail-open. A refresh
     * turn stood in for a local block, so that rule answers; a paying request never falls open.
     */
    public static function failedCallAnswer($refreshedRuleId, $paying, $failMode)
    {
        if ($refreshedRuleId !== null) return self::localBlockAnswer($refreshedRuleId);
        if ($paying) return self::paymentUnavailableAnswer();

        return $failMode === 'closed' ? self::blockAnswer(null, 'fail-closed') : null;
    }

    public static function sampleRateFor(array $outcome, $siteRate)
    {
        return $outcome['kind'] === 'sample' ? $outcome['rate'] : $siteRate;
    }

    /** decisionBudgets: a value the site set itself is never moved; DNA's is held within bounds. */
    public static function decisionBudgets(array $settings, $profile)
    {
        $site = $settings['chosen_by_site'];
        return [
            'timeout_ms' => $site['timeout_ms']
                ? $settings['timeout_ms']
                : self::boundedBudget($profile['budgets']['decisionMs'] ?? null, self::DECISION_BUDGET_BOUNDS, $settings['timeout_ms']),
            'payment_timeout_ms' => $site['payment_timeout_ms']
                ? $settings['payment_timeout_ms']
                : self::boundedBudget($profile['budgets']['payingMs'] ?? null, self::PAYING_BUDGET_BOUNDS, $settings['payment_timeout_ms']),
        ];
    }

    private static function boundedBudget($ms, array $bounds, $fallback)
    {
        return $ms === null ? $fallback : min(max($ms, $bounds[0]), $bounds[1]);
    }

    /** asksAgain: only a pass without a payment asks again, and only with an object: `true` or `null` is not an `again`. */
    public static function asksAgain($decision)
    {
        return self::isRecord(self::prop($decision, 'again')) && self::prop($decision, 'action') === 'pass'
            && !self::has($decision, 'payment');
    }

    /** againAsksForBody: a name this build does not know is not sent, and a `send` that is not a list asks for nothing. */
    public static function againAsksForBody($decision)
    {
        return self::againSends(self::prop($decision, 'again'), 'body');
    }

    private static function againSends($again, $what)
    {
        $send = self::prop($again, 'send');
        return is_array($send) && in_array($what, $send, true);
    }

    /** againBudgetMs: the budget the `again` asks for, within the request kind's bounds, unless the site set its own. */
    public static function againBudgetMs($decision, $paying, array $budgets, array $chosenBySite)
    {
        $own = $paying ? $budgets['payment_timeout_ms'] : $budgets['timeout_ms'];
        if ($paying ? $chosenBySite['payment_timeout_ms'] : $chosenBySite['timeout_ms']) return $own;

        $bounds = $paying ? self::PAYING_BUDGET_BOUNDS : self::DECISION_BUDGET_BOUNDS;
        $asked = self::prop($decision->again, 'budgetMs');
        if (!is_int($asked) && !is_float($asked)) return $own;
        if (!is_finite((float) $asked)) return $own;

        return (int) min(max(floor($asked + 0.5), $bounds[0]), $bounds[1]);
    }

    // ── The report (types.ts ResponseReport) ─────────────────────────────────

    /** `new URL('/v1/report', endpoint)`: the endpoint's origin, this path. */
    public static function reportUrl($endpoint)
    {
        return preg_match('~^(https?://[^/?#]+)~i', (string) $endpoint, $m) ? $m[1] . '/v1/report' : null;
    }

    /** pathOf: the URL's path, without the query. */
    public static function pathOf($url)
    {
        $query = strpos($url, '?');
        return $query === false ? $url : substr($url, 0, $query);
    }
}
