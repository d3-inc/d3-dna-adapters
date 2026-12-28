<?php
// Settings kept in WordPress's database, for a site that sets none in
// wp-config.php. Encrypted with the salts from wp-config.php, so a copy of the
// database alone gives no key away; whoever can run code on the site reads them.

namespace D3\Dna;

final class Settings
{
    const OPTION = 'd3_dna_settings';
    const NAMES = ['DNA_API_KEY', 'DNA_HOSTS', 'DNA_PAY_LINK_PATH', 'DNA_ENDPOINT'];
    // The API that gave the key, which no other one may see.
    const KEY_FROM = 'key_from';

    // What wp-config-sample.php ships, which every site that kept it shares.
    const SAMPLE_SALT = 'put your unique phrase here';

    private static $values = null;

    /** A saved setting, or null: none saved, not readable, or WordPress's options not loaded yet. */
    public static function get($name): ?string
    {
        if (!function_exists('get_option')) return null;

        if (self::$values === null) {
            self::$values = self::open(get_option(self::OPTION)) ?? [];
            if (self::$values === [] && self::unreadable()) {
                Runtime::logEvery('unreadable settings', 3600, "could not read the settings saved in WordPress, so DNA runs without them: AUTH_KEY or AUTH_SALT changed, or PHP's sodium extension is missing");
            }
        }
        return self::$values[$name] ?? null;
    }

    /** Saves these over what is there; null takes one out. False when the site has no salts of its own to encrypt with. */
    public static function save(array $values): bool
    {
        $kept = self::open(get_option(self::OPTION)) ?? [];
        foreach (array_merge(self::NAMES, [self::KEY_FROM]) as $name) {
            if (!array_key_exists($name, $values)) continue;

            if (is_string($values[$name]) && $values[$name] !== '') {
                $kept[$name] = $values[$name];
            } else {
                unset($kept[$name]);
            }
        }

        self::$values = null;
        $sealed = self::seal($kept);
        if ($sealed === null) return false;

        update_option(self::OPTION, $sealed);
        return self::open(get_option(self::OPTION)) === $kept;
    }

    public static function forget(): void
    {
        self::$values = null;
        delete_option(self::OPTION);
    }

    /** False when the site has no salts of its own to encrypt with. */
    public static function canSave(): bool
    {
        return self::key() !== null;
    }

    /** Whether something is saved that these salts do not open: they changed since. */
    public static function unreadable(): bool
    {
        $sealed = get_option(self::OPTION);
        return $sealed !== false && self::open($sealed) === null;
    }

    private static function seal(array $values): ?string
    {
        $key = self::key();
        if ($key === null) return null;

        $nonce = random_bytes(SODIUM_CRYPTO_SECRETBOX_NONCEBYTES);
        return base64_encode($nonce . sodium_crypto_secretbox(Protocol::jsonEncode((object) $values), $nonce, $key));
    }

    private static function open($sealed): ?array
    {
        $key = self::key();
        $bytes = is_string($sealed) ? (string) base64_decode($sealed, true) : '';
        if ($key === null || strlen($bytes) <= SODIUM_CRYPTO_SECRETBOX_NONCEBYTES + SODIUM_CRYPTO_SECRETBOX_MACBYTES) return null;

        $nonce = substr($bytes, 0, SODIUM_CRYPTO_SECRETBOX_NONCEBYTES);
        $json = sodium_crypto_secretbox_open(substr($bytes, SODIUM_CRYPTO_SECRETBOX_NONCEBYTES), $nonce, $key);
        $values = $json === false ? null : json_decode($json, true);
        return is_array($values) ? $values : null;
    }

    /** From the constants, not wp_salt(): the must-use loader runs DNA before WordPress defines that. */
    private static function key(): ?string
    {
        if (!function_exists('sodium_crypto_secretbox')) return null;

        $salts = [];
        foreach (['AUTH_KEY', 'AUTH_SALT'] as $name) {
            $salt = defined($name) ? constant($name) : null;
            if (!is_string($salt) || $salt === '' || $salt === self::SAMPLE_SALT) return null;
            $salts[] = $salt;
        }

        return hash_hmac('sha256', 'd3-dna-settings', implode("\0", $salts), true);
    }

    /** The settings made in wp-config.php or the server's environment, which win over what connecting saves. */
    public static function overridden(): array
    {
        return array_values(array_filter(self::NAMES, [Runtime::class, 'isSetBySite']));
    }
}
