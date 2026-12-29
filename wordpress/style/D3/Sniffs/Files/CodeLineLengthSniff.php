<?php
// PSR-12's line length, counting code only: a sentence for a person is one string, however long it is.

namespace D3\Sniffs\Files;

use PHP_CodeSniffer\Files\File;
use PHP_CodeSniffer\Sniffs\Sniff;

final class CodeLineLengthSniff implements Sniff
{
    /** Set in phpcs.xml. */
    public $limit = 120;

    const TEXT = [T_CONSTANT_ENCAPSED_STRING, T_DOUBLE_QUOTED_STRING, T_HEREDOC, T_NOWDOC];

    public function register()
    {
        return [T_OPEN_TAG];
    }

    public function process(File $file, $start)
    {
        $lengths = [];
        $firstOn = [];
        foreach ($file->getTokens() as $at => $token) {
            $line = $token['line'];
            $firstOn[$line] = $firstOn[$line] ?? $at;
            $isText = in_array($token['code'], self::TEXT, true);
            $lengths[$line] = ($lengths[$line] ?? 0) + ($isText ? 0 : mb_strlen(rtrim($token['content'], "\r\n")));
        }
        foreach ($lengths as $line => $length) {
            if ($length > $this->limit) $file->addError('%s characters of code on one line; the limit is %s', $firstOn[$line], 'TooLong', [$length, $this->limit]);
        }

        return $file->numTokens;
    }
}
