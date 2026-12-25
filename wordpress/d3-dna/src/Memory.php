<?php
// A few flags and values this server's PHP requests share, each for some seconds:
// APCu where there is one, else a file in a directory of our own in a temp directory PHP may write to.
// PHP keeps nothing between requests by itself, and most hosts have no APCu.

namespace D3\Dna;

final class Memory
{
    /** Sets the flag unless it is already set; whether this call set it. */
    public static function claim($key, $seconds)
    {
        if (self::hasApcu()) return apcu_add(self::id($key), time(), (int) $seconds);

        $file = self::file($key);
        if ($file === null) return true;

        // Creating it is the claim, so of two requests that find no file only one gets it.
        $created = @fopen($file, 'x');
        if ($created !== false) return fclose($created);

        $handle = self::isOwnFile($file) ? @fopen($file, 'c') : false;
        if ($handle === false) return true;

        // Whoever holds the lock is claiming it now. A filesystem without locks goes on unlocked.
        $claimed = flock($handle, LOCK_EX | LOCK_NB, $busy) || !$busy;
        if ($claimed) {
            clearstatcache(true, $file);
            $at = @filemtime($file);
            $claimed = $at === false || $at <= time() - $seconds;
            if ($claimed) @touch($file);
        }
        fclose($handle);

        return $claimed;
    }

    public static function hold($key, $seconds)
    {
        if (self::hasApcu()) {
            apcu_store(self::id($key), time(), (int) $seconds);
            return;
        }

        $file = self::file($key);
        if ($file !== null) @touch($file);
    }

    /** Whether the flag was set within the last $seconds. */
    public static function holds($key, $seconds)
    {
        if (self::hasApcu()) {
            $at = apcu_fetch(self::id($key));
        } else {
            $file = self::file($key);
            $at = $file !== null && self::isOwnFile($file) ? @filemtime($file) : false;
        }

        return is_int($at) && $at > time() - $seconds;
    }

    /** Counts one more within a window that starts at the first; the count so far. */
    public static function count($key, $seconds)
    {
        if (self::hasApcu()) {
            apcu_add(self::id($key), 0, (int) $seconds);
            $n = apcu_inc(self::id($key));
            return is_int($n) ? $n : 1;
        }

        $file = self::file($key);
        if ($file === null || (@file_exists($file) && !self::isOwnFile($file))) return 1;

        // "<window start> <count>", under a lock: PHP workers time out together in a brownout,
        // and an unlocked read-then-write loses their counts. A write moves the file's time, so
        // the window's start is kept in it.
        $handle = @fopen($file, 'c+');
        if ($handle === false || !flock($handle, LOCK_EX)) {
            if ($handle !== false) fclose($handle);
            return 1;
        }
        $parts = explode(' ', (string) stream_get_contents($handle));
        $start = (int) $parts[0];
        $n = $start > time() - $seconds ? (int) ($parts[1] ?? 0) + 1 : 1;
        if ($n === 1) $start = time();
        ftruncate($handle, 0);
        rewind($handle);
        fwrite($handle, "$start $n");
        flock($handle, LOCK_UN);
        fclose($handle);

        return $n;
    }

    /** Keeps a value for $seconds, replacing whatever was kept under the key. */
    public static function remember($key, $value, $seconds)
    {
        $record = (time() + (int) $seconds) . "\n" . $value;
        if (self::hasApcu()) {
            apcu_store(self::id($key), $record, (int) $seconds);
            return;
        }

        $file = self::file($key);
        if ($file === null) return;

        // Written aside and renamed into place, so a request reading it never sees half of it. tempnam makes it 0600.
        $aside = @tempnam(dirname($file), 'd3-dna-');
        if ($aside === false) return;

        $written = dirname($aside) === dirname($file) && @file_put_contents($aside, $record) === strlen($record);
        // Windows refuses to replace a file another request has open.
        if ($written && (@rename($aside, $file) || (@unlink($file) && @rename($aside, $file)))) return;

        @unlink($aside);
    }

