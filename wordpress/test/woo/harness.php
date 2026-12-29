<?php
// How the checks count, and what they catch: a failed one, a PHP notice, an email.
$failed = 0;
$passed = 0;

function same($name, $got, $want)
{
    global $failed, $passed;
    if ($got === $want) {
        $passed++;
        return;
    }

    $failed++;
    echo "  FAIL $name\n       got " . substr(json_encode($got), 0, 600) . "\n       want " . substr(json_encode($want), 0, 600) . "\n";
}

// Notices from this plugin's files count; WooCommerce's and WordPress's own do not.
set_error_handler(function ($level, $message, $file, $line) {
    if (strpos($file, '/plugins/d3-dna/') === false && strpos($file, '/cases/') === false) return false;
    if (error_reporting() & $level) same("no PHP notice: $message at " . basename($file) . ":$line", true, false);
    return true;
});

$mails = [];
add_filter('pre_wp_mail', function ($sent, $mail) use (&$mails) {
    $mails[] = $mail;
    return true;
}, 10, 2);
