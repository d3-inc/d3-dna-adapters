<?php
// The profile, local rules and the request body, checked against the vectors every adapter
// runs (packages/protocol/src/vectors), plus the port's own reject paths.
// Required by unit.php, whose check() and same() it uses.

use D3\Dna\Memory;
use D3\Dna\Protocol as P;
use D3\Dna\Runtime;

function vectors($name)
{
    $file = json_decode(file_get_contents(__DIR__ . '/../../packages/protocol/src/vectors/' . $name));
    // A vector file that lost its cases would otherwise run no checks and pass.
    if (!is_object($file) || (empty($file->cases) && empty($file->groups) && empty($file->requests))) {
        echo "the $name vectors are missing\n";
        exit(1);
    }

    return $file;
}

/** A vector's request as the plugin reads one: its target, header entries and the site's exclusions. */
function facts_of($request, $exclude = null)
{
    $raw = [];
    foreach ((array) ($request->headers ?? []) as $name => $value) $raw[$name] = $value;
    $exclude = $exclude === null ? ['headers' => [], 'cookies' => []] : ['headers' => $exclude->headers, 'cookies' => $exclude->cookies];
    $target = Runtime::requestTarget(['REQUEST_URI' => $request->url]);
    return P::requestFacts($request->method ?? 'GET', $target, P::headerEntries($raw), $exclude);
}

const ALL_ON = ['blocks' => true, 'relays' => true, 'site_sample_rate' => null];
// Mechanisms this build lacks: a profile that `needs` one is refused, a field `ignoredWithout` one is never read.
const BUILD_LACKS = ['standing'];

// ── The shared vectors ───────────────────────────────────────────────────────

foreach (vectors('profile-parse.json')->cases as $case) {
    $valid = $case->valid && array_intersect($case->needs ?? [], BUILD_LACKS) === [];
    if (array_intersect($case->ignoredWithout ?? [], BUILD_LACKS) !== []) $valid = true;
    check(($valid ? 'accepts ' : 'refuses ') . $case->name, (P::parseProfile($case->profile) !== null) === $valid);
}

foreach (vectors('held-values.json')->cases as $case) {
    $raw = (array) $case->headers + (isset($case->cookie) ? ['cookie' => $case->cookie] : []);
    $out = P::forwardAll(P::headerEntries($raw), to_array($case->exclude ?? P::NO_VALUES), P::HEADER_LENGTH_CAPS, to_array($case->send ?? P::NO_VALUES));
    foreach (['headers', 'cookies'] as $kind) same("held values: $case->name: $kind", $out[$kind], (array) $case->expect->{$kind});
    sort($case->expect->held->headers, SORT_STRING);
    same("held values: $case->name: held", $out['held'], $case->expect->held);
    same("held values: $case->name: unlisted", $out['droppedUnlisted'], $case->droppedUnlisted ?? $case->expect->droppedUnlisted ?? ['headers' => false, 'cookies' => false]);
}

foreach (vectors('local-rules.json')->groups as $group) {
    $profile = P::parseProfile($group->profile);
    check("local rules: $group->name: reads the group profile", $profile !== null);
    if ($profile === null) continue;

    foreach ($group->cases as $case) {
        $switches = isset($case->switches)
            ? ['blocks' => $case->switches->blocks, 'relays' => true, 'site_sample_rate' => $case->switches->siteSampleRate]
            : ALL_ON;
        same("local rules: $group->name: $case->name", P::localOutcome($profile, facts_of($case->request, $case->exclude ?? null), $switches), $case->expect);
    }
}

// ── The profile's limits ─────────────────────────────────────────────────────

$rules = [];
for ($i = 0; $i <= P::PROFILE_MAX_RULES; $i++) $rules[] = (object) ['id' => "r$i", 'then' => 'sample', 'rate' => 1, 'match' => new stdClass()];
check('refuses more rules than the limit', P::parseProfile((object) ['id' => 'a', 'rules' => $rules]) === null);
check('takes as many rules as the limit', P::parseProfile((object) ['id' => 'a', 'rules' => array_slice($rules, 1)]) !== null);

$long = '/' . str_repeat('a', P::PROFILE_VALUE_MAX_LENGTH - 1);
$rules = [];
for ($i = 0; $i < 20; $i++) $rules[] = (object) ['id' => "r$i", 'then' => 'block', 'match' => (object) ['path' => (object) ['op' => 'exact', 'value' => $long]]];
check('refuses a profile past its size limit, however it is made up', P::parseProfile((object) ['id' => 'a', 'rules' => $rules]) === null);