    /** The value kept under the key, or null once its time is up or it claims more than $maxSeconds left. */
    public static function recall($key, $maxSeconds)
    {
        if (self::hasApcu()) {
            $record = apcu_fetch(self::id($key));
        } else {
            $file = self::file($key);
            $record = $file !== null && self::isOwnFile($file) ? @file_get_contents($file) : false;
        }
        if (!is_string($record)) return null;

        $newline = strpos($record, "\n");
        if ($newline === false) return null;

        $expires = (int) substr($record, 0, $newline);
        if ($expires <= time() || $expires > time() + $maxSeconds) return null;

        return (string) substr($record, $newline + 1);
    }

    public static function drop($key)
    {
        if (self::hasApcu()) {
            apcu_delete(self::id($key));
            return;
        }

        $file = self::file($key);
        if ($file !== null) @unlink($file);
    }

    private static function hasApcu()
    {
        return function_exists('apcu_enabled') && apcu_enabled();
    }

    // Per install, and salted with the site's own secret where wp-config.php has set it: in a temp
    // directory other sites on the server share, a name they could guess is a flag they could set.
    private static function id($key)
    {
        $salt = defined('AUTH_KEY') ? (string) AUTH_KEY : '';
        return 'd3-dna-' . hash('sha256', $salt . "\0" . __DIR__ . "\0" . $key);
    }

    private static function file($key)
    {
        $dir = self::directory();
        return $dir === null ? null : $dir . DIRECTORY_SEPARATOR . self::id($key);
    }

    /**
     * A directory of this install's own inside the shared one, which no other user on the server can list or
     * write: else the shared directory itself, where isOwnFile keeps out what others plant. Not wp-content/uploads,
     * which the web server serves and backup plugins copy, and which nothing before WordPress loads can locate.
     */
    private static function directory()
    {
        static $dir = false;
        if ($dir !== false) return $dir;

        $shared = self::sharedDirectory();
        if ($shared === null) return $dir = null;

        $own = $shared . DIRECTORY_SEPARATOR . self::id('memory directory');
        if (!@is_dir($own)) @mkdir($own, 0700);

        return $dir = self::isPrivateDirectory($own) ? $own : $shared;
    }

    /** The first directory PHP may write to: open_basedir often leaves out the system's temp directory. */
    private static function sharedDirectory()
    {
        static $dir = false;
        if ($dir !== false) return $dir;

        $dir = null;
        $sessionPath = (string) ini_get('session.save_path');
        foreach ([sys_get_temp_dir(), (string) ini_get('upload_tmp_dir'), substr($sessionPath, (int) strrpos($sessionPath, ';'))] as $candidate) {
            $candidate = rtrim(ltrim($candidate, ';'), '/\\');
            if ($candidate !== '' && @is_dir($candidate) && @is_writable($candidate)) return $dir = $candidate;
        }

        return $dir;
    }

    /** isPrivateDirectory: ours, no link, and closed to group and others, so no one else plants or reads a file in it. */
    public static function isPrivateDirectory($path)
    {
        $perms = @fileperms($path);
        return !@is_link($path) && @is_dir($path) && @is_writable($path) && self::isOwnedByThisUser($path)
            && $perms !== false && ($perms & 0077) === 0;
    }

    /** isOwnFile: a file this process's user made, not a link: in a shared temp directory anyone can plant one. */
    public static function isOwnFile($file)
    {
        return !@is_link($file) && @is_file($file) && self::isOwnedByThisUser($file);
    }

    private static function isOwnedByThisUser($path)
    {
        $uid = self::processUid();
        return $uid !== null && @fileowner($path) === $uid;
    }

    /** The user PHP runs as. Without the posix extension, the owner of a file this process makes; null if it cannot. */
    private static function processUid()
    {
        static $uid = false;
        if ($uid !== false) return $uid;

        if (function_exists('posix_geteuid')) return $uid = posix_geteuid();

        $shared = self::sharedDirectory();
        $probe = $shared === null ? false : @tempnam($shared, 'd3-dna-');
        $owner = $probe === false ? false : @fileowner($probe);
        if ($probe !== false) @unlink($probe);

        return $uid = $owner === false ? null : $owner;
    }
}
