<?php
// Settings kept in the database. Each case is a PHP process of its own, since the
// salts are constants. `php wordpress/test/settings.php` from the repo root, or via run.sh.
if (($argv[1] ?? null) === 'child') {
    $site = json_decode($argv[2], true);
    foreach ($site['constants'] as $name => $value) define($name, $value);
    if ($site['wordpress']) {
        $GLOBALS['option'] = $site['option'];
        function get_option($name)
        {
            return $GLOBALS['option'];
        }
        function update_option($name, $value)
        {
            $GLOBALS['option'] = $value;
            return true;
        }
        function delete_option($name)
        {
            $GLOBALS['option'] = false;
            return true;
        }
    }
    foreach (['Protocol', 'Memory', 'InputStream', 'Settings', 'ShopPolicy', 'Runtime'] as $file) require __DIR__ . "/../d3-dna/src/$file.php";

    $said = [];
    foreach ($site['calls'] as $call) $said[] = call_user_func_array('D3\\Dna\\' . $call[0], array_slice($call, 1));
    echo json_encode(['said' => $said, 'option' => $GLOBALS['option'] ?? null]);
    exit;
}

$failed = 0;
$passed = 0;

function check($name, $ok, $detail = null)
{
    global $failed, $passed;
    if ($ok) {
        $passed++;
        return;
    }
    $failed++;
    echo "  FAIL $name\n       " . substr(json_encode($detail), 0, 600) . "\n";
}

const SALTS = ['AUTH_KEY' => 'one long phrase', 'AUTH_SALT' => 'another long phrase'];

function site(array $calls, $option = false, array $constants = SALTS, array $env = [], $wordpress = true)
{
    $log = tempnam(sys_get_temp_dir(), 'log');
    $command = escapeshellarg(PHP_BINARY) . ' -d error_reporting=-1 -d display_errors=1 -d log_errors=1 -d error_log=' . escapeshellarg($log) . ' ' . escapeshellarg(__FILE__) . ' child '
        . escapeshellarg(json_encode(['calls' => $calls, 'option' => $option, 'constants' => $constants, 'wordpress' => $wordpress]));
    foreach ($env as $name => $value) $command = $name . '=' . escapeshellarg($value) . ' ' . $command;
    $out = (string) shell_exec($command . ' 2>&1');
    $logged = (string) file_get_contents($log);
    unlink($log);
    return ['log' => $logged] + (json_decode($out, true) ?? ['said' => [], 'option' => null, 'broke' => $out]);
}

$get = ['Settings::get', 'DNA_API_KEY'];
$setting = ['Runtime::setting', 'DNA_API_KEY'];
$save = ['Settings::save', ['DNA_API_KEY' => 'dna_secret_1', 'DNA_HOSTS' => 'shop.example']];

$saved = site([$save, $get, ['Settings::get', 'DNA_HOSTS'], ['Settings::unreadable']]);
check('a saved value comes back', $saved['said'] === [true, 'dna_secret_1', 'shop.example', false], $saved);
$option = $saved['option'];
check('in a later request too', site([$get, $setting], $option)['said'] === ['dna_secret_1', 'dna_secret_1']);
check('the key is not readable in the option', is_string($option) && strpos($option, 'dna_secret') === false && strpos((string) base64_decode($option), 'dna_secret') === false, $option);
check('the same values are stored differently each time', site([$save])['option'] !== $option);

$both = site([$setting], $option, SALTS + ['DNA_API_KEY' => 'from wp-config']);
check('a constant wins', $both['said'] === ['from wp-config'], $both);
$both = site([$setting], $option, SALTS, ['DNA_API_KEY' => 'from the server']);
check('the server\'s environment wins', $both['said'] === ['from the server'], $both);
$both = site([$setting], $option, SALTS, ['DNA_API_KEY' => '']);
check('an empty variable does not', $both['said'] === ['dna_secret_1'], $both);
$off = site([['Settings::save', ['DNA_ENDPOINT' => 'https://dna.example/v1/decision']], ['Runtime::setting', 'DNA_ENDPOINT']], false, SALTS, ['DNA_ENDPOINT' => '']);
check('an empty endpoint still turns DNA off', $off['said'] === [true, ''], $off);
check('an empty variable with nothing saved reads as before', site([$setting], false, SALTS, ['DNA_API_KEY' => ''])['said'] === ['']);