foreach ([null, 'a', [], 1] as $raw) check('refuses ' . json_encode($raw), P::parseProfile($raw) === null);
check('gives a profile without a life the default one', P::parseProfile(P::jsonDecode('{"id":"a","rules":[]}'))['ttlSeconds'] === 300);
check('reads a life JSON writes as 300.0 as whole', P::parseProfile(P::jsonDecode('{"id":"a","ttlSeconds":300.0,"rules":[]}'))['ttlSeconds'] === 300);
foreach (['"ttlSeconds":null', '"budgets":null', '"sendBody":null', '"credentials":null', '"sendValues":null',
    '"sendValues":{"headers":null,"cookies":["a"]}', '"sendValues":{"cookies":{"0":"a"}}', '"sendValues":{"cookies":["' . str_repeat('a', 257) . '"]}'] as $field) {
    check("refuses a profile whose $field is not what it reads: a null is present, not absent", P::parseProfile(P::jsonDecode('{"id":"a","rules":[],' . $field . '}')) === null);
}
$wanted = array_fill(0, P::PROFILE_MAX_SEND_BODY + 1, (object) ['path' => (object) ['op' => 'exact', 'value' => '/a']]);
check('refuses more wanted bodies than the limit', P::parseProfile((object) ['id' => 'a', 'rules' => [], 'sendBody' => $wanted]) === null);
check('takes as many wanted bodies as the limit', P::parseProfile((object) ['id' => 'a', 'rules' => [], 'sendBody' => array_slice($wanted, 1)]) !== null);
check('refuses a rule with no match', P::parseProfile(P::jsonDecode('{"id":"a","rules":[{"id":"r","then":"sample","rate":1}]}')) === null);

check('takes a rate that is exactly one request in a whole number', P::sampleRateOf(1 / 3) === 1 / 3 && P::sampleRateOf(1) === 1.0);
check('refuses a rate it would have to round, rather than sample more out than asked', P::sampleRateOf(0.3) === null);
foreach ([0, -1, 1.5, 0.0004, NAN, INF, '0.5', true] as $raw) check('refuses the rate ' . var_export($raw, true), P::sampleRateOf($raw) === null);

// JSON.stringify's numbers, which the size limit counts and the sample-rate header carries.
foreach ([[0.25, '0.25'], [1 / 3, '0.3333333333333333'], [0.001, '0.001'], [1.0, '1'], [1, '1'], [12.5, '12.5'], [1e21, '1e+21'],
    [1e20, '100000000000000000000'], [0.000001, '0.000001'], [1e-7, '1e-7'], [1.5e-7, '1.5e-7'], [-2.5, '-2.5'], [-0.0, '0'],
    [9007199254740993, '9007199254740992'], [123456789012345680000.0, '123456789012345680000'], [1.7976931348623157e308, '1.7976931348623157e+308']] as $n) {
    check('a number as String(n) writes it: ' . $n[1], P::jsNumberText($n[0]) === $n[1], P::jsNumberText($n[0]));
}

// ── Local rules: a request the worker might read another way ─────────────────

$blockOnCookie = function ($name, $test) {
    return ['id' => 'p', 'ttlSeconds' => 60, 'rules' => [['id' => 'cookie', 'then' => 'block', 'match' => ['path' => ['op' => 'exact', 'value' => '/a'], 'cookie' => [$name => $test]]]]];
};
$cookieFacts = function ($cookie) {
    return facts_of((object) ['url' => 'https://example.com/a', 'headers' => (object) ['cookie' => $cookie]]);
};
check('never matches a cookie of ours, even on a profile built without the parser',
    P::localOutcome($blockOnCookie('__Host-d3pay', ['op' => 'present']), $cookieFacts('__Host-d3pay=x'), ALL_ON) === ['kind' => 'none']);
same('reads the first of a repeated cookie, as forwarding does',
    P::localOutcome($blockOnCookie('role', ['op' => 'exact', 'value' => 'admin']), $cookieFacts('role=user; role=admin'), ALL_ON), ['kind' => 'none']);
