<?php
// The plan a decision carries (plan.ts, relay-target.ts, html-insert.ts, link-rel.ts): read whole or refused, with a
// step this build cannot read or run kept as `unread`. Pure functions over what Protocol::jsonDecode returns.

namespace D3\Dna;

final class Plan
{
    const MAX_BYTES = 16384;
    const MAX_STEPS = 32;
    const MAX_VALUE_LENGTH = 4096;
    const MAX_STATUSES = 16;
    const MAX_TYPES = 8;

    const RELAY_BUDGET_MIN_MS = 1000;
    const RELAY_BUDGET_MAX_MS = 60000;

    const INSERT_JSON_MAX_BYTES = 8192;
    const INSERT_ATTR_MAX_LENGTH = 1024;

    const NONE = ['request' => [], 'response' => [], 'report' => false];

    // The steps this build runs. Any other is one it cannot run, whatever this file reads of it.
    const RUNS = [
        'request' => ['header.set', 'header.append', 'header.remove', 'cookie.remove', 'query.remove', 'relay'],
        'response' => ['header.set', 'header.append', 'header.remove', 'html.insert'],
    ];

    const HEADER_STEPS = ['header.set', 'header.append', 'header.remove'];

    const HOP_BY_HOP_HEADERS = [
        'connection', 'content-length', 'host', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
        'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade',
    ];

    const PROTECTED_RESPONSE_HEADERS = [
        'content-encoding', 'content-security-policy', 'content-security-policy-report-only',
        'cross-origin-embedder-policy', 'cross-origin-opener-policy', 'cross-origin-resource-policy',
        'permissions-policy', 'referrer-policy', 'set-cookie', 'strict-transport-security',
        'x-content-type-options', 'x-frame-options', 'x-d3-edge', 'clear-site-data', 'content-disposition',
        'content-type', 'location', 'nel', 'refresh', 'report-to', 'reporting-endpoints',
    ];

    const PROTECTED_REQUEST_HEADERS = [
        'content-digest', 'content-encoding', 'content-type', 'forwarded', 'origin', 'referer', 'true-client-ip',
        'x-http-method', 'x-http-method-override', 'x-method-override', 'x-original-url', 'x-real-ip', 'x-rewrite-url',
        'mcp-method', 'mcp-name',
    ];
    const PROTECTED_REQUEST_PREFIXES = ['cf-', 'sec-', 'x-forwarded-', 'x-middleware-', 'x-vercel-'];

    // The web server acts on these and the visitor never gets them: `x-accel-redirect` would serve a file.
    const SERVER_INSTRUCTIONS = '/^(?:status|x-accel-.*|x-sendfile|x-lighttpd-send-file|x-litespeed-.*)$/D';

    const FORBIDDEN_LINK_REL = ['stylesheet', 'import', 'canonical', 'preload', 'modulepreload'];

    const ANCHORS = ['head-start', 'head-end', 'body-start', 'body-end'];
    const SCRIPT_SOURCE_PREFIX = '/.well-known/d3/';
    // What each tag may carry, in the order it is written.
    const TAG_ATTRS = [
        'script' => ['src', 'async', 'defer', 'type', 'crossorigin'],
        'link' => ['rel', 'href', 'type', 'title', 'hreflang'],
        'meta' => ['name', 'property', 'content'],
    ];

    /** The plan of a decision that passes, with what this build cannot run as `unread`; null for one it must refuse whole. */
    public static function ofDecision($decision): ?array
    {
        if (!Protocol::has($decision, 'plan')) return self::NONE;

        $plan = self::parse($decision->plan);
        if ($plan === null) return null;

        foreach (['request', 'response'] as $phase) {
            $plan[$phase] = array_map(function (array $step) use ($phase) {
                return self::runs($phase, $step) ? $step : self::unread(self::isRequired($step));
            }, $plan[$phase]);
        }

        return $plan;
    }

