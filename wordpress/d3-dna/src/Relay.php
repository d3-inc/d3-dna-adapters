<?php
// A request sent to DNA in place of WordPress, and its answer streamed back (relay.ts). What to send and what to show
// are pure functions; stream() is the call.

namespace D3\Dna;

final class Relay
{
    const PATH = '/v1/relay';
    const DEFAULT_BUDGET_MS = 30000;
    // A failed relay stops the host's relays for this long: a service that is down costs one request a minute.
    const PAUSE_S = 60;
    // An answer that sends nothing for this long is over: each one holds a PHP worker.
    const IDLE_S = 300;

    // DNA marks an answer it means the visitor to see; anything else is an error of the relay itself.
    const MARKER = 'x-d3-relay';
    const MCP_SESSION_HEADER = 'mcp-session-id';
    const HEADER_NAME = "/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/D";

    /** relayEndpoint: beside the decision URL, over HTTPS only. Null when switched off, or with no key. */
    public static function endpoint(array $settings): ?array
    {
        if (!$settings['relay'] || (string) $settings['api_key'] === '') return null;

        if (preg_match('~^(https://[^\s/?#@\\\\]+)(?:[/?#]|$)~i', (string) $settings['endpoint'], $m) !== 1) return null;

        return ['url' => $m[1] . self::PATH, 'api_key' => Protocol::trim($settings['api_key']), 'carry_allowed' => $settings['relay_carry']];
    }

    /**
     * relayRequestHeaders: the visitor's own, without the site's credentials or anything claiming to be ours, then
     * ours. `$request`: method, uri, host, ip, headers (lowercase name => value) and the site's exclusions.
     */
    public static function requestHeaders(array $request, array $endpoint, array $target): array
    {
        // Both locks: DNA's `carry` and the site's DNA_RELAY_CARRY.
        $carries = ($target['carry'] ?? null) === 'all' && $endpoint['carry_allowed'];
        $exclude = $request['exclude'];
        $headers = [];
        // The headers `Connection` says end at this hop.
        $hops = array_map('trim', explode(',', strtolower((string) ($request['headers']['connection'] ?? ''))));
        foreach ($request['headers'] as $name => $value) {
            if (!in_array((string) $name, $hops, true) && self::travels((string) $name, $exclude['headers'], $carries)) $headers[$name] = $value;
        }

        $cookie = isset($headers['cookie']) ? self::carriedCookie($headers['cookie'], $exclude['cookies']) : null;
        $visitorAuthorization = $headers['authorization'] ?? null;
        unset($headers['cookie'], $headers['authorization']);
        if ($cookie !== null) $headers['cookie'] = $cookie;
        // The relay's own Authorization is the key, so a carried one goes under a name only we set.
        if ($visitorAuthorization !== null) $headers['x-d3-carry-authorization'] = $visitorAuthorization;

        $ours = [
            'authorization' => 'Bearer ' . $endpoint['api_key'],
            'x-d3-relay-service' => $target['to'],
            'x-d3-method' => $request['method'],
            'x-d3-host' => $request['host'],
            'x-d3-uri' => $request['uri'],
        ];
        if ($request['ip'] !== null) $ours['x-d3-real-ip'] = $request['ip'];

        return $ours + Protocol::ownCredentialHeaders($request['headers']['cookie'] ?? null) + $headers;
    }

    private static function travels($name, array $excluded, $carries): bool
    {
        if (in_array($name, Plan::HOP_BY_HOP_HEADERS, true) || in_array($name, $excluded, true)) return false;

        if (Protocol::startsWith($name, 'x-d3-') || Protocol::startsWith($name, 'd3pay-')) return false;

        if ($name === 'authorization' || $name === 'cookie') return $carries;

        // Before the names that read like a credential: a carry never opens these.
        if (in_array($name, Protocol::NEVER_FORWARDED_HEADERS, true)) return false;

        return $carries || $name === self::MCP_SESSION_HEADER || !Protocol::isHeldHeader($name);
    }

    /** carriedCookie: never ours, which travel as their headers, nor one the site keeps back. */
    private static function carriedCookie($header, array $excluded): ?string
    {
        return Protocol::cookieHeaderWithout($header, function ($name) use ($excluded) {
            return Protocol::isNamespaceCookie($name) || in_array($name, $excluded, true);
        });
    }

    /** servedAnswer: the headers to show the visitor as [name, value] pairs, or null for an answer DNA did not mark as served. */
    public static function servedHeaders(array $lines): ?array
    {
        $marks = [];
        $served = [];
        foreach ($lines as $line) {
            $colon = strpos($line, ':');
            if ($colon === false) continue;

            $name = strtolower(substr($line, 0, $colon));
            $value = Protocol::trim(substr($line, $colon + 1));
            if ($name === self::MARKER) $marks[] = $value;
            if (self::reachesVisitor($name, $value)) $served[] = [$name, $value];
        }
        if ($marks !== ['served']) return null;

        $served[] = ['x-d3-edge', 'relay'];
        return $served;
    }

    private static function reachesVisitor($name, $value): bool
    {
        if (preg_match(self::HEADER_NAME, $name) !== 1 || preg_match('/[\x00-\x08\x0a-\x1f\x7f]/', $value) === 1) return false;

        return $name !== self::MARKER && $name !== 'x-d3-edge' && !in_array($name, Plan::HOP_BY_HOP_HEADERS, true)
            && !Plan::isServerInstruction($name);
    }