same('a cookie named like a number is still matched by its name',
    P::localOutcome($blockOnCookie('7', ['op' => 'present']), $cookieFacts('7=x'), ALL_ON), ['kind' => 'block', 'ruleId' => 'cookie']);

$noToken = P::parseProfile(P::jsonDecode('{"id":"p","rules":[{"id":"no-auth","then":"block","match":{"path":{"op":"prefix","value":"/admin"},"header":{"x-token":{"op":"absent"}}}}]}'));
same('holds absent on a request with few headers', P::localOutcome($noToken, facts_of((object) ['url' => 'https://example.com/admin']), ALL_ON), ['kind' => 'block', 'ruleId' => 'no-auth']);
$padded = new stdClass();
for ($i = 0; $i < 200; $i++) $padded->{"x-pad-$i"} = '1';
same('never holds absent where forwarding could have dropped the name unnamed',
    P::localOutcome($noToken, facts_of((object) ['url' => 'https://example.com/admin', 'headers' => $padded]), ALL_ON), ['kind' => 'none']);

foreach (['/a%2Fb', '/a%20b', '/a\\b', '/a;b', "/caf\xc3\xa9", 'relative', "/a\x01b"] as $path) {
    check('leaves the path ' . json_encode($path, JSON_INVALID_UTF8_SUBSTITUTE) . ' to the worker', P::canonicalLocalPath($path) === null);
}
$adminBlock = P::parseProfile(P::jsonDecode('{"id":"p","rules":[{"id":"admin","then":"block","match":{"path":{"op":"prefix","value":"/admin"}}}]}'));
foreach (['/admin/{x}', '/admin/a^b', '/admin/`x`', '/admin/"x"', '/admin/<x>'] as $path) {
    same('never blocks ' . $path . ', which URL parsing hands the worker escaped',
        P::localOutcome($adminBlock, facts_of((object) ['url' => 'https://example.com' . $path]), ALL_ON), ['kind' => 'none']);
}
check('reads a plain path as the worker does', P::canonicalLocalPath('/a/./b//c/../d') === '/a/b/d');
check('a path above the root stays at the root', P::canonicalLocalPath('/../../.env') === '/.env');

// ── Credentials, the body and the payload ────────────────────────────────────

$priced = P::parseProfile(P::jsonDecode('{"id":"p","rules":[],"credentials":[{"header":{"x-site-pay":{"op":"present"}}},{"cookie":{"site-pass":{"op":"prefix","value":"v1."}}}],'
    . '"sendBody":[{"path":{"op":"prefix","value":"/api"},"method":["POST"]},{"path":{"op":"exact","value":"/mcp"}}]}'));
$at = function ($headers, $url = 'https://example.com/mcp') {
    return facts_of((object) ['url' => $url, 'method' => 'POST', 'headers' => (object) $headers]);
};
check('a profile credential on a header makes the request pay', P::presentsProfileCredential($priced, $at(['x-site-pay' => '1'])));
check('a profile credential on a cookie makes the request pay', P::presentsProfileCredential($priced, $at(['cookie' => 'site-pass=v1.abc'])));
check('a cookie that does not match pays nothing', !P::presentsProfileCredential($priced, $at(['cookie' => 'site-pass=v2.abc'])));
check('no profile, no credential of its own', !P::presentsProfileCredential(null, $at(['x-site-pay' => '1'])));
check('a credential the site excluded never pays', !P::presentsProfileCredential($priced, facts_of(
    (object) ['url' => 'https://example.com/a', 'headers' => (object) ['x-site-pay' => '1']],
    (object) ['headers' => ['x-site-pay'], 'cookies' => []]
)));

$asksFor = function ($path, $method = 'POST') use ($priced) {
    return P::profileAsksForBody($priced, facts_of((object) ['url' => 'https://example.com' . $path, 'method' => $method]));
};
check('body: the profile asks where any one of its matches holds', $asksFor('/api/x') && $asksFor('/mcp', 'GET'));
check('body: not on another path, nor where one test of a match fails', !$asksFor('/other') && !$asksFor('/api/x', 'PUT'));
check('body: no profile, nor one without the field, asks', !P::profileAsksForBody(null, $at([]))
    && !P::profileAsksForBody(P::parseProfile(P::jsonDecode('{"id":"p","rules":[]}')), $at([])));

