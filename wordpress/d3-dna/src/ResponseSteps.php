<?php
// A plan's response steps on WordPress's answer (response-steps.ts). PHP shows the headers as they stand, ours among
// them, and may ask several times before they leave, so the steps always start from WordPress's own.

namespace D3\Dna;

final class ResponseSteps
{
    // Statuses whose answer holds no body, or only part of one.
    const NO_WHOLE_BODY = [101, 204, 205, 206, 304];
    // Headers that describe WordPress's bytes, which an edited page or a rewritten MCP result no longer is.
    const BYTE_HEADERS = ['content-length', 'content-digest', 'repr-digest', 'content-md5', 'etag'];

    /** headers_list() as lowercase name => values, in order. */
    public static function headersOf(array $headerList): array
    {
        $headers = [];
        foreach ($headerList as $line) {
            $colon = strpos($line, ':');
            if ($colon !== false) $headers[strtolower(substr($line, 0, $colon))][] = Protocol::trim(substr($line, $colon + 1));
        }

        return $headers;
    }

    /** PHP adds its default type as the headers leave, so until then headers_list() does not show it. */
    public static function withDefaultType(array $headers, $mimetype): array
    {
        return isset($headers['content-type']) || (string) $mimetype === '' ? $headers : $headers + ['content-type' => [(string) $mimetype]];
    }

    /**
     * The headers after the steps, the tags to add by anchor, and each step's outcome.
     * `$answer` is WordPress's own: its `status`, and its `headers` as headersOf() reads them. `$request` is the
     * visitor's: its `method`, and the `origin` a path in a tag is written with, null where that is no plain one.
     */
    public static function apply(array $steps, array $answer, array $request = ['method' => 'GET', 'origin' => null]): array
    {
        $headers = $answer['headers'];
        // A protocol switch passes untouched.
        if ($answer['status'] === 101) return ['headers' => $headers, 'inserts' => [], 'outcomes' => Plan::unrunOutcomes($steps)];

        // By the headers the answer came with: a header step never opens a page the site keeps closed.
        $editable = $request['origin'] !== null && self::isEditablePage($answer, $request['method']);
        $inserts = [];
        $outcomes = [];
        foreach ($steps as $step) {
            if ($step['do'] === 'unread') {
                $outcomes[] = 'unsupported';
            } elseif (!self::conditionHolds($step['when'] ?? [], $answer['status'], $headers)) {
                $outcomes[] = 'skipped';
            } elseif ($step['do'] === 'html.insert') {
                if ($editable) $inserts[$step['at']] = ($inserts[$step['at']] ?? '') . self::renderTag($step, $request['origin']);
                $outcomes[] = $editable ? 'applied' : 'skipped';
            } else {
                $headers = self::withHeaderStep($headers, $step);
                $outcomes[] = 'applied';
            }
        }

        if ($inserts !== []) $headers = array_diff_key($headers, array_flip(self::BYTE_HEADERS));
        return ['headers' => $headers, 'inserts' => $inserts, 'outcomes' => $outcomes];
    }

    /** editableBody, for a page: whole, not compressed, and not marked `no-transform`. */
    public static function isEditablePage(array $answer, $method): bool
    {
        $headers = $answer['headers'];
        if ($method === 'HEAD' || in_array($answer['status'], self::NO_WHOLE_BODY, true) || isset($headers['content-range'])) return false;

        foreach (explode(',', implode(',', $headers['cache-control'] ?? [])) as $directive) {
            if (strtolower(Protocol::trim(explode('=', $directive, 2)[0])) === 'no-transform') return false;
        }

        $encoding = strtolower(Protocol::trim(implode(', ', $headers['content-encoding'] ?? ['identity'])));
        return $encoding === 'identity' && self::mediaTypeOf($headers) === 'text/html';
    }

    /** renderTag: every value escaped, and a path written with the site's origin, as a page's `<base>` would move it. */
    public static function renderTag(array $step, $origin): string
    {
        if ($step['tag'] === 'json') {
            // Escaped, so the JSON can never close its own script.
            $json = strtr(Protocol::jsJson($step['json']), ['<' => '\\u003c', '>' => '\\u003e', '&' => '\\u0026']);
            return '<script type="application/ld+json">' . $json . '</script>';
        }

        $attrs = '';
        foreach ($step['attrs'] as $name => $value) {
            if (($name === 'src' || $name === 'href') && Protocol::startsWith($value, '/')) $value = $origin . $value;
            $escaped = strtr($value, ['&' => '&amp;', '"' => '&quot;', '<' => '&lt;', '>' => '&gt;']);
            $attrs .= $value === '' ? " $name" : " $name=\"$escaped\"";
        }

        return '<' . $step['tag'] . $attrs . '>' . ($step['tag'] === 'script' ? '</script>' : '');
    }

    /** The visitor's scheme and host, or null for a host that is no plain name: it goes into the page. */
    public static function siteOrigin($secure, $host): ?string
    {
        return Protocol::profileHostOf($host) === null || preg_match('/^[^:\[\]]+(?::\d{1,5})?$|^\[[^\]]+\](?::\d{1,5})?$/D', $host) !== 1
            ? null
            : ($secure ? 'https://' : 'http://') . $host;
    }

    private static function conditionHolds(array $when, $status, array $headers): bool
    {
        if (isset($when['status']) && !in_array($status, $when['status'], true)) return false;

        return !isset($when['type']) || in_array(self::mediaTypeOf($headers), $when['type'], true);
    }

    public static function mediaTypeOf(array $headers): string
    {
        return strtolower(Protocol::trim(explode(';', implode(', ', $headers['content-type'] ?? []), 2)[0]));
    }

    private static function withHeaderStep(array $headers, array $step): array
    {
        $name = $step['name'];
        if ($step['do'] === 'header.append') {
            $headers[$name][] = $step['value'];
        } elseif ($step['do'] === 'header.set') {
            $headers[$name] = [$step['value']];
        } else {
            unset($headers[$name]);
        }

        return $headers;
    }

    /** The names the steps may change. */
    public static function names(array $steps): array
    {
        return array_values(array_unique(array_map('strval', array_column($steps, 'name'))));
    }

    /**
     * WordPress's own headers, from those PHP holds now. `$kept` says, per name the steps may change, what WordPress
     * had (`own`) and what we left there (`left`): untouched since, it is what WordPress had; with values after ours,
     * WordPress added those; anything else WordPress has set over ours.
     */
    public static function ownHeaders(array $now, array $kept): array
    {
        foreach ($kept as $name => $was) {
            $values = $now[$name] ?? [];
            $ours = count($was['left']);
            if ($values === $was['left']) {
                $own = $was['own'];
            } elseif ($ours > 0 && array_slice($values, 0, $ours) === $was['left']) {
                $own = array_merge($was['own'], array_slice($values, $ours));
            } else {
                $own = $values;
            }

            unset($now[$name]);
            if ($own !== []) $now[$name] = $own;
        }

        return $now;
    }
}
