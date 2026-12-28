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
    const REFUSED = 'refused';

    public static function saved(string $key): void
    {
        update_option(self::SAVED, ['key' => hash('sha256', $key), 'at' => time(), 'works' => false], false);
    }

    public static function forget(): void
    {
        delete_option(self::SAVED);
    }

    /** Whether this shop got its key so recently that parts of DNA may not have it yet. */
    public static function isRecent(): bool
    {
        return self::recent() !== null;
    }

    /** From DNA's answer to this very request, so asking costs no call. */
    public static function state(): string
    {
        $answer = Runtime::keyAnswer();
        if ($answer === 'refused') return self::REFUSED;

        $new = self::recent();
        if ($new === null) return $answer === 'unknown' ? self::REFUSED : self::READY;
        if ($answer === 'unknown') return self::WAITING;

        if ($answer === 'accepted' && !$new['works']) update_option(self::SAVED, ['works' => true] + $new, false);
        return $answer === 'accepted' || $new['works'] ? self::READY : self::WAITING;
    }

    /** What was kept of the key in use, while it is new. */
    private static function recent(): ?array
    {
        $saved = get_option(self::SAVED);
        $isNew = is_array($saved)
            && $saved['key'] === hash('sha256', (string) Runtime::settings()['api_key'])
            && time() - $saved['at'] < self::SETTLES_S;
        return $isNew ? $saved : null;
    }
}