$field = function (array $body, $asked = true, $allowed = true) {
    return P::requestBodyField($body, $asked, $allowed);
};
same('body: any body goes as base64, bytes that are no text included', $field(['data' => "\x00\xff\xfe"]), ['base64' => 'AP/+']);
same('body: an empty one asked for is empty, so DNA is not left to ask again', $field(['data' => '']), ['base64' => '']);
check('body: not asked for, no field', $field(['data' => 'a'], false) === null);
check('body: one at the cap goes whole', strlen(base64_decode($field(['data' => str_repeat('x', P::SEND_BODY_MAX_BYTES)])['base64'])) === P::SEND_BODY_MAX_BYTES);
same('body: one past the cap is named, never cut', $field(['data' => str_repeat('x', P::SEND_BODY_MAX_BYTES + 1)]), ['omitted' => 'too-large']);
same('body: so is one PHP only streamed', $field(['streamed' => []]), ['omitted' => 'too-large']);
same('body: one PHP kept no bytes of is never called empty', $field(['unavailable' => true, 'too_large' => false]), ['omitted' => 'unreadable']);
same('body: past the cap it is too large, readable or not', $field(['unavailable' => true, 'too_large' => true]), ['omitted' => 'too-large']);
same('body: one cut short is unreadable, never sent as the whole', $field(['data' => '{"a":', 'cut' => true]), ['omitted' => 'unreadable']);
check('body: cut short is fewer bytes than declared', Runtime::isCutShort(['CONTENT_LENGTH' => '9'], '{"a":')
    && !Runtime::isCutShort(['CONTENT_LENGTH' => '5'], '{"a":') && !Runtime::isCutShort([], '{"a":'));
foreach ([true, false] as $asked) {
    same('body: a site that keeps bodies back says so, asked or not', $field(['data' => 'secret'], $asked, false), ['omitted' => 'site']);
}

$form = 'multipart/form-data; boundary=b';
check('body: a declared length is a body, whatever its type', Runtime::hadBody(['CONTENT_LENGTH' => '5'], 'text/plain', [], []));
check('body: a chunked upload PHP parsed is one, with no length declared', Runtime::hadBody([], $form, ['a' => '1'], [])
    && Runtime::hadBody([], $form, [], ['f' => []]) && Runtime::hadBody(['HTTP_TRANSFER_ENCODING' => 'chunked'], $form, [], []));
check('body: a request without one has none', !Runtime::hadBody([], null, [], []) && !Runtime::hadBody(['CONTENT_LENGTH' => '0'], $form, [], []));

foreach ([[null, true], ['true', true], ['', true], ['no', true], ['false', false], [' FALSE ', false]] as $case) {
    check('DNA_SEND_BODY ' . json_encode($case[0]) . ' reads as ' . json_encode($case[1]), P::settings(function ($name) use ($case) {
        return $name === 'DNA_SEND_BODY' ? $case[0] : null;
    })['send_body'] === $case[1]);
}

// ── Held values ──────────────────────────────────────────────────────────────

$heldOf = function ($cookie, array $send = P::NO_VALUES) {
    return P::forwardAll(P::headerEntries(['cookie' => $cookie]), P::NO_VALUES, P::HEADER_LENGTH_CAPS, $send);
};
$onWire = function (array $forwarded) {
    return P::encodePayload(['url' => '/', 'host' => 'h', 'headers' => [], 'cookies' => $forwarded['cookies'], 'held' => $forwarded['held']]);
};
check('held: a cookie named like a number goes as a name, in a list', strpos($onWire($heldOf('7=x; a.b=y')), '"held":{"headers":[],"cookies":["7","a.b"]}') !== false, $onWire($heldOf('7=x; a.b=y')));
check('held: and with its value when asked for', strpos($onWire($heldOf('7=x', ['headers' => [], 'cookies' => ['7']])), '"cookies":{"7":"x"}') !== false);
check('held: the list stays a list past a name too long to send', strpos($onWire($heldOf(str_repeat('c', 257) . '=1; a=1')), '"cookies":["a"]') !== false);
check('held: a name past ASCII goes as the code points fetch reads', strpos($onWire($heldOf("caf\xe9=1")), "\"caf\u{e9}\"") !== false);
$overlong = $heldOf('tier=' . str_repeat('v', P::FORWARDED_VALUE_MAX_LENGTH + 1), ['headers' => [], 'cookies' => ['tier']]);
check('held: a value asked for past its cap is dropped, not held', $overlong['droppedCookies'] === ['tier'] && $overlong['held'] === P::NO_VALUES);

