<?php
// The plan and its response steps, checked against the cases every adapter runs (packages/protocol/src/vectors), plus
// what only PHP has: headers that are read back and set again until they leave.
// Required by unit.php, after profile.php, whose vectors() it uses.

use D3\Dna\Plan;
use D3\Dna\Protocol as P;
use D3\Dna\ResponseSteps;
use D3\Dna\Runtime;

$plan_of = function ($json) {
    return Plan::ofDecision(P::jsonDecode('{"action":"pass","plan":' . $json . '}'));
};

// ── The shared cases ─────────────────────────────────────────────────────────

foreach (vectors('plan-parse.json')->cases as $case) {
    $plan = Plan::parse($case->plan);
    $steps = $plan === null ? [] : array_merge($plan['request'], $plan['response']);
    $reads = $plan === null ? 'none' : (in_array('unread', array_column($steps, 'do'), true) ? 'some' : 'all');
    check("plan: reads $case->reads of $case->name", $reads === $case->reads, $reads);
}

/** The response steps of a case on the headers PHP would hold, and what each header then reads. */
$run_steps = function (array $steps, $status, array $lines) {
    return ResponseSteps::apply($steps, ['status' => $status, 'headers' => ResponseSteps::headersOf($lines)]);
};

foreach (vectors('response-steps.json')->cases as $case) {
    $lines = [];
    foreach ($case->headers as $name => $values) {
        foreach ((array) $values as $value) $lines[] = "$name: $value";
    }
    $run = $run_steps($plan_of(json_encode(['response' => $case->steps]))['response'], $case->status, $lines);
    check("response steps: $case->name: outcomes", $run['outcomes'] === $case->outcomes, $run['outcomes']);
    foreach ($case->after as $name => $value) {
        $got = isset($run['headers'][$name]) ? implode(', ', $run['headers'][$name]) : null;
        check("response steps: $case->name: $name", $got === $value, $got);
    }
}

// ── What a plan may be ───────────────────────────────────────────────────────

check('plan: a decision without one asks for nothing', Plan::ofDecision(P::jsonDecode('{"action":"pass"}')) === Plan::NONE);
foreach (['null', '[]', '"a"', '{"request":null}', '{"response":{"0":{}}}', '{"report":null}', '{"response":[null]}'] as $json) {
    check("plan: $json is refused whole", $plan_of($json) === null);
}
check('plan: one past its size limit is refused whole', $plan_of('{"extra":"' . str_repeat('a', Plan::MAX_BYTES) . '"}') === null);

$unavailable = function ($json) use ($plan_of) {
    return Plan::isUnavailable($plan_of($json));
};
check('plan: a required step this build cannot read answers 502 before WordPress', $unavailable('{"response":[{"do":"later","must":true}]}'));
check('plan: and so does any must but an absent or false one', $unavailable('{"response":[{"do":"later","must":"yes"}]}')
    && $unavailable('{"response":[{"do":"later","must":null}]}') && !$unavailable('{"response":[{"do":"later","must":false},{"do":"later"}]}'));
check('plan: a required header step on the response runs', !$unavailable('{"response":[{"do":"header.set","name":"x-a","value":"1","must":true}]}'));
check('plan: a relay of WordPress\'s answer is not run, and is required by its onFail', $unavailable('{"response":[{"do":"relay","to":"edit","onFail":"error"}]}')
    && !$unavailable('{"response":[{"do":"relay","to":"edit"}]}'));

foreach (['status', 'x-accel-redirect', 'x-sendfile', 'x-litespeed-location'] as $name) {
    $steps = $plan_of('{"response":[{"do":"header.set","name":"' . $name . '","value":"/etc/passwd"}]}')['response'];
    check("plan: never sets $name, which the web server would act on", $steps === [['do' => 'unread']], $steps);
}
foreach (['x_forwarded_for', 'x_http_method_override', 'cf_connecting_ip', 'mcp_param_dna_key'] as $name) {
    check("plan: $name is the protected header PHP reads it as", Plan::isProtectedHeader('request', $name));
}

check('plan: a value is refused with a line break at its end', $plan_of('{"response":[{"do":"header.set","name":"x-a","value":"a\n"}]}')['response'] === [['do' => 'unread']]);
$long = '<' . str_repeat('a', 4000) . '>; rel="' . str_repeat('\\\\a', 20);
check('plan: a link too long for a careless pattern is still read', Plan::linkNamesForbiddenRel($long . '", </x>; rel=preload') === true
    && Plan::linkNamesForbiddenRel('<' . str_repeat('a', 4000) . '>; rel=alternate') === false);
