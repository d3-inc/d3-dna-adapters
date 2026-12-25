<?php
if (!defined('WP_UNINSTALL_PLUGIN')) exit;

// Settings::OPTION, written out: a plugin with files missing can still be deleted.
if (is_multisite()) {
    foreach (get_sites(['fields' => 'ids', 'number' => 0]) as $site) {
        switch_to_blog($site);
        delete_option('d3_dna_settings');
        restore_current_blog();
    }
} else {
    delete_option('d3_dna_settings');
}
