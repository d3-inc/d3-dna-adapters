<?php
if (!defined('WP_UNINSTALL_PLUGIN')) exit;

// Names written out, not read from the classes: a plugin with files missing can still be deleted.
$d3_dna_forget = function () {
    foreach (['d3_dna_settings', 'd3_dna_last_connection', 'd3_dna_test', 'd3_dna_new_key'] as $name) delete_option($name);
};

if (is_multisite()) {
    foreach (get_sites(['fields' => 'ids', 'number' => 0]) as $site) {
        switch_to_blog($site);
        $d3_dna_forget();
        restore_current_blog();
    }
} else {
    $d3_dna_forget();
}