    /** canFallBackToOrigin: once a relay failed, only for a GET or HEAD, whose body was never sent. */
    public static function canFallBackToOrigin($method, array $target): bool
    {
        return ($target['onFail'] ?? null) !== 'error' && ($method === 'GET' || $method === 'HEAD');
    }

    /** The header lines curl takes: an empty value needs a form of its own, and curl's defaults are switched off. */
    public static function curlHeaders(array $headers): array
    {
        unset($headers['expect']);
        $lines = ['Expect:'];
        foreach (['accept', 'content-type'] as $default) {
            if (!isset($headers[$default])) $lines[] = $default . ':';
        }
        foreach ($headers as $name => $value) $lines[] = $value === '' ? $name . ';' : $name . ': ' . $value;

        return $lines;
    }

    /**
     * Sends the request and prints DNA's answer as it arrives. `$begin` puts its status and headers on the response,
     * once, and only for one DNA marked as served. Null when served, else why it was not: nothing was printed then.
     * The budget bounds the wait for the headers alone. `$body` is null, `data`, or a `stream` of `size` bytes.
     */
    public static function stream(array $endpoint, array $request, array $target, ?array $body, callable $begin): ?string
    {
        if (!function_exists('curl_multi_init')) return 'PHP has no curl extension';

        $budgetMs = $target['budgetMs'] ?? self::DEFAULT_BUDGET_MS;
        $lines = [];
        $begun = false;
        $ch = curl_init($endpoint['url']);
        curl_setopt_array($ch, self::sendOptions($request['method'], $body) + [
            CURLOPT_HTTPHEADER => self::curlHeaders(self::requestHeaders($request, $endpoint, $target)),
            CURLOPT_CONNECTTIMEOUT_MS => $budgetMs,
            CURLOPT_LOW_SPEED_LIMIT => 1,
            CURLOPT_LOW_SPEED_TIME => self::IDLE_S,
            CURLOPT_NOSIGNAL => true,
            CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_PROTOCOLS => CURLPROTO_HTTPS,
            CURLOPT_SSL_VERIFYPEER => true,
            CURLOPT_SSL_VERIFYHOST => 2,
            // No connection of an earlier request: one found dead midway could mean sending a body twice.
            CURLOPT_FRESH_CONNECT => true,
            CURLOPT_SUPPRESS_CONNECT_HEADERS => true,
            CURLOPT_HEADERFUNCTION => function ($ch, $line) use (&$lines, &$begun, $begin) {
                // A trailer, once the answer began.
                if ($begun) return strlen($line);

                $text = rtrim($line, "\r\n");
                $status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
                if (strncmp($text, 'HTTP/', 5) === 0) {
                    $lines = [];
                } elseif ($text !== '') {
                    $lines[] = $text;
                } elseif ($status >= 200) {
                    $served = self::servedHeaders($lines);
                    if ($served === null) return 0;

                    $begun = true;
                    $begin($status, $served);
                }

                return strlen($line);
            },
            CURLOPT_WRITEFUNCTION => function ($ch, $data) use (&$begun) {
                if (!$begun) return 0;

                echo $data;
                if (ob_get_level() > 0) @ob_flush();
                flush();
                return connection_aborted() ? 0 : strlen($data);
            },
        ]);

        return self::perform($ch, $budgetMs / 1000, $begun);
    }

    private static function sendOptions($method, ?array $body): array
    {
        if ($method === 'HEAD') return [CURLOPT_NOBODY => true];

        if ($body === null) return [CURLOPT_HTTPGET => true];

        if (isset($body['stream'])) {
            return [CURLOPT_UPLOAD => true, CURLOPT_CUSTOMREQUEST => $method, CURLOPT_INFILE => $body['stream'], CURLOPT_INFILESIZE => $body['size']];
        }

        return [CURLOPT_POSTFIELDS => $body['data'], CURLOPT_CUSTOMREQUEST => $method];
    }

    /** Runs the transfer to its end, or until `$waitS` passed with no answer begun. */
    private static function perform($ch, $waitS, &$begun): ?string
    {
        $multi = curl_multi_init();
        curl_multi_add_handle($multi, $ch);
        $deadline = microtime(true) + $waitS;
        $why = 'no answer';
        do {
            if (curl_multi_exec($multi, $running) !== CURLM_OK) break;

            $left = $deadline - microtime(true);
            if ($running && !$begun && $left <= 0) {
                $why = 'no answer in time';
                break;
            }

            // -1 is curl with nothing to wait on yet, such as a name still resolving.
            if ($running && curl_multi_select($multi, $begun ? 1.0 : min(1.0, max(0.001, $left))) === -1) usleep(1000);
        } while ($running);

        $done = curl_multi_info_read($multi);
        $status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        if ($status !== 0) {
            $why = "HTTP $status, not marked as served";
        } elseif ($done !== false && $done['result'] !== CURLE_OK) {
            $why = curl_strerror($done['result']);
        }
        curl_multi_remove_handle($multi, $ch);
        if (PHP_VERSION_ID < 80000) {
            curl_close($ch);
            curl_multi_close($multi);
        }

        return $begun ? null : $why;
    }
}
