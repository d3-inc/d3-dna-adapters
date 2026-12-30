<?php
// The relay, checked against the cases every adapter runs (packages/protocol/src/vectors/relay.json), plus what this
// build refuses to send or to show. Required by unit.php, after profile.php, whose vectors() it uses.

use D3\Dna\Plan;
use D3\Dna\Protocol as P;
use D3\Dna\Relay;
use D3\Dna\Runtime;

$relay_settings = function (array $env) {
    return P::settings(function ($name) use ($env) {
        return ($env + ['DNA_API_KEY' => ' key '])[$name] ?? null;
    });
};

// ── The shared cases ─────────────────────────────────────────────────────────

$cases = vectors('relay.json');
$sent_headers = function ($case) use ($relay_settings) {
    $endpoint = Relay::endpoint($relay_settings(['DNA_RELAY_CARRY' => $case->carryAllowed ? 'true' : null]));
    $target = Plan::parseRelayTarget($case->target);
    return Relay::requestHeaders([
        'method' => $case->method,
        'uri' => $case->uri,
        'host' => 'www.example.com',
        'ip' => '203.0.113.7',
        'headers' => P::lookup(P::headerEntries((array) $case->headers)),
        'exclude' => to_array($case->exclude),
    ], $endpoint, $target);
};
foreach ($cases->requests as $case) {
    same("relay: sends: $case->name", $sent_headers($case), ['authorization' => 'Bearer key'] + (array) $case->sent);
}

$shown = function (array $headers) {
    $lines = [];
    foreach ($headers as $name => $value) $lines[] = "$name: $value";
    $served = Relay::servedHeaders($lines);
    return $served === null ? null : headers_object($served);
};
foreach ($cases->answers as $case) {
    $served = $shown((array) $case->headers);
    check("relay: answers: $case->name", ($served === null) === ($case->served === null), $served);
    foreach ((array) $case->served as $name => $value) {
        check("relay: answers: $case->name: $name", ($served[$name] ?? null) === $value, $served);
    }
}

foreach ($cases->fallbacks as $case) {
    $target = ['to' => 'markdown'] + ($case->onFail === null ? [] : ['onFail' => $case->onFail]);
    $name = "relay: a failed $case->method with onFail " . json_encode($case->onFail) . ' may reach WordPress: ' . json_encode($case->origin);
    check($name, Relay::canFallBackToOrigin($case->method, $target) === $case->origin);
}

$hopping = Relay::requestHeaders([
    'method' => 'GET',
    'uri' => '/',
    'host' => 'www.example.com',
    'ip' => null,
    'headers' => ['connection' => 'keep-alive, X-Hop', 'x-hop' => '1', 'x-kept' => '1'],
    'exclude' => ['headers' => [], 'cookies' => []],
], Relay::endpoint($relay_settings([])), ['to' => 'markdown']);
check('relay: sends no header Connection names', !isset($hopping['x-hop']) && $hopping['x-kept'] === '1', $hopping);

// ── Where a relay goes ───────────────────────────────────────────────────────

$url_for = function ($endpoint, array $env = []) use ($relay_settings) {
    return Relay::endpoint($relay_settings($env + ['DNA_ENDPOINT' => $endpoint]))['url'] ?? null;
};
check('relay: goes beside the decision URL', $url_for('https://edge-api.d3.com/v1/decision?x=1') === 'https://edge-api.d3.com/v1/relay'
    && $url_for('https://dna.example:8443') === 'https://dna.example:8443/v1/relay');
foreach (['http://edge-api.d3.com/v1/decision', 'https://user:pass@edge-api.d3.com/v1/decision', 'https://edge-api.d3.com\\@evil.example/', ''] as $endpoint) {
    check('relay: never to ' . json_encode($endpoint), $url_for($endpoint) === null);
}
check('relay: never without a key', $url_for('https://edge-api.d3.com/', ['DNA_API_KEY' => '']) === null);
check('relay: not where the site turned it off', $url_for('https://edge-api.d3.com/', ['DNA_RELAY' => 'false']) === null
    && $url_for('https://edge-api.d3.com/', ['DNA_RELAY' => 'true']) !== null);
foreach (['true' => true, '1' => false, 'yes' => false, '' => false] as $value => $allowed) {
    check('relay: DNA_RELAY_CARRY ' . json_encode((string) $value) . ' allows a carry: ' . json_encode($allowed), $relay_settings(['DNA_RELAY_CARRY' => (string) $value])['relay_carry'] === $allowed);
}

// ── What it never sends or shows ─────────────────────────────────────────────

