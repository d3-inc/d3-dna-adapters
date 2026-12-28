<?php
// A key DNA just made is not known everywhere in DNA for a minute or two, and DNA
// answers as if it were wrong. Tells that wait from a key that really is.

namespace D3\Dna;

final class NewKey
{
    /** An option, not a transient: a cache that drops it would make a new key look like a wrong one. */
    const SAVED = 'd3_dna_new_key';
    const SETTLES_S = 180;

    const READY = 'ready';
    const WAITING = 'waiting';
    const UNCONFIRMED = 'unconfirmed';
    const REFUSED = 'refused';

    public static function saved(string $key): void
    {
        update_option(self::SAVED, ['key' => hash('sha256', $key), 'at' => time(), 'works' => false], false);
    }

    public static function forget(): void
    {
        delete_option(self::SAVED);
    }

    /** Whether parts of DNA may not have this shop's key yet: it is new, or DNA never said that it knows it. */
    public static function mayBeUnknown(): bool
    {
        $kept = self::kept();
        return $kept !== null && (self::isRecent($kept) || !$kept['works']);
    }

    public static function confirm(): void
    {
        $kept = self::kept();
        if ($kept !== null && !$kept['works']) update_option(self::SAVED, ['works' => true] + $kept, false);
    }

    /** From DNA's answer to this very request, so asking costs no call. */
    public static function state(): string
    {
        $kept = self::kept();
        switch (Runtime::keyAnswer()) {
            case 'accepted':
                self::confirm();
                return self::READY;
            case 'refused':
                return self::REFUSED;
            case 'unknown':
                return $kept !== null && self::isRecent($kept) ? self::WAITING : self::REFUSED;
            default:
                if ($kept === null || $kept['works']) return self::READY;
                return self::isRecent($kept) ? self::WAITING : self::UNCONFIRMED;
        }
    }

    /** What was kept of the key in use. Null too for a shop that connected before this was. */
    private static function kept(): ?array
    {
        $saved = get_option(self::SAVED);
        return is_array($saved) && $saved['key'] === hash('sha256', (string) Runtime::settings()['api_key']) ? $saved : null;
    }

    private static function isRecent(array $kept): bool
    {
        return time() - $kept['at'] < self::SETTLES_S;
    }
}
