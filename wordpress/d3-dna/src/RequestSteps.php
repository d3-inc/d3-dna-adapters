<?php
// A plan's request steps (plan.ts applyRequestSteps), on the request as DNA's relay gets it. Runtime.php makes the
// same edits to the copies PHP keeps for WordPress.

namespace D3\Dna;

final class RequestSteps
{
    /** The target and the headers (lowercase name => value) with every step this build runs applied, in order. */
    public static function apply(array $steps, $target, array $headers): array
    {
        foreach ($steps as $step) {
            if ($step['do'] === 'query.remove') {
                $target = Protocol::queryWithout($target, self::isParam($step['name']));
            } elseif ($step['do'] === 'cookie.remove') {
                $headers = self::with($headers, 'cookie', self::cookieWithout($headers['cookie'] ?? null, $step['name']));
            } elseif (in_array($step['do'], Plan::HEADER_STEPS, true)) {
                // As PHP names it for WordPress, which reads `x_tag` and `x-tag` as one header.
                $name = str_replace('_', '-', $step['name']);
                $headers = self::with($headers, $name, self::headerAfter($headers[$name] ?? null, $step));
            }
        }

        return [$target, $headers];
    }

    private static function with(array $headers, $name, $value): array
    {
        if ($value === null) {
            unset($headers[$name]);
        } else {
            $headers[$name] = $value;
        }

        return $headers;
    }

    /** What a header reads after its step, null for absent. */
    public static function headerAfter($value, array $step): ?string
    {
        if ($step['do'] === 'header.remove') return null;

        return $step['do'] === 'header.append' && $value !== null ? $value . ', ' . $step['value'] : $step['value'];
    }

    /** The Cookie header without the cookie of that name, null once empty; the rest as sent. */
    public static function cookieWithout($header, $name): ?string
    {
        if ($header === null) return null;

        return Protocol::cookieHeaderWithout($header, function ($each) use ($name) {
            return $each === $name;
        });
    }

    /** Whether a parameter's name, as the query writes it, is this one once decoded. */
    public static function isParam($name): callable
    {
        return function ($written) use ($name) {
            return self::decodedName($written) === $name;
        };
    }

    /** decodedQueryName: one that does not decode is read as it is written. */
    private static function decodedName($written): string
    {
        $spaced = str_replace('+', ' ', $written);
        if (preg_match('/%(?![0-9A-Fa-f]{2})/', $spaced) === 1) return $spaced;

        $decoded = rawurldecode($spaced);
        return preg_match('//u', $decoded) === 1 ? $decoded : $spaced;
    }
}
