<?php
if (!defined('WP_UNINSTALL_PLUGIN')) exit;

require_once __DIR__ . '/src/Settings.php';

if (is_multisite()) {
    foreach (get_sites(['fields' => 'ids', 'number' => 0]) as $site) {
        switch_to_blog($site);
        \D3\Dna\Settings::forget();
        restore_current_blog();
    }
} else {
    \D3\Dna\Settings::forget();
}