$heldSettings = P::settings(function ($name) {
    return ['DNA_SEND_HEADERS' => ' X-Api-Key, x-api-key', 'DNA_SEND_COOKIES' => 'Tier, tier'][$name] ?? null;
});
same('DNA_SEND_HEADERS reads lowercase, DNA_SEND_COOKIES as written', $heldSettings['send_values'], ['headers' => ['x-api-key'], 'cookies' => ['Tier', 'tier']]);

$named = P::parseProfile(P::jsonDecode('{"id":"p","rules":[],"sendValues":{"headers":["x-api-key"]}}'));
$valuesOf = function ($again) {
    return P::againAsksForValues(P::jsonDecode('{"action":"pass","again":' . $again . '}'));
};
same('held: a call sends what the site, the profile and an again name', P::valuesToSend($heldSettings['send_values'], $named, ['headers' => [], 'cookies' => ['plan']]),
    ['headers' => ['x-api-key', 'x-api-key'], 'cookies' => ['Tier', 'tier', 'plan']]);
same('held: without a profile, the site\'s alone', P::valuesToSend(['headers' => ['x-a'], 'cookies' => []], null), ['headers' => ['x-a'], 'cookies' => []]);
same('again: skips a name it may not ask for, and keeps the rest', $valuesOf('{"send":["later","values"],"values":{"headers":["authorization","X-Api-Key",1,"x-api-key"],"cookies":["__Host-d3pay","tier"]}}'),
    ['headers' => ['x-api-key'], 'cookies' => ['tier']]);
$many = array_map(function ($i) {
    return "c$i";
}, range(0, 32));
check('again: stops at 32 names of a kind', $valuesOf(json_encode(['send' => ['values'], 'values' => ['cookies' => array_merge([1], $many)]]))['cookies'] === array_slice($many, 0, 32));
foreach (['{"values":{"cookies":["tier"]}}', '{"send":["body"],"values":{"cookies":["tier"]}}', '{"send":["values"]}', '{"send":"values","values":{"cookies":["tier"]}}',
    '{"send":["values"],"values":["tier"]}', '{"send":["values"],"values":{"cookies":"tier"}}', '{"send":["values"],"values":null}'] as $json) {
    check("again: $json asks for no value", $valuesOf($json) === P::NO_VALUES);
}

$payload = P::withProfile(['requestId' => 'r'], $priced, ['base64' => 'AP/+']);
same('payload: the profile id and the body', $payload, ['requestId' => 'r', 'profileId' => 'p', 'body' => ['base64' => 'AP/+']]);
same('payload: a second call under no profile sends neither', P::withProfile($payload, null, null), ['requestId' => 'r']);
check('payload: the body goes as a JSON object', strpos(P::encodePayload(['url' => '/mcp', 'host' => 'h', 'headers' => []] + $payload), '"body":{"base64":"AP/+"}') !== false);

// ── Sampling, budgets and again ──────────────────────────────────────────────

check('sampling: a rate of 1 always sends', P::drawSampleRate(1, false, [], '/a', 0.99) === 1.0);
check('sampling: a request drawn in is sent at its rate', P::drawSampleRate(0.25, false, [], '/a', 0.1) === 0.25);
check('sampling: a request drawn out is skipped', P::drawSampleRate(0.25, false, [], '/a', 0.3) === null);
check('sampling: only a request the draw could skip may take the once-a-minute call', P::mayBeSkipped(0.25, [], '/a')
    && !P::mayBeSkipped(1.0, [], '/a') && !P::mayBeSkipped(0.25, ['signature' => 'x'], '/a')
    && !P::mayBeSkipped(0.25, [], '/x/../.well-known/d3/pay'));
check('sampling: a paying request is never skipped', P::drawSampleRate(0.001, true, [], '/a', 0.99) === 1.0);
check('sampling: a signed request is never skipped', P::drawSampleRate(0.001, false, ['signature-input' => 'x'], '/a', 0.99) === 1.0);
check('sampling: DNA\'s own endpoints are never skipped', P::drawSampleRate(0.001, false, [], '/.well-known/d3/check', 0.99) === 1.0
    && P::drawSampleRate(0.001, false, [], '/.well-known/poppy.json', 0.99) === 1.0);