$changed = site([$get, $setting, ['Settings::unreadable']], $option, ['AUTH_KEY' => 'one long phrase', 'AUTH_SALT' => 'a new phrase']);
check('changed salts: no key, and it says so', $changed['said'] === [null, null, true], $changed);
check('and the error log says it once, as a key that can\'t be read turns DNA off', substr_count($changed['log'], 'AUTH_KEY') === 1, $changed);
$again = site([$save, $get, ['Settings::unreadable']], $option, ['AUTH_KEY' => 'new', 'AUTH_SALT' => 'new too']);
check('saving again mends it', $again['said'] === [true, 'dna_secret_1', false], $again);
check('nothing saved is not unreadable', site([$get, ['Settings::unreadable']])['said'] === [null, false]);
foreach (['', 'x', 'bm90IG91cnM=', str_repeat('A', 200), 7, ['a' => 1]] as $junk) {
    $said = site([$get, ['Settings::unreadable']], $junk);
    check('no error on an option that is not ours: ' . json_encode($junk), $said['said'] === [null, true], $said);
}

foreach ([
    'no salts' => [],
    'one salt' => ['AUTH_KEY' => 'one long phrase'],
    'empty salts' => ['AUTH_KEY' => '', 'AUTH_SALT' => ''],
    'WordPress\'s sample text' => ['AUTH_KEY' => 'put your unique phrase here', 'AUTH_SALT' => 'put your unique phrase here'],
] as $name => $constants) {
    $said = site([$save, $get], false, $constants);
    check("$name: not saved", $said['said'] === [false, null] && $said['option'] === false, $said);
}

check('can keep a key only with salts of its own', site([['Settings::canSave']])['said'] === [true] && site([['Settings::canSave']], false, [])['said'] === [false]);

foreach (['nothing' => [[], ''], 'a key' => [['DNA_API_KEY' => 'k'], 'wp-config']] as $name => $case) {
    $code = 'foreach (' . var_export($case[0], true) . ' as $n => $v) define($n, $v); include ' . var_export(__DIR__ . '/../d3-dna/boot.php', true) . '; echo defined("D3_DNA_ENTRY") ? D3_DNA_ENTRY : "";';
    check("wp-config.php with $name", trim((string) shell_exec(escapeshellarg(PHP_BINARY) . ' -r ' . escapeshellarg($code))) === $case[1]);
}

$early = site([$get, $setting], false, SALTS, [], false);
check('before WordPress loads: none, and no error', $early['said'] === [null, null], $early);

$changes = site([$save, ['Settings::save', ['DNA_HOSTS' => 'www.shop.example', 'DNA_API_KEY' => null]], $get, ['Settings::get', 'DNA_HOSTS']]);
check('one can change or go without the rest', $changes['said'] === [true, true, null, 'www.shop.example'], $changes);
$other = site([['Settings::save', ['DNA_FAIL_MODE' => 'closed', 'DNA_HOSTS' => ['a']]], ['Settings::get', 'DNA_FAIL_MODE'], ['Settings::get', 'DNA_HOSTS']]);
foreach ([
    'nothing' => [[], [], false], 'the same key' => [['DNA_API_KEY' => 'dna_secret_1'], [], true], 'an empty constant' => [['DNA_API_KEY' => ''], [], true],
    'a variable' => [[], ['DNA_API_KEY' => 'dna_secret_1'], true], 'an empty variable' => [[], ['DNA_API_KEY' => ''], false],
] as $name => list($constants, $env, $wins)) {
    $said = site([['Runtime::isSetBySite', 'DNA_API_KEY']], $option, SALTS + $constants, $env);
    check("whether the site sets the key itself: $name", $said['said'] === [$wins], $said);
}
check('an empty endpoint is one', site([['Runtime::isSetBySite', 'DNA_ENDPOINT']], $option, SALTS, ['DNA_ENDPOINT' => ''])['said'] === [true]);
$elsewhere = site([['Settings::save', ['DNA_API_KEY' => 'dna_secret_1', 'DNA_ENDPOINT' => 'https://dna.example/v1/decision']]]);
$endpoint = [['Runtime::setting', 'DNA_ENDPOINT']];
check('the saved address goes with the saved key', site($endpoint, $elsewhere['option'])['said'] === ['https://dna.example/v1/decision'], $elsewhere);
check('and a key from wp-config.php is not sent there', site($endpoint, $elsewhere['option'], SALTS + ['DNA_API_KEY' => 'from wp-config'])['said'] === [null], $elsewhere);
check('no other name, and nothing but text', $other['said'] === [true, null, null], $other);
$gone = site([$save, ['Settings::forget'], $get], $option);
check('forgotten is gone', $gone['said'][2] === null && $gone['option'] === false, $gone);

echo sprintf("%d passed, %d failed\n", $passed, $failed);
exit($failed === 0 ? 0 : 1);
