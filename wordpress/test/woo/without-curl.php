<?php
// PHP without its curl extension, for the plugin's own checks. Loaded before them: PHP keeps which function it found first.

namespace D3\Dna;

function function_exists($name)
{
    return !($name === 'curl_init' && ($GLOBALS['without_curl'] ?? false)) && \function_exists($name);
}