check('sampling: DNA\'s own endpoints behind dot segments are never skipped', P::drawSampleRate(0.001, false, [], '/x/../.well-known/poppy.json', 0.99) === 1.0
    && P::drawSampleRate(0.001, false, [], '/a/./..//.well-known/d3/check', 0.99) === 1.0);
check('sampling: nor one URL parsing would leave escaped', P::drawSampleRate(0.001, false, [], '/.well-known/d3/%61', 0.99) === 1.0);
check('sampling: a path that only names DNA\'s endpoint deeper is drawn', P::drawSampleRate(0.001, false, [], '/x/.well-known/poppy.json', 0.99) === null);
check('sampling: a sample rule sets the rate, nothing else leaves the site\'s', P::sampleRateFor(['kind' => 'sample', 'ruleId' => 'r', 'rate' => 0.5], 1.0) === 0.5
    && P::sampleRateFor(['kind' => 'none'], 0.25) === 0.25);

$siteBudgets = function (array $chosen) {
    return ['timeout_ms' => 5000, 'payment_timeout_ms' => 15000, 'chosen_by_site' => $chosen + ['timeout_ms' => false, 'payment_timeout_ms' => false]];
};
$withBudgets = ['budgets' => ['decisionMs' => 3000, 'payingMs' => 60000]];
same('budgets: the profile\'s, held within bounds', P::decisionBudgets($siteBudgets([]), $withBudgets), ['timeout_ms' => 3000, 'payment_timeout_ms' => 25000]);
check('budgets: never moves a budget the site set itself', P::decisionBudgets($siteBudgets(['timeout_ms' => true, 'payment_timeout_ms' => true]), $withBudgets) === ['timeout_ms' => 5000, 'payment_timeout_ms' => 15000]);
same('budgets: the site\'s without a profile', P::decisionBudgets($siteBudgets([]), null), ['timeout_ms' => 5000, 'payment_timeout_ms' => 15000]);

$budgets = ['timeout_ms' => 5000, 'payment_timeout_ms' => 15000];
$dnaSets = ['timeout_ms' => false, 'payment_timeout_ms' => false];
$again = function ($json, $paying = false, $chosen = null) use ($budgets, $dnaSets) {
    return P::againBudgetMs(P::jsonDecode($json), $paying, $budgets, $chosen ?? $dnaSets);
};
$asks = function ($json) {
    return P::asksAgain(P::jsonDecode($json));
};
check('again: a pass with no again is final', $asks('{"action":"pass"}') === false);
check('again: a pass asks with an object', $asks('{"action":"pass","again":{}}') === true);
check('again: null, true or a list is no again', !$asks('{"action":"pass","again":null}') && !$asks('{"action":"pass","again":true}')
    && !$asks('{"action":"pass","again":[]}'));
check('again: never on a block', $asks('{"action":"block","again":{"budgetMs":3000}}') === false);
check('again: never beside a payment, even an empty one', $asks('{"action":"pass","payment":null,"again":{"budgetMs":3000}}') === false);
check('again: within the budget asked', $again('{"action":"pass","again":{"budgetMs":3000}}') === 3000);
check('again: held between the bounds', $again('{"action":"pass","again":{"budgetMs":50}}') === 1000 && $again('{"action":"pass","again":{"budgetMs":99999}}') === 10000);
check('again: a paying request\'s bounds', $again('{"action":"pass","again":{"budgetMs":50}}', true) === 5000);
check('again: without a number, the request\'s own budget', $again('{"action":"pass","again":{}}') === 5000 && $again('{"action":"pass","again":{}}', true) === 15000);
check('again: a budget the site set wins', $again('{"action":"pass","again":{"budgetMs":3000}}', false, ['timeout_ms' => true, 'payment_timeout_ms' => false]) === 5000
    && $again('{"action":"pass","again":{"budgetMs":6000}}', true, ['timeout_ms' => false, 'payment_timeout_ms' => true]) === 15000);
check('again: a site budget of the other kind does not', $again('{"action":"pass","again":{"budgetMs":6000}}', true, ['timeout_ms' => true, 'payment_timeout_ms' => false]) === 6000);

$sends = function ($again) {
    return P::againAsksForBody(P::jsonDecode('{"action":"pass","again":' . $again . '}'));
};
check('again: asks for the body by name, beside names this build does not know', $sends('{"send":["body"]}') && $sends('{"send":["tls","body"]}'));
check('again: an unknown name, or a send that is no list, asks for nothing', !$sends('{"send":["tls"]}') && !$sends('{"send":"body"}')
    && !$sends('{"send":{"0":"body"}}') && !$sends('{"send":[true]}') && !$sends('{"send":null}') && !$sends('{}'));