    private static function runs($phase, array $step): bool
    {
        if (!in_array($step['do'], self::RUNS[$phase], true)) return false;

        return $phase !== 'response' || !isset($step['name']) || !self::isServerInstruction($step['name']);
    }

    /** A response header the web server would act on in place of sending it. */
    public static function isServerInstruction($name): bool
    {
        return preg_match(self::SERVER_INSTRUCTIONS, strtolower($name)) === 1;
    }

    /** parsePlan, for a plan that is there: null when its shape is not one a plan has. */
    public static function parse($raw): ?array
    {
        if (!Protocol::isRecord($raw) || !Protocol::fitsJsonBytes($raw, self::MAX_BYTES)) return null;

        foreach (['report', 'standing'] as $flag) {
            if (Protocol::has($raw, $flag) && !is_bool($raw->{$flag})) return null;
        }

        $request = self::parseSteps($raw, 'request');
        $response = self::parseSteps($raw, 'response');
        if ($request === null || $response === null) return null;

        // A request relay replaces the origin, so a step after it could never run.
        foreach (array_slice($request, 0, -1) as $step) {
            if ($step['do'] === 'relay') return null;
        }

        return ['request' => $request, 'response' => $response, 'report' => ($raw->report ?? false) === true];
    }

    private static function parseSteps($plan, $phase): ?array
    {
        if (!Protocol::has($plan, $phase)) return [];

        return Protocol::parseList($plan->{$phase}, 0, self::MAX_STEPS, function ($raw) use ($phase) {
            if (!Protocol::isRecord($raw)) return null;

            $step = $phase === 'request' ? self::parseRequestStep($raw) : self::parseResponseStep($raw);
            return $step ?? self::unread(Protocol::has($raw, 'must') && $raw->must !== false);
        });
    }

    /** A step not run. Any `must` but an absent or false one is required: what cannot be read may mean what it says. */
    private static function unread($required): array
    {
        return $required ? ['do' => 'unread', 'must' => true] : ['do' => 'unread'];
    }

    /** isRequiredStep: a relay says so by its `onFail`. */
    public static function isRequired(array $step): bool
    {
        return $step['do'] === 'relay' ? ($step['onFail'] ?? null) === 'error' : !empty($step['must']);
    }

    /** Whether a required step cannot run here, which answers 502 before WordPress runs. */
    public static function isUnavailable(array $plan): bool
    {
        foreach (array_merge($plan['request'], $plan['response']) as $step) {
            if ($step['do'] === 'unread' && !empty($step['must'])) return true;
        }

        return false;
    }

    /** unrunResults: each step's outcome in a phase that never ran. */
    public static function unrunOutcomes(array $steps): array
    {
        return array_map(function (array $step) {
            return $step['do'] === 'unread' ? 'unsupported' : 'skipped';
        }, $steps);
    }

    /** requestResults: a relay's outcome is what became of it; every other step this build runs applies. */
    public static function requestOutcomes(array $steps, $relayed): array
    {
        return array_map(function (array $step) use ($relayed) {
            if ($step['do'] === 'unread') return 'unsupported';

            return $step['do'] === 'relay' ? $relayed : 'applied';
        }, $steps);
    }

    /** plannedRequestRelay: the relay a request phase ends with, or null. */
    public static function requestRelay(array $steps): ?array
    {
        $last = end($steps);
        return $last !== false && $last['do'] === 'relay' ? $last : null;
    }

    public static function insertsHtml(array $steps): bool
    {
        return in_array('html.insert', array_column($steps, 'do'), true);
    }

    /** The `steps` of an outcome report. */
    public static function results(array $requestOutcomes, array $responseOutcomes): array
    {
        $results = [];
        foreach (['request' => $requestOutcomes, 'response' => $responseOutcomes] as $phase => $outcomes) {
            foreach ($outcomes as $index => $outcome) $results[] = (object) ['phase' => $phase, 'index' => $index, 'outcome' => $outcome];
        }

        return $results;
    }

    // ── The steps ────────────────────────────────────────────────────────────

