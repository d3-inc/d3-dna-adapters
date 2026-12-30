<?php
// The request steps, checked against the cases every adapter runs (packages/protocol/src/vectors/request-steps.json):
// on the request a relay sends, and on the copies PHP keeps for WordPress. Required by unit.php, after plan.php.

use D3\Dna\Plan;
use D3\Dna\Protocol as P;
use D3\Dna\RequestSteps;
use D3\Dna\Runtime;

// PHP's own copies of a request, as it fills them before any script runs.
$fill_php = function ($uri, array $headers, array $post = []) {
    $query = Runtime::queryOf($uri);
    $_SERVER = ['REQUEST_URI' => $uri, 'QUERY_STRING' => $query, 'argv' => explode('+', $query), 'argc' => 1];
    foreach ($headers as $name => $value) $_SERVER['HTTP_' . strtoupper(strtr($name, '-', '_'))] = $value;
    parse_str($query, $_GET);
    $_COOKIE = [];
    foreach (P::cookiesOf($headers['cookie'] ?? null) as $cookie) $_COOKIE += [strtr($cookie[0], ' .', '__') => urldecode($cookie[1])];
    $_POST = $post;
    $_REQUEST = $post + $_GET;
    $_ENV = [];
};
$steps_of = function (array $steps) use ($plan_of) {
    return $plan_of(json_encode(['request' => $steps]))['request'];
};

foreach (vectors('request-steps.json')->cases as $case) {
    $steps = $steps_of($case->steps);
    $outcomes = Plan::requestOutcomes($steps, null);
    check("request steps: $case->name: outcomes", $outcomes === $case->outcomes, $outcomes);

    list($uri, $sent) = RequestSteps::apply($steps, $case->uri, (array) $case->headers);
    $fill_php($case->uri, (array) $case->headers);
    Runtime::applyRequestSteps($steps);
    $read = P::lookup(Runtime::headerEntriesFromServer($_SERVER));
    check("request steps: $case->name: URI for a relay", $uri === $case->after->uri, $uri);
    check("request steps: $case->name: URI for WordPress", $_SERVER['REQUEST_URI'] === $case->after->uri
        && $_SERVER['QUERY_STRING'] === Runtime::queryOf($case->after->uri), $_SERVER);
    parse_str(Runtime::queryOf($case->after->uri), $get);
    check("request steps: $case->name: \$_GET and \$_REQUEST", $_GET === $get && $_REQUEST === $get, [$_GET, $_REQUEST]);
    foreach ($case->after->headers as $name => $value) {
        check("request steps: $case->name: $name for a relay", ($sent[$name] ?? null) === $value, $sent);
        check("request steps: $case->name: $name for WordPress", ($read[$name] ?? null) === $value, $read);
    }
}

// ── The copies only PHP has ──────────────────────────────────────────────────

$edit_php = function ($json) use ($steps_of) {
    Runtime::applyRequestSteps($steps_of(json_decode($json)));
};
$fill_php('/p?utm.src=1&utm_src=2&a[b]=1&a[c]=2&k+x=1', ['cookie' => 'track.id=1; track_id=2; keep=%20a']);
$edit_php('[{"do":"query.remove","name":"utm.src"},{"do":"query.remove","name":"a[b]"},{"do":"cookie.remove","name":"track.id"}]');
check('request steps: a parameter PHP renamed leaves the other of that name', $_GET === ['utm_src' => '2', 'a' => ['c' => '2'], 'k_x' => '1'], $_GET);
check('request steps: argv is the query after the steps', $_SERVER['argv'] === ['utm_src=2&a[c]=2&k', 'x=1'] && $_SERVER['argc'] === 2, $_SERVER['argv']);
check('request steps: a cookie PHP renamed leaves the other of that name', $_COOKIE === ['track_id' => '2', 'keep' => ' a'], $_COOKIE);
$edit_php('[{"do":"cookie.remove","name":"track_id"},{"do":"cookie.remove","name":"absent"}]');
check('request steps: and no trace once that one goes too', $_COOKIE === ['keep' => ' a'] && $_SERVER['HTTP_COOKIE'] === 'keep=%20a', $_COOKIE);

$fill_php('/p?a=1&b=1', ['cookie' => 'c=1'], ['a' => '1', 'b' => '2']);
$_REQUEST = ['a' => '1', 'b' => '2', 'c' => '1'];
$edit_php('[{"do":"query.remove","name":"a"},{"do":"query.remove","name":"b"},{"do":"cookie.remove","name":"c"}]');
check('request steps: what the visitor posted stays, in $_REQUEST too', $_GET === [] && $_POST === ['a' => '1', 'b' => '2'] && $_REQUEST === ['a' => '1', 'b' => '2'], $_REQUEST);

$fill_php('/p?c=1', ['cookie' => 'c=1']);
$edit_php('[{"do":"cookie.remove","name":"c"}]');
check('request steps: a parameter of the same name and value stays in $_REQUEST', $_COOKIE === [] && $_REQUEST === ['c' => '1'], $_REQUEST);

$fill_php('/p?utm=1&a=1', ['x-tag' => 'a']);
$_SERVER += ['REDIRECT_QUERY_STRING' => 'utm=1', 'UNENCODED_URL' => '/p?utm=1'];
$_ENV = ['REQUEST_URI' => '/p?utm=1&a=1', 'QUERY_STRING' => 'utm=1&a=1', 'HTTP_X_TAG' => 'a', 'PATH' => '/bin'];
$edit_php('[{"do":"query.remove","name":"utm"},{"do":"header.append","name":"x-tag","value":"b"}]');
check('request steps: every copy of the URL the server keeps', $_SERVER['REDIRECT_QUERY_STRING'] === '' && $_SERVER['UNENCODED_URL'] === '/p', $_SERVER);
check('request steps: and $_ENV, when PHP put the request there too', $_ENV === ['REQUEST_URI' => '/p?a=1', 'QUERY_STRING' => 'a=1', 'HTTP_X_TAG' => 'a, b', 'PATH' => '/bin'], $_ENV);
$_ENV = ['PATH' => '/bin'];
$edit_php('[{"do":"header.set","name":"x-a","value":"1"}]');
check('request steps: an environment without the request gains none', $_ENV === ['PATH' => '/bin'], $_ENV);

list(, $sent) = RequestSteps::apply($steps_of(json_decode('[{"do":"header.append","name":"x_tag","value":"b"}]')), '/p', ['x-tag' => 'a']);
check('request steps: a relay gets the one header WordPress would, in either spelling', $sent === ['x-tag' => 'a, b'], $sent);

$before = $_SERVER;
$edit_php('[{"do":"header.set","name":"x_forwarded_for","value":"127.0.0.1"},{"do":"header.remove","name":"cf_connecting_ip"}]');
check('request steps: a protected header under the other spelling PHP reads is never touched', $_SERVER === $before, $_SERVER);
