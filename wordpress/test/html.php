<?php
// The tags a plan adds to a page, checked against the cases every adapter runs
// (packages/protocol/src/vectors/html-insert.json), each page whole and cut at every byte, plus the HTML those leave out.
// Required by unit.php, after plan.php.

use D3\Dna\HtmlInserter;
use D3\Dna\Plan;
use D3\Dna\Protocol as P;
use D3\Dna\ResponseSteps;

// The page written in these parts, as PHP hands them on.
$write = function (array $inserts, array $parts) {
    $inserter = new HtmlInserter($inserts);
    $out = '';
    foreach ($parts as $part) $out .= $inserter->write($part);
    return $out . $inserter->write('', true);
};
/** Whether every way to cut the page in two, and byte by byte, gives the same one; else the first cut that does not. */
$bad_cut = function (array $inserts, $body, $want) use ($write) {
    if ($body !== '' && $write($inserts, str_split($body)) !== $want) return 'each byte';
    for ($at = 0; $at <= strlen($body); $at++) {
        if ($write($inserts, [(string) substr($body, 0, $at), (string) substr($body, $at)]) !== $want) return $at;
    }
    return null;
};

foreach (vectors('html-insert.json')->cases as $case) {
    $steps = $plan_of(json_encode(['response' => $case->steps]))['response'];
    $lines = [];
    foreach ((array) $case->headers as $name => $value) $lines[] = "$name: $value";
    $run = ResponseSteps::apply(
        $steps,
        ['status' => $case->status, 'headers' => ResponseSteps::headersOf($lines)],
        ['method' => $case->method, 'origin' => 'https://shop.example']
    );
    check("page edits: $case->name: outcomes", $run['outcomes'] === $case->outcomes, $run['outcomes']);
    check("page edits: $case->name: whole", $write($run['inserts'], [$case->body]) === $case->after, $write($run['inserts'], [$case->body]));
    $cut = $bad_cut($run['inserts'], $case->body, $case->after);
    check("page edits: $case->name: wherever a chunk ends", $cut === null, $cut);
    check("page edits: $case->name: headers that go", array_intersect_key($run['headers'], array_flip($case->gone)) === [], $run['headers']);
}

// ── HTML the shared cases leave out ──────────────────────────────────────────

$all = ['head-start' => '[hs]', 'head-end' => '[he]', 'body-start' => '[bs]', 'body-end' => '[be]'];
foreach ([
    'a script that writes a script' => '<head><script><!-- <script></script></head> --></script>[he]</head>',
    'a script with a comment left open' => '<head><script><!-- </script>[he]</head>',
    'a script with an empty comment' => '<head><script><!--><script></script>[he]</head>',
    'a script tag that only starts like one' => '<head><script></scripts></head></script >[he]</head>',
    'comments that end at once' => '<head><!--><!--->[he]</head>',
    'a comment closed with a bang' => '<head><!-- </head> --!>[he]</head>',
    'a comment full of dashes' => '<head><!-- ---- </head> ---->[he]</head>',
    'a processing instruction and a closing tag with no name' => '<head><?x </head y>[he]</head></ <body>>',
    'a doctype with a bracket in it' => '<!doctype html PUBLIC "a>b"><head>[he]</head>',
    'a quoted bracket after spaces' => '<head a = ">" b=\'>\' c>[he]</head>',
    'a quote that is no value' => '<head a"b>[he]</head>',
    'a value with a quote in it' => '<head a=b"c>[he]</head>',
    'an equals sign for a name' => '<head =">[he]</head>',
    'a slash in a tag' => '<head/>[he]</head/>',
    'a longer name that starts like head' => '<heading></heading><head-x></head-x><head>[he]</head>',
    'a long name and a lone bracket' => '<head><a-very-long-element-name x=">">1 < 2 <3>[he]</head>',
    'an icon with a title of its own' => '<head>[he]</head><body><svg><title/><style/><![CDATA[</body>]]></svg><title>[/body]</title>[be]</body>',
    'CDATA outside an icon, which is a comment' => '<head><![CDATA[ > </head>',
    'a noscript with a link in it' => '<head><noscript></head></noscript>[he]</head>',
    'a head left open and closed twice' => '<head>[he]</head></head><body>[be]</body></body>',
] as $name => $page) {
    $page = strtr($page, ['[/body]' => '</body>']);
    $body = str_replace(['[hs]', '[he]', '[bs]', '[be]'], '', $page);
    // CDATA outside an icon ends at its first bracket, so the head does close there.
    if (strpos($name, 'CDATA outside') === 0) $page = str_replace('</head>', '[he]</head>', $page);
    $inserts = ['head-end' => '[he]', 'body-end' => '[be]'];
    check("page edits: $name", $write($inserts, [$body]) === $page, $write($inserts, [$body]));
    $cut = $bad_cut($inserts, $body, $page);
    check("page edits: $name: wherever a chunk ends", $cut === null, $cut);
}
$page = '<html><head><title>t</title></head><body><p>x</p></body></html>';
check('page edits: all four places in one page', $write($all, [$page])
    === '<html><head>[hs]<title>t</title>[he]</head><body>[bs]<p>x</p>[be]</body></html>', $write($all, [$page]));