    private static function hasReadableMust($raw): bool
    {
        return !Protocol::has($raw, 'must') || is_bool($raw->must);
    }

    private static function withMust(array $step, $raw): array
    {
        return ($raw->must ?? false) === true ? $step + ['must' => true] : $step;
    }

    private static function parseRequestStep($raw): ?array
    {
        if (!self::hasReadableMust($raw)) return null;

        $do = Protocol::prop($raw, 'do');
        if ($do === 'relay') {
            if (!Protocol::hasOnly($raw, ['do', 'to', 'budgetMs', 'onFail', 'carry'])) return null;

            $target = self::parseRelayTarget($raw);
            return $target === null ? null : ['do' => 'relay'] + $target;
        }

        if ($do === 'cookie.remove' || $do === 'query.remove') {
            $name = Protocol::prop($raw, 'name');
            $valid = $do === 'cookie.remove' ? self::isCookieName($name) : self::isQueryName($name);
            return $valid && Protocol::hasOnly($raw, ['do', 'name', 'must']) ? self::withMust(['do' => $do, 'name' => $name], $raw) : null;
        }

        return self::parseHeaderStep($raw, 'request', ['do', 'name', 'value', 'must']);
    }

    private static function parseResponseStep($raw): ?array
    {
        if (!self::hasReadableMust($raw)) return null;

        $conditioned = [];
        if (Protocol::has($raw, 'when')) {
            $when = self::parseCondition($raw->when);
            if ($when === null) return null;
            $conditioned = ['when' => $when];
        }

        $do = Protocol::prop($raw, 'do');
        if ($do === 'relay') {
            if (!Protocol::hasOnly($raw, ['do', 'to', 'budgetMs', 'onFail', 'carry', 'when'])) return null;

            $target = self::parseRelayTarget($raw);
            return $target === null ? null : ['do' => 'relay'] + $target + $conditioned;
        }

        if ($do === 'html.insert') {
            $insert = self::parseHtmlInsert($raw);
            return $insert === null ? null : self::withMust($insert, $raw) + $conditioned;
        }

        $step = self::parseHeaderStep($raw, 'response', ['do', 'name', 'value', 'must', 'when']);
        return $step === null ? null : $step + $conditioned;
    }

    private static function parseHeaderStep($raw, $phase, array $allowed): ?array
    {
        $do = Protocol::prop($raw, 'do');
        $name = Protocol::prop($raw, 'name');
        if (!in_array($do, self::HEADER_STEPS, true) || !Protocol::hasOnly($raw, $allowed)) return null;

        if (!self::isHeaderName($name) || self::isProtectedHeader($phase, $name)) return null;

        if ($do === 'header.remove') return Protocol::has($raw, 'value') ? null : self::withMust(['do' => $do, 'name' => $name], $raw);

        $value = Protocol::prop($raw, 'value');
        if (!self::isHeaderValue($value) || ($name === 'link' && self::linkNamesForbiddenRel($value))) return null;

        return self::withMust(['do' => $do, 'name' => $name, 'value' => $value], $raw);
    }

    private static function isHeaderName($name): bool
    {
        return is_string($name) && preg_match("/^[!#$%&'*+.^_`|~0-9a-z-]{1,256}$/D", $name) === 1;
    }

    /** No line break, so a value can never start another header. */
    private static function isHeaderValue($value): bool
    {
        return is_string($value) && strlen($value) <= self::MAX_VALUE_LENGTH && preg_match('/^[\x20-\x7e\t]*$/D', $value) === 1;
    }

    private static function isCookieName($name): bool
    {
        return is_string($name) && preg_match("/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,256}$/D", $name) === 1 && !Protocol::isNamespaceCookie($name)
            && !Runtime::isWordPressSessionCookie($name);
    }

    private static function isQueryName($name): bool
    {
        return is_string($name) && preg_match('/^[\x21-\x7e]{1,256}$/D', $name) === 1 && !Protocol::isNamespaceParam($name);
    }

