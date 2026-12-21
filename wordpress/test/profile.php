<?php
// The profile, local rules and lift, checked against the vectors every adapter
// runs (packages/protocol/src/vectors), plus the port's own reject paths.
// Required by unit.php, whose check() and same() it uses.

use D3\Dna\Memory;
use D3\Dna\Protocol as P;
use D3\Dna\Runtime;

function vectors($name)
{
    $file = json_decode(file_get_contents(__DIR__ . '/../../packages/protocol/src/vectors/' . $name));
    // A vector file that lost its cases would otherwise run no checks and pass.
    if (!is_object($file) || (empty($file->cases) && empty($file->groups))) {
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

const ALL_ON = ['blocks' => true, 'site_sample_rate' => null];

// ── The shared vectors ───────────────────────────────────────────────────────

foreach (vectors('profile-parse.json')->cases as $case) {
    check(($case->valid ? 'accepts ' : 'refuses ') . $case->name, (P::parseProfile($case->profile) !== null) === $case->valid);
}

foreach (vectors('local-rules.json')->groups as $group) {
    $profile = P::parseProfile($group->profile);
    check("local rules: $group->name: reads the group profile", $profile !== null);
    if ($profile === null) continue;

    foreach ($group->cases as $case) {
        $switches = isset($case->switches)
            ? ['blocks' => $case->switches->blocks, 'site_sample_rate' => $case->switches->siteSampleRate]
            : ALL_ON;
        same("local rules: $group->name: $case->name", P::localOutcome($profile, facts_of($case->request, $case->exclude ?? null), $switches), $case->expect);
    }
}

$liftFacts = facts_of((object) ['url' => 'https://ai.d3.com/a', 'method' => 'POST']);
foreach (vectors('lift.json')->cases as $case) {
    $rule = ['match' => ['path' => ['op' => 'exact', 'value' => '/a']], 'pointer' => $case->pointer, 'as' => 'x'];
    $lifted = P::liftedValues([$rule], $liftFacts, 'application/json', json_encode($case->body));
    same("lift: $case->name", $lifted['x'] ?? null, $case->expect);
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
foreach (['"ttlSeconds":null', '"budgets":null', '"lift":null', '"credentials":null'] as $field) {
    check("refuses a profile whose $field: null is present, not absent", P::parseProfile(P::jsonDecode('{"id":"a","rules":[],' . $field . '}')) === null);
}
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

// ── Credentials, lift and the payload ────────────────────────────────────────

$priced = P::parseProfile(P::jsonDecode('{"id":"p","rules":[],"credentials":[{"header":{"x-site-pay":{"op":"present"}}},{"cookie":{"site-pass":{"op":"prefix","value":"v1."}}}],'
    . '"lift":[{"match":{"path":{"op":"exact","value":"/mcp"}},"pointer":"/params/name","as":"mcp.tool"}]}'));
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

$call = '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"search"}}';
same('lift: reads a value on a path the lift names', P::liftedValues($priced['lift'], $at([]), 'application/json', $call), ['mcp.tool' => 'search']);
same('lift: reads nothing on another path', P::liftedValues($priced['lift'], $at([], 'https://example.com/other'), 'application/json', $call), []);
same('lift: reads only a JSON body', P::liftedValues($priced['lift'], $at([]), 'text/plain', $call), []);
same('lift: reads a +json body', P::liftedValues($priced['lift'], $at([]), 'application/vnd.api+json; charset=utf-8', $call), ['mcp.tool' => 'search']);
same('lift: reads nothing from a body past the cap', P::liftedValues($priced['lift'], $at([]), 'application/json',
    '{"params":{"name":"search","pad":"' . str_repeat('x', P::MCP_BODY_MAX_BYTES) . '"}}'), []);
same('lift: reads nothing from a body that is not JSON', P::liftedValues($priced['lift'], $at([]), 'application/json', '{"params":'), []);
same('lift: reads nothing from a body PHP did not hold whole', P::liftedValues($priced['lift'], $at([]), 'application/json', null), []);
same('lift: reads past a byte-order mark, as TextDecoder drops it', P::liftedValues($priced['lift'], $at([]), 'application/json', "\xEF\xBB\xBF" . $call), ['mcp.tool' => 'search']);
same('lift: reads RFC 6901 escapes in order, so ~01 is ~1 and not /', P::readPointer(['~1' => 'tilde-one', '/' => 'slash'], '/~01'), [true, 'tilde-one']);
same('lift: an object keyed 0..n reads as the list it looks like', P::readPointer(json_decode('{"a":{"0":"x","1":"y"}}', true), '/a/1'), [true, 'y']);
same('lift: a huge index is past the end, never a wrapped one', P::readPointer(['a' => ['x']], '/a/99999999999999999999'), [false, null]);

$payload = P::withProfile(['requestId' => 'r'], $priced, $at([]), 'application/json', $call);
same('payload: the profile id and what its lift read', [$payload['profileId'], $payload['lifted']], ['p', ['mcp.tool' => 'search']]);
same('payload: a second call under no profile sends neither', P::withProfile($payload, null, $at([]), 'application/json', $call), ['requestId' => 'r']);
check('payload: lifted values go as a JSON object', strpos(P::encodePayload([
    'url' => '/mcp', 'host' => 'h', 'headers' => [], 'lifted' => ['mcp.tool' => 'search'],
]), '"lifted":{"mcp.tool":"search"}') !== false);

// ── Sampling, budgets and again ──────────────────────────────────────────────

check('sampling: a rate of 1 always sends', P::drawSampleRate(1, false, [], '/a', 0.99) === 1.0);
check('sampling: a request drawn in is sent at its rate', P::drawSampleRate(0.25, false, [], '/a', 0.1) === 0.25);
check('sampling: a request drawn out is skipped', P::drawSampleRate(0.25, false, [], '/a', 0.3) === null);
check('sampling: a paying request is never skipped', P::drawSampleRate(0.001, true, [], '/a', 0.99) === 1.0);
check('sampling: a signed request is never skipped', P::drawSampleRate(0.001, false, ['signature-input' => 'x'], '/a', 0.99) === 1.0);
check('sampling: DNA\'s own endpoints are never skipped', P::drawSampleRate(0.001, false, [], '/.well-known/d3/check', 0.99) === 1.0
    && P::drawSampleRate(0.001, false, [], '/.well-known/poppy.json', 0.99) === 1.0);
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
    Runtime::takeProfile($host, $decision('{"action":"pass","profile":{"id":"p2","rules":[],"extra":1}}')) === 'refused' && Runtime::heldProfile($host) === null);
Runtime::takeProfile($host, $decision('{"action":"pass","profile":{"id":"p3","rules":[]}}'));
check('store: a null profile drops the one held', Runtime::takeProfile($host, $decision('{"action":"pass","profile":null}')) === 'dropped' && Runtime::heldProfile($host) === null);

$heldBefore = P::parseProfile(P::jsonDecode('{"id":"old","rules":[]}'));
check('again: the second call goes under the profile the answer carried, not one read back from storage',
    P::profileAfterDecision($decision('{"action":"pass","again":{},"profile":{"id":"new","rules":[]}}'), $heldBefore)['id'] === 'new');
check('again: under the one held when the answer carried none', P::profileAfterDecision($decision('{"action":"pass","again":{}}'), $heldBefore)['id'] === 'old');
check('again: under none when the answer dropped it or sent one this build refuses',
    P::profileAfterDecision($decision('{"action":"pass","again":{},"profile":null}'), $heldBefore) === null
    && P::profileAfterDecision($decision('{"action":"pass","again":{},"profile":{"id":"x"}}'), $heldBefore) === null);

$kept = 'unit memory ' . uniqid();
Memory::remember($kept, "two\nlines", 60);
check('memory: a value is kept whole for its seconds', Memory::recall($kept) === "two\nlines");
Memory::remember($kept, 'gone', -1);
check('memory: a value past its seconds is gone', Memory::recall($kept) === null);
check('memory: a value never kept is null', Memory::recall("$kept never") === null);