$open = Relay::endpoint($relay_settings(['DNA_RELAY_CARRY' => 'true']));
$carried = Relay::requestHeaders([
    'method' => 'GET',
    'uri' => '/',
    'host' => 'h',
    'ip' => null,
    'headers' => ['cookie' => "sid=1; wordpress_logged_in_x=admin; __Host-d3visitor=v; a=1", 'cf-access-client-secret' => 's', 'cf-access-client-id' => 'i',
        'cf-access-jwt-assertion' => 'j', 'x-vercel-oidc-token' => 'o', 'mcp-param-dna-key' => 'k', 'proxy-authorization' => 'p', 'x-api-key' => 'k'],
    'exclude' => ['headers' => [], 'cookies' => ['sid', 'wordpress_logged_in_x']],
], $open, ['to' => 'a', 'carry' => 'all']);
check('relay: a carry never opens a platform credential, the MCP key or a cookie kept back', array_keys($carried) === [
    'authorization', 'x-d3-relay-service', 'x-d3-method', 'x-d3-host', 'x-d3-uri', 'x-api-key', 'cookie',
] && $carried['cookie'] === 'a=1', $carried);

$forged = Relay::requestHeaders([
    'method' => 'GET',
    'uri' => '/',
    'host' => 'h',
    'ip' => null,
    'headers' => P::lookup(Runtime::headerEntriesFromServer(['HTTP_X_D3_CARRY_AUTHORIZATION' => 'Bearer forged', 'HTTP_X_D3_HOST' => 'evil.example', 'HTTP_D3PAY_SESSION' => 'f'])),
    'exclude' => P::NO_VALUES,
], $open, ['to' => 'a', 'carry' => 'all']);
check('relay: a visitor never names a header of ours, a carried login among them, in either spelling PHP reads', !isset($forged['x-d3-carry-authorization'])
    && !isset($forged['d3pay-session']) && $forged['x-d3-host'] === 'h', $forged);

$served = Relay::servedHeaders(['X-D3-Relay: served', 'Set-Cookie: a=1', 'Set-Cookie: b=2', 'X-Accel-Redirect: /etc/passwd', 'Status: 500', "X-Bad: a\rb", 'no colon', 'x y: 1']);
same('relay: shows every cookie, and nothing the web server would act on or that is no header', $served, [['set-cookie', 'a=1'], ['set-cookie', 'b=2'], ['x-d3-edge', 'relay']]);
check('relay: an answer marked twice is not served', Relay::servedHeaders(['x-d3-relay: served', 'x-d3-relay: served']) === null);

$lines = Relay::curlHeaders(['x-empty' => '', 'expect' => '100-continue', 'accept' => 'a/b']);
check('relay: curl adds no header of its own and sends an empty one', $lines === ['Expect:', 'content-type:', 'x-empty;', 'accept: a/b'], $lines);

check('relay: a body PHP kept no bytes of, or one cut short, cannot go whole', !Runtime::canRelay('POST', ['unavailable' => true]) && !Runtime::canRelay('PUT', ['data' => 'a', 'cut' => true]));
check('relay: any other can, and a GET sends none', Runtime::canRelay('POST', ['data' => 'a', 'cut' => false]) && Runtime::canRelay('GET', ['unavailable' => true]));

// ── A relay rule ─────────────────────────────────────────────────────────────

$rules = P::parseProfile(P::jsonDecode('{"id":"p","rules":['
    . '{"id":"r","then":"relay","to":"markdown","budgetMs":2000,"onFail":"error","match":{"path":{"op":"contains","value":"txt"}}},'
    . '{"id":"b","then":"block","match":{"path":{"op":"prefix","value":"/a"}}}]}'));
$outcome = function ($path, $relays) use ($rules) {
    return P::localOutcome($rules, facts_of((object) ['url' => "https://example.com$path"]), ['relays' => $relays] + ALL_ON);
};
same('relay rule: names its service', $outcome('/a/txt', true), ['kind' => 'relay', 'ruleId' => 'r', 'target' => ['to' => 'markdown', 'budgetMs' => 2000, 'onFail' => 'error']]);
same('relay rule: skipped where none can run, so the next rule decides', $outcome('/a/txt', false), ['kind' => 'block', 'ruleId' => 'b']);
foreach (['/robots.txt', '/llms.txt', '/.well-known/a.txt', '/%74xt'] as $path) {
    same("relay rule: never answers for $path", $outcome($path, true), ['kind' => 'none']);
}

$paused = 'paused-' . uniqid() . '.example';
$pause = new ReflectionMethod(Runtime::class, 'pauseRelays');
if (PHP_VERSION_ID < 80100) $pause->setAccessible(true);
check('relay pause: none at first', !Runtime::relaysPaused($paused));
$pause->invoke(null, $paused);
check('relay pause: a failed relay stops the host\'s relays, by any spelling of it', Runtime::relaysPaused(strtoupper($paused) . ':8443'));
check('relay pause: and no other host\'s', !Runtime::relaysPaused("other-$paused"));

same('relay: its own outcome, beside the steps that ran', Plan::requestOutcomes([['do' => 'unread'], ['do' => 'header.set'], ['do' => 'relay']], 'failed'), ['unsupported', 'applied', 'failed']);
check('relay: a plan that ends in one names it, and one that does not names none', Plan::requestRelay([['do' => 'unread'], ['do' => 'relay', 'to' => 'a']])['to'] === 'a'
    && Plan::requestRelay([['do' => 'unread']]) === null && Plan::requestRelay([]) === null);