foreach (vectors('profile-host.json')->cases as $case) {
    same('profileHostOf: ' . $case->name, P::profileHostOf($case->host), $case->expect);
}

// ── The profile held per host ────────────────────────────────────────────────

$host = 'unit-' . uniqid() . '.example';
$decision = function ($json) {
    return P::jsonDecode($json);
};
check('store: a decision without a profile changes nothing', Runtime::takeProfile($host, $decision('{"action":"pass"}')) === 'none' && Runtime::heldProfile($host) === null);
check('store: a profile is taken and held for the host', Runtime::takeProfile($host, $decision('{"action":"pass","profile":{"id":"p1","rules":[]}}')) === 'taken'
    && Runtime::heldProfile($host)['id'] === 'p1');
check('store: by the host in any case, as a URL names it', Runtime::heldProfile(strtoupper($host))['id'] === 'p1');
check('store: never for another host', Runtime::heldProfile("other-$host") === null);
check('store: one this build cannot read is refused, and the old one goes too',
    Runtime::takeProfile($host, $decision('{"action":"pass","profile":{"id":"p2","rules":[{"id":"r","then":"later","match":{}}]}}')) === 'refused' && Runtime::heldProfile($host) === null);
Runtime::takeProfile($host, $decision('{"action":"pass","profile":{"id":"p3","rules":[]}}'));
check('store: a null profile drops the one held', Runtime::takeProfile($host, $decision('{"action":"pass","profile":null}')) === 'dropped' && Runtime::heldProfile($host) === null);

Runtime::takeProfile($host, $decision('{"action":"pass","profile":{"id":"p4","rules":[]}}'));
$settings = new ReflectionProperty(Runtime::class, 'settings');
if (PHP_VERSION_ID < 80100) $settings->setAccessible(true);
$own = Runtime::settings();
$settings->setValue(null, ['api_key' => 'another-key'] + $own);
check('store: a profile sent for another key is not used', Runtime::heldProfile($host) === null);
$settings->setValue(null, $own);
check('store: and is by the key it was sent for', Runtime::heldProfile($host)['id'] === 'p4');

$site = 'site-' . uniqid() . '.example';
$other = 'other-' . uniqid() . '.example';
$slotOf = function ($name) {
    return hexdec(substr(hash('sha256', $name), 0, 6)) % 256;
};
for ($port = 1; $slotOf("$other:$port") !== $slotOf($site); $port++);
Runtime::takeProfile($site, $decision('{"action":"pass","profile":{"id":"site","rules":[]}}'));
Runtime::takeProfile("$other:$port", $decision('{"action":"pass","profile":{"id":"other","rules":[]}}'));
check('store: a port a visitor names is the host DNA read, so it never takes another host\'s slot', Runtime::heldProfile($site)['id'] === 'site'
    && Runtime::heldProfile(strtoupper($other) . '.:8443')['id'] === 'other');

$answerOf = function ($answer) {
    return $answer === null ? null : [$answer['status'], $answer['mode'], json_decode((string) $answer['body'], true)['ruleId'] ?? null];
};
same('failed call: a refresh turn that fails answers the block it stood in for', $answerOf(P::failedCallAnswer('blocked-rule', false, 'open')), [403, 'local-block', 'blocked-rule']);
check('failed call: the same 403 a local block gives', P::failedCallAnswer('blocked-rule', false, 'open') === P::localBlockAnswer('blocked-rule'));
same('failed call: even on a paying request, as the rule answers before any call', $answerOf(P::failedCallAnswer('blocked-rule', true, 'open')), [403, 'local-block', 'blocked-rule']);
same('failed call: a paying request never falls open', $answerOf(P::failedCallAnswer(null, true, 'open')), [502, 'fail-closed', null]);
same('failed call: fail-closed blocks', $answerOf(P::failedCallAnswer(null, false, 'closed'))[1], 'fail-closed');
check('failed call: otherwise WordPress serves it', P::failedCallAnswer(null, false, 'open') === null);