foreach (['</head></body>', '<title>t</title></head>', '<plaintext><head></head>', '<head', '<head><title></head>'] as $body) {
    $inserts = ['head-end' => '[he]', 'body-end' => '[be]'];
    check("page edits: nothing goes into $body", $write($inserts, [$body]) === $body && $bad_cut($inserts, $body, $body) === null);
}
check('page edits: a second head gets nothing', $write(['head-start' => '[hs]'], ['<head></head><head></head>']) === '<head>[hs]</head><head></head>');

$inserter = new HtmlInserter(['head-start' => '[hs]']);
$inserter->write('<hea');
$inserter->clean();
check('page edits: what an ob_clean drops begins no tag', $inserter->write('d></head><head>', true) === 'd></head><head>[hs]');

// ── As the page streams ──────────────────────────────────────────────────────

$inserter = new HtmlInserter(['body-end' => '[be]']);
$most = 0;
$in = 0;
$out = 0;
$page = '<head><script>' . str_repeat('if (a < b && c --> d) x("<!-", "</scrip");', 300) . '</script></head><body>'
    . str_repeat('<p class="a>b">text</p><!-- c -- d --><textarea></textare</textarea>', 300);
foreach (str_split($page, 7) as $part) {
    $in += strlen($part);
    $out += strlen($inserter->write($part));
    $most = max($most, $in - $out);
}
check('page edits: never holds back more than a tag name', $most <= 16, $most);

$inserter = new HtmlInserter(['body-end' => '[be]']);
$big = '<head>' . str_repeat('<script>var a = "<b>";</script><style>a{}</style>', 40000) . '</head><body></body>';
$started = microtime(true);
$edited = $inserter->write($big, true);
check('page edits: a large page in one piece takes no more than its length', strlen($edited) === strlen($big) + 4 && microtime(true) - $started < 5, microtime(true) - $started);

// ── What goes into it ────────────────────────────────────────────────────────

foreach ([
    ['www.example.com', 'https://www.example.com'],
    ['127.0.0.1:8130', 'https://127.0.0.1:8130'],
    ['[::1]:8130', 'https://[::1]:8130'],
    ['a"b', null],
    ['a/b', null],
    ['a:80@evil.example', null],
    ['', null],
] as $case) {
    check('page edits: the origin of ' . json_encode($case[0]), ResponseSteps::siteOrigin(true, $case[0]) === $case[1], ResponseSteps::siteOrigin(true, $case[0]));
}
check('page edits: a visitor on plain HTTP gets a plain address', ResponseSteps::siteOrigin(false, 'a.example') === 'http://a.example');
$script = $plan_of('{"response":[{"do":"html.insert","at":"head-end","tag":"script","attrs":{"defer":"","src":"/.well-known/d3/a.js"}}]}')['response'];
$html = ['status' => 200, 'headers' => ['content-type' => ['text/html']]];
check('page edits: none where the host is no plain name', ResponseSteps::apply($script, $html)['outcomes'] === ['skipped']);
check('page edits: attributes go in the order of the list', ResponseSteps::renderTag($script[0], 'https://a.example') === '<script src="https://a.example/.well-known/d3/a.js" defer></script>');
$closed = $plan_of('{"response":[{"do":"header.set","name":"cache-control","value":"public"},'
    . '{"do":"html.insert","at":"head-end","tag":"meta","attrs":{"name":"a","content":"b"}}]}')['response'];
check('page edits: a header step never opens a page marked no-transform', ResponseSteps::apply(
    $closed,
    ['status' => 200, 'headers' => ['content-type' => ['text/html'], 'cache-control' => ['no-transform']]],
    ['method' => 'GET', 'origin' => 'https://a.example']
)['outcomes'] === ['applied', 'skipped']);
check('page edits: a plan that adds a tag says so', Plan::insertsHtml($closed) && !Plan::insertsHtml([['do' => 'unread'], ['do' => 'header.set']]));
