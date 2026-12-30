<?php
// A plan's response steps on WordPress's answer (response-steps.ts). PHP shows the headers as they stand, ours among
// them, and may ask several times before they leave, so the steps always start from WordPress's own.

namespace D3\Dna;

final class ResponseSteps
{
    /** headers_list() as lowercase name => values, in order. */
    public static function headersOf(array $headerList): array
    {
        $headers = [];
        foreach ($headerList as $line) {
            $colon = strpos($line, ':');
            if ($colon !== false) $headers[strtolower(substr($line, 0, $colon))][] = Protocol::trim(substr($line, $colon + 1));
        }

        return $headers;
    }

    /** PHP adds its default type as the headers leave, so until then headers_list() does not show it. */
    public static function withDefaultType(array $headers, $mimetype): array
    {
        return isset($headers['content-type']) || (string) $mimetype === '' ? $headers : $headers + ['content-type' => [(string) $mimetype]];
    }

    /**
     * The headers after the steps, and each step's outcome.
     * `$answer` is WordPress's own: its `status`, and its `headers` as headersOf() reads them.
     */
    public static function apply(array $steps, array $answer): array
    {
        $headers = $answer['headers'];
        // A protocol switch passes untouched.
        if ($answer['status'] === 101) return ['headers' => $headers, 'outcomes' => Plan::unrunOutcomes($steps)];

        $outcomes = [];
        foreach ($steps as $step) {
            if ($step['do'] === 'unread') {
                $outcomes[] = 'unsupported';
            } elseif (!self::conditionHolds($step['when'] ?? [], $answer['status'], $headers)) {
                $outcomes[] = 'skipped';
            } else {
                $headers = self::withHeaderStep($headers, $step);
                $outcomes[] = 'applied';
            }
        }

        return ['headers' => $headers, 'outcomes' => $outcomes];
    }

    private static function conditionHolds(array $when, $status, array $headers): bool
    {
        if (isset($when['status']) && !in_array($status, $when['status'], true)) return false;

        return !isset($when['type']) || in_array(self::mediaTypeOf($headers), $when['type'], true);
    }

    public static function mediaTypeOf(array $headers): string
    {
        return strtolower(Protocol::trim(explode(';', implode(', ', $headers['content-type'] ?? []), 2)[0]));
    }

    private static function withHeaderStep(array $headers, array $step): array
    {
        $name = $step['name'];
        if ($step['do'] === 'header.append') {
            $headers[$name][] = $step['value'];
        } elseif ($step['do'] === 'header.set') {
            $headers[$name] = [$step['value']];
        } else {
            unset($headers[$name]);
        }

        return $headers;
    }

    /** The names the steps may change. */
    public static function names(array $steps): array
    {
        return array_values(array_unique(array_map('strval', array_column($steps, 'name'))));
    }

    /**
     * WordPress's own headers, from those PHP holds now. `$kept` says, per name the steps may change, what WordPress
     * had (`own`) and what we left there (`left`): untouched since, it is what WordPress had; with values after ours,
     * WordPress added those; anything else WordPress has set over ours.
     */
    public static function ownHeaders(array $now, array $kept): array
    {
        foreach ($kept as $name => $was) {
            $values = $now[$name] ?? [];
            $ours = count($was['left']);
            if ($values === $was['left']) {
                $own = $was['own'];
            } elseif ($ours > 0 && array_slice($values, 0, $ours) === $was['left']) {
                $own = array_merge($was['own'], array_slice($values, $ours));
            } else {
                $own = $values;
            }

            unset($now[$name]);
            if ($own !== []) $now[$name] = $own;
        }

        return $now;
    }
}