$heldBefore = P::parseProfile(P::jsonDecode('{"id":"old","rules":[]}'));
check('again: the second call goes under the profile the answer carried, not one read back from storage',
    P::profileAfterDecision($decision('{"action":"pass","again":{},"profile":{"id":"new","rules":[]}}'), $heldBefore)['id'] === 'new');
check('again: under the one held when the answer carried none', P::profileAfterDecision($decision('{"action":"pass","again":{}}'), $heldBefore)['id'] === 'old');
check('again: under none when the answer dropped it or sent one this build refuses',
    P::profileAfterDecision($decision('{"action":"pass","again":{},"profile":null}'), $heldBefore) === null
    && P::profileAfterDecision($decision('{"action":"pass","again":{},"profile":{"id":"x"}}'), $heldBefore) === null);

$kept = 'unit memory ' . uniqid();
Memory::remember($kept, "two\nlines", 60);
check('memory: a value is kept whole for its seconds', Memory::recall($kept, 60) === "two\nlines");
Memory::remember($kept, 'gone', -1);
check('memory: a value past its seconds is gone', Memory::recall($kept, 60) === null);
check('memory: a value never kept is null', Memory::recall("$kept never", 60) === null);

// The CLI has no APCu, so these are the files a shared temp directory holds. Run as root, as in Docker.
$privateMethod = function ($class, $name) {
    $method = new ReflectionMethod($class, $name);
    if (PHP_VERSION_ID < 80100) $method->setAccessible(true);
    return $method;
};
$fileOf = function ($key) use ($privateMethod) {
    return $privateMethod(Memory::class, 'file')->invoke(null, $key);
};
$otherUser = 4242;
Memory::remember($kept, 'mine', 60);
check('memory: a value is kept in a file only this user reads', (fileperms($fileOf($kept)) & 0777) === 0600, decoct(fileperms($fileOf($kept)) & 0777));
check('memory: in a directory of its own only this user enters', Memory::isPrivateDirectory(dirname($fileOf($kept))), dirname($fileOf($kept)));
check('memory: never in the shared temp directory itself', dirname($fileOf($kept)) !== rtrim(sys_get_temp_dir(), '/'));
$shared = sys_get_temp_dir() . '/d3-dna-unit-' . uniqid();
mkdir($shared, 0777);
chmod($shared, 0777);
check('memory: a directory others may write is not private', !Memory::isPrivateDirectory($shared));
chmod($shared, 0700);
chown($shared, $otherUser);
check('memory: nor one another user owns', !Memory::isPrivateDirectory($shared));
rmdir($shared);
chown($fileOf($kept), $otherUser);
clearstatcache();
check('memory: a value in a file another user owns is never read', Memory::recall($kept, 60) === null);
check('memory: nor is a flag', !Memory::holds($kept, 60));
file_put_contents($fileOf($kept), (time() + 86400) . "\nplanted");
chown($fileOf($kept), 0);
clearstatcache();
check('memory: a value claiming more time than it may hold is never read', Memory::recall($kept, 3600) === null);
Memory::drop($kept);

$planted = 'planted-' . uniqid() . '.example';
Runtime::takeProfile($planted, $decision('{"action":"pass","profile":{"id":"real","ttlSeconds":60,"rules":[]}}'));
$slotOf = $privateMethod(Runtime::class, 'profileSlot');
$first = 'first.example';
for ($n = 0; $slotOf->invoke(null, "twin$n.example") !== $slotOf->invoke(null, $first); $n++);
putenv("DNA_HOSTS=$first,twin$n.example");
check('store: two hosts the site lists never share a slot, so one\'s calls never stand for the other\'s',
    $slotOf->invoke(null, "twin$n.example") !== $slotOf->invoke(null, $first));
putenv('DNA_HOSTS');

$profileFile = $fileOf('profile ' . $privateMethod(Runtime::class, 'profileSlot')->invoke(null, $planted));
$record = file_get_contents($profileFile);
check('store: the profile held, read back', Runtime::heldProfile($planted)['id'] === 'real');
file_put_contents($profileFile, (time() + 86400) . substr($record, strpos($record, "\n")));
check('store: a profile file claiming a life past the longest ttl is not the held profile', Runtime::heldProfile($planted) === null);
file_put_contents($profileFile, $record);
chown($profileFile, $otherUser);
clearstatcache();
check('store: nor a profile file another user owns', Runtime::heldProfile($planted) === null);
@unlink($profileFile);