    public static function isProtectedHeader($phase, $name): bool
    {
        if ($phase === 'response' && Protocol::startsWith($name, 'access-control-')) return true;

        if (in_array($name, self::HOP_BY_HOP_HEADERS, true)) return true;

        if ($phase === 'response') return in_array($name, self::PROTECTED_RESPONSE_HEADERS, true);

        // PHP names `x_forwarded_for` and `x-forwarded-for` the same, so either spelling is the protected one.
        $asPhpReads = str_replace('_', '-', $name);
        $protected = array_merge(
            self::HOP_BY_HOP_HEADERS,
            self::PROTECTED_REQUEST_HEADERS,
            Protocol::ORIGIN_STRIPPED_HEADERS,
            Protocol::VERDICT_HEADERS,
            Protocol::NEVER_FORWARDED_HEADERS
        );
        if (in_array($asPhpReads, $protected, true)) return true;

        foreach (self::PROTECTED_REQUEST_PREFIXES as $prefix) {
            if (Protocol::startsWith($asPhpReads, $prefix)) return true;
        }

        return false;
    }

    private static function parseCondition($raw): ?array
    {
        if (!Protocol::isRecord($raw) || !Protocol::hasOnly($raw, ['status', 'type'])) return null;

        $condition = [];
        if (Protocol::has($raw, 'status')) {
            $condition['status'] = Protocol::parseList($raw->status, 1, self::MAX_STATUSES, function ($status) {
                return Protocol::wholeNumber($status, 100, 599);
            });
        }
        if (Protocol::has($raw, 'type')) {
            $condition['type'] = Protocol::parseList($raw->type, 1, self::MAX_TYPES, function ($type) {
                return is_string($type) && preg_match('~^[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+$~D', $type) === 1 ? $type : null;
            });
        }

        return in_array(null, $condition, true) ? null : $condition;
    }

    /** parseRelayTarget: a service name, a budget within bounds, a failure route. */
    public static function parseRelayTarget($raw): ?array
    {
        $to = Protocol::prop($raw, 'to');
        if (!is_string($to) || preg_match('/^[a-z][a-z0-9-]{0,31}$/D', $to) !== 1) return null;

        $target = ['to' => $to];
        if (Protocol::has($raw, 'budgetMs')) {
            $target['budgetMs'] = Protocol::wholeNumber($raw->budgetMs, self::RELAY_BUDGET_MIN_MS, self::RELAY_BUDGET_MAX_MS);
            if ($target['budgetMs'] === null) return null;
        }
        foreach (['onFail' => ['error', 'origin'], 'carry' => ['all']] as $name => $known) {
            if (!Protocol::has($raw, $name)) continue;

            if (!in_array($raw->{$name}, $known, true)) return null;
            $target[$name] = $raw->{$name};
        }

        return $target;
    }

    // ── Link relations ───────────────────────────────────────────────────────

    /** namesForbiddenRel: a relation that loads, applies or replaces something on the page beyond a hint. */
    public static function namesForbiddenRel($rel): bool
    {
        return array_intersect(preg_split('/[^a-z]+/', strtolower($rel)), self::FORBIDDEN_LINK_REL) !== [];
    }

    /** linkHeaderNamesForbiddenRel. One PCRE gives up on is refused, not let through. */
    public static function linkNamesForbiddenRel($value): bool
    {
        // The quoted string comes first, so a bracket inside one never starts a target.
        $params = preg_replace_callback('/"(?:\\\\.|[^"\\\\])*+"|<[^>]*+>/', function (array $m) {
            return $m[0][0] === '"' ? $m[0] : '';
        }, $value);
        if ($params === null) return true;

        $found = preg_match_all('/\brel\*?\s*=\s*("(?:\\\\.|[^"\\\\])*+"|[^;,]*)/i', $params, $rels);
        if ($found === false) return true;

        foreach ($rels[1] as $rel) {
            if (self::namesForbiddenRel(preg_replace('/\\\\(.)/', '$1', $rel))) return true;
        }

        return false;
    }