foreach (['rel="\pre\load"', "REL*=UTF-8''stylesheet", 'title="a, rel=x"; rel = canonical'] as $params) {
    check("plan: a forbidden relation is found in $params", Plan::linkNamesForbiddenRel("</x>; $params"));
}

same('plan: the outcomes a report names', Plan::results(['skipped'], ['applied', 'unsupported']), [
    ['phase' => 'request', 'index' => 0, 'outcome' => 'skipped'],
    ['phase' => 'response', 'index' => 0, 'outcome' => 'applied'],
    ['phase' => 'response', 'index' => 1, 'outcome' => 'unsupported'],
]);
$reported = ['request_id' => 'r', 'host' => 'h', 'path' => '/', 'method' => 'GET', 'mode' => 'fail-closed', 'decided_at' => null,
    'answer' => P::failClosedAnswer('step_unavailable'), 'step_outcomes' => ['request' => [], 'response' => ['unsupported']]];
same('report: a 502 for a required step names every step', Runtime::reportOf($reported, [], 502, 1)->steps, [['phase' => 'response', 'index' => 0, 'outcome' => 'unsupported']]);
check('report: no steps where DNA asked for none', !property_exists(Runtime::reportOf(['step_outcomes' => null] + $reported, [], 502, 1), 'steps'));

// ── Headers read back until they leave ───────────────────────────────────────

check('response steps: the type PHP adds at the end counts from the start', ResponseSteps::withDefaultType([], 'text/html') === ['content-type' => ['text/html']]);
check('response steps: but not over one WordPress set, nor where PHP adds none', ResponseSteps::withDefaultType(['content-type' => ['a/b']], 'text/html') === ['content-type' => ['a/b']]
    && ResponseSteps::withDefaultType([], '') === []);

/** Runs the steps as decorate() does, each time from the headers the last run left with WordPress's changes on top. */
$repeated = function ($json, array $rounds) use ($plan_of) {
    $steps = $plan_of($json)['response'];
    $kept = [];
    $now = [];
    foreach ($rounds as $change) {
        $now = $change($now);
        $own = ResponseSteps::ownHeaders($now, $kept);
        $now = ResponseSteps::apply($steps, ['status' => $now[':status'] ?? 200, 'headers' => $own])['headers'];
        foreach (ResponseSteps::names($steps) as $name) $kept[$name] = ['own' => $own[$name] ?? [], 'left' => $now[$name] ?? []];
    }
    return $now;
};
$set = function (array $headers) {
    return function (array $now) use ($headers) {
        return $headers + $now;
    };
};
$nothing = $set([]);
$append = '{"response":[{"do":"header.append","name":"link","value":"<b>"}]}';
same('repeated: an append is added once', $repeated($append, [$set(['link' => ['<a>']]), $nothing, $nothing]), ['link' => ['<a>', '<b>']]);
same('repeated: and again to a header WordPress replaced', $repeated($append, [$set(['link' => ['<a>']]), $set(['link' => ['<c>']])]), ['link' => ['<c>', '<b>']]);
same('repeated: what WordPress adds stays before it', $repeated($append, [$set(['link' => ['<a>']]), $set(['link' => ['<a>', '<b>', '<c>']]), $nothing]), ['link' => ['<a>', '<c>', '<b>']]);
$remove = '{"response":[{"do":"header.remove","name":"x-a","when":{"status":[200]}}]}';
same('repeated: a header removed comes back once the condition no longer holds', $repeated($remove, [$set(['x-a' => ['1']]), $set([':status' => 404])]), [':status' => 404, 'x-a' => ['1']]);
same('repeated: one WordPress sets again is removed again', $repeated($remove, [$set(['x-a' => ['1']]), $set(['x-a' => ['2']])]), []);

// ── The receipt on an answer of ours ─────────────────────────────────────────

$paid = P::withPayment(P::failClosedAnswer('step_unavailable'), ['payment-receipt' => 'r', 'Set-Cookie' => 'a=1', 'x-d3-edge' => 'pass', 'cache-control' => 'public'], ['b=2']);
check('receipt: a 502 for a step carries the headers and cookies of the payment', headers_object($paid['headers'])['payment-receipt'] === 'r' && $paid['set_cookies'] === ['a=1', 'b=2'], $paid);
check('receipt: which never retag it or let a shared cache hold it', headers_object($paid['headers'])['x-d3-edge'] === 'fail-closed'
    && headers_object($paid['headers'])['cache-control'] === 'private', $paid['headers']);
check('receipt: an answer with none is left as it was', P::withPayment(P::failClosedAnswer('a'), [], []) === P::failClosedAnswer('a'));