    // ── Page edits ───────────────────────────────────────────────────────────

    /** parseHtmlInsert: one tag from the closed list, or null when any part of it is not exactly what this build reads. */
    public static function parseHtmlInsert($raw): ?array
    {
        $at = Protocol::prop($raw, 'at');
        $tag = Protocol::prop($raw, 'tag');
        if (!in_array($at, self::ANCHORS, true) || !is_string($tag)) return null;

        if ($tag === 'json') {
            $readable = Protocol::hasOnly($raw, ['do', 'at', 'tag', 'json', 'must', 'when']) && Protocol::has($raw, 'json')
                && Protocol::fitsJsonBytes($raw->json, self::INSERT_JSON_MAX_BYTES);
            return $readable ? ['do' => 'html.insert', 'at' => $at, 'tag' => 'json', 'json' => $raw->json] : null;
        }

        if (!isset(self::TAG_ATTRS[$tag]) || !Protocol::hasOnly($raw, ['do', 'at', 'tag', 'attrs', 'must', 'when'])) return null;

        $attrs = self::parseAttrs($tag, Protocol::prop($raw, 'attrs'));
        return $attrs === null ? null : ['do' => 'html.insert', 'at' => $at, 'tag' => $tag, 'attrs' => $attrs];
    }

    private static function parseAttrs($tag, $raw): ?array
    {
        if (!Protocol::isRecord($raw) || !Protocol::hasOnly($raw, self::TAG_ATTRS[$tag])) return null;

        $attrs = [];
        foreach (self::TAG_ATTRS[$tag] as $name) {
            if (!Protocol::has($raw, $name)) continue;

            $value = $raw->{$name};
            $valid = is_string($value) && strlen($value) <= self::INSERT_ATTR_MAX_LENGTH && preg_match('/^[\x20-\x7e]*$/D', $value) === 1;
            if (!$valid) return null;
            $attrs[$name] = $value;
        }

        return self::isSafeTag($tag, $attrs) ? $attrs : null;
    }

    private static function isSafeTag($tag, array $attrs): bool
    {
        if ($tag === 'script') {
            return self::isOwnScript($attrs['src'] ?? null) && ($attrs['type'] ?? 'module') === 'module'
                && ($attrs['async'] ?? '') === '' && ($attrs['defer'] ?? '') === '';
        }
        if ($tag === 'link') {
            return isset($attrs['rel'], $attrs['href']) && preg_match('/^[a-z ]{1,64}$/D', $attrs['rel']) === 1
                && !self::namesForbiddenRel($attrs['rel']) && self::isLinkTarget($attrs['href']);
        }

        return isset($attrs['content']) && isset($attrs['name']) !== isset($attrs['property'])
            && !self::isPageControlMeta($attrs['name'] ?? '');
    }

    /** A script under DNA's prefix on the site's own origin, nothing else: no other host, no scheme, no escape. */
    private static function isOwnScript($src): bool
    {
        return is_string($src) && Protocol::startsWith($src, self::SCRIPT_SOURCE_PREFIX) && self::isPlainPath($src)
            && strpos($src, '..') === false && preg_match('/%2e|%2f|%5c/i', $src) !== 1;
    }

    /** A meta name that overrides a header steps may not touch, or tells a crawler what to do with the page. */
    private static function isPageControlMeta($name): bool
    {
        return preg_match('/^(?:http-equiv|refresh|referrer|robots)$|bot/iD', $name) === 1;
    }

    private static function isLinkTarget($href): bool
    {
        if (self::isPlainPath($href) && !Protocol::startsWith($href, '//')) return true;

        return preg_match('~^https://[A-Za-z0-9\[][^\s/?#\\\\]*(?:[/?#].*)?$~iD', $href) === 1;
    }

    private static function isPlainPath($path): bool
    {
        return preg_match('~^/[A-Za-z0-9\-._\~/%]*$~D', $path) === 1;
    }
}
