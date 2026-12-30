<?php
// Adds tags to a page as it streams, at the start or end of its head or body. It reads the page as HTML, so a tag
// inside a comment, a script or a title is no anchor, and holds back only the few bytes a chunk may cut a name at.

namespace D3\Dna;

final class HtmlInserter
{
    // No name this needs to know is longer, so one that is passes without waiting for its end.
    const LONGEST_NAME = 9;
    const LETTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const SPACE = "\t\n\f\r ";
    // Elements whose content is text: no tag inside one counts.
    const TEXT_ELEMENTS = ['script', 'style', 'title', 'textarea', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript'];

    /** @var array<string, string> what is still to be added, by anchor */
    private $html;
    /** @var string bytes that may be the start of something, until the next chunk says */
    private $held = '';
    /** @var string what the next byte is read as: a method of this class */
    private $reads = 'text';

    /** @var array<string, bool> the page's head and body, while each is open */
    private $open = [];
    /** @var int the svg and math elements open here: inside one a text element may close itself, and CDATA is text */
    private $foreign = 0;
    /** @var string|null the text element being read */
    private $element = null;
    /** @var int how deep a script is in the `<!-- <script>` it may hold, whose end tag is not its own: 0, 1 or 2 */
    private $scriptDepth = 0;

    /** @var string|null the start tag being read; null for an end tag */
    private $tag = null;
    /** @var bool the tag's last byte was a slash, so `>` closes the element too */
    private $slash = false;

    /** @param array<string, string> $html what to add, by anchor */
    public function __construct(array $html)
    {
        $this->html = $html;
    }

    /** Drops the bytes held back, as an ob_clean() drops what the page has not sent. */
    public function clean()
    {
        $this->held = '';
    }

    /** The page's next bytes with the tags added; a few may be held back until the next call, or the last. */
    public function write($chunk, $last = false): string
    {
        $data = $this->held . $chunk;
        $this->held = '';
        $out = '';
        $from = 0;
        $at = 0;
        while ($at < strlen($data) && $this->html !== []) {
            $step = $this->{$this->reads}($data, $at);
            if ($step === null) {
                // Cut in the middle of something: the bytes from here wait for the rest.
                if (!$last) {
                    $this->held = (string) substr($data, $at);
                    $data = (string) substr($data, 0, $at);
                }
                break;
            }

            list($at, $insertAt, $anchor) = $step + [0, null, null];
            if ($anchor !== null && isset($this->html[$anchor])) {
                $out .= substr($data, $from, $insertAt - $from) . $this->html[$anchor];
                $from = $insertAt;
                unset($this->html[$anchor]);
            }
        }

        return $out . substr($data, $from);
    }

    // Each reader below takes the data and where it stands, and returns where the next one starts, with a place to add
    // at and its anchor if this is one; or null when the data ends before it can tell.

    private function text($data, $at): ?array
    {
        $open = strpos($data, '<', $at);
        if ($open === false) return [strlen($data)];
        if ($open > $at) return [$open];

        if (!isset($data[$at + 1])) return null;
        if ($data[$at + 1] === '!') return $this->declaration($data, $at);
        if ($data[$at + 1] === '?') return $this->goTo('bogusComment', $at + 2);

        $ends = $data[$at + 1] === '/';
        $nameAt = $at + ($ends ? 2 : 1);
        if (!isset($data[$nameAt])) return null;
        if (strspn($data, self::LETTERS, $nameAt, 1) === 0) return $ends ? $this->goTo('bogusComment', $nameAt) : [$nameAt];

        $length = strcspn($data, self::SPACE . '/>', $nameAt, self::LONGEST_NAME + 1);
        if ($nameAt + $length === strlen($data) && $length <= self::LONGEST_NAME) return null;

        $name = strtolower(substr($data, $nameAt, $length));
        $this->tag = $ends ? null : $name;
        $this->slash = false;
        $this->reads = 'tagName';
        return $ends ? $this->endTag($name, $at, $nameAt + $length) : [$nameAt + $length];
    }

    private function goTo($reader, $at): array
    {
        $this->reads = $reader;
        return [$at];
    }

    /** What is left of a name too long to be one this needs to know. */
    private function tagName($data, $at): array
    {
        $end = $at + strcspn($data, self::SPACE . '/>', $at);
        return $end === strlen($data) ? [$end] : $this->goTo('beforeAttribute', $end);
    }

    private function endTag($name, $tagAt, $next): array
    {
        if ($name === 'svg' || $name === 'math') $this->foreign = max($this->foreign - 1, 0);
        if (empty($this->open[$name])) return [$next];

        $this->open[$name] = false;
        return [$next, $tagAt, $name . '-end'];
    }

    /** The `>` of a tag. What a start tag opens is read from here. */
    private function tagEnd($at): array
    {
        $tag = $this->tag;
        $this->reads = 'text';
        if ($tag === 'head' || $tag === 'body') {
            $this->open[$tag] = true;
            return [$at + 1, $at + 1, $tag . '-start'];
        }

        if ($tag === 'svg' || $tag === 'math') {
            if (!$this->slash) $this->foreign++;
        } elseif ($tag === 'plaintext') {
            $this->reads = 'plaintext';
        } elseif (in_array($tag, self::TEXT_ELEMENTS, true) && !($this->foreign > 0 && $this->slash)) {
            $this->element = $tag;
            $this->scriptDepth = 0;
            $this->reads = $tag === 'script' ? 'script' : 'textElement';
        }

        return [$at + 1];
    }

    // ── Inside a tag, whose quoted values may hold a `>` ─────────────────────

    private function beforeAttribute($data, $at): array
    {
        $byte = $data[$at];
        if ($byte === '>') return $this->tagEnd($at);

        $this->slash = $byte === '/';
        if ($this->slash || strpos(self::SPACE, $byte) !== false) return [$at + 1];

        // Even a `=` starts a name here.
        return $this->goTo('attributeName', $at + 1);
    }

    private function attributeName($data, $at): array
    {
        $end = $at + strcspn($data, self::SPACE . '/>=', $at);
        if ($end === strlen($data)) return [$end];
        if ($data[$end] === '=') return $this->goTo('attributeValue', $end + 1);

        return $this->goTo(strpos(self::SPACE, $data[$end]) !== false ? 'afterAttributeName' : 'beforeAttribute', $end);
    }

    private function afterAttributeName($data, $at): array
    {
        $end = $at + strspn($data, self::SPACE, $at);
        if ($end === strlen($data)) return [$end];

        return $data[$end] === '=' ? $this->goTo('attributeValue', $end + 1) : $this->goTo('beforeAttribute', $end);
    }

    private function attributeValue($data, $at): array
    {
        $end = $at + strspn($data, self::SPACE, $at);
        if ($end === strlen($data)) return [$end];
        if ($data[$end] === '"') return $this->goTo('doubleQuoted', $end + 1);
        if ($data[$end] === "'") return $this->goTo('singleQuoted', $end + 1);

        return $this->goTo($data[$end] === '>' ? 'beforeAttribute' : 'unquoted', $end);
    }

    private function doubleQuoted($data, $at): array
    {
        return $this->past('"', $data, $at, 'beforeAttribute');
    }

    private function singleQuoted($data, $at): array
    {
        return $this->past("'", $data, $at, 'beforeAttribute');
    }

    private function unquoted($data, $at): array
    {
        $end = $at + strcspn($data, self::SPACE . '>', $at);
        return $end === strlen($data) ? [$end] : $this->goTo('beforeAttribute', $end);
    }

    /** Past the next such byte, or on through the chunk while there is none. */
    private function past($byte, $data, $at, $reader): array
    {
        $end = strpos($data, $byte, $at);
        return $end === false ? [strlen($data)] : $this->goTo($reader, $end + 1);
    }

    // ── What is no tag ───────────────────────────────────────────────────────

    private function declaration($data, $at): ?array
    {
        $opening = (string) substr($data, $at, 9);
        // From its own dashes: `<!-->` and `<!--->` are whole comments.
        if (strncmp($opening, '<!--', 4) === 0) return $this->goTo('commentStart', $at + 2);
        if ($this->foreign > 0 && $opening === '<![CDATA[') return $this->goTo('cdata', $at + 9);

        // Cut before it can be told from a comment, or from CDATA.
        $cut = Protocol::startsWith('<!--', $opening) || ($this->foreign > 0 && Protocol::startsWith('<![CDATA[', $opening));
        return $cut ? null : $this->goTo('bogusComment', $at + 2);
    }

    private function bogusComment($data, $at): array
    {
        return $this->past('>', $data, $at, 'text');
    }

    private function commentStart($data, $at): ?array
    {
        $opening = (string) substr($data, $at, 4);
        foreach (['-->', '--->'] as $whole) {
            if (Protocol::startsWith($opening, $whole)) return $this->goTo('text', $at + strlen($whole));
            if (Protocol::startsWith($whole, $opening)) return null;
        }

        return $this->goTo('comment', $at + 2);
    }

    private function comment($data, $at): ?array
    {
        return $this->until('/--!?>/', 3, $data, $at);
    }

    private function cdata($data, $at): ?array
    {
        return $this->until('/\]\]>/', 2, $data, $at);
    }

    private function plaintext($data): array
    {
        return [strlen($data)];
    }

    /** Past the pattern's next match, to text. With none, all but the last `$tail` bytes, which could start one. */
    private function until($pattern, $tail, $data, $at): ?array
    {
        if (preg_match($pattern, $data, $match, PREG_OFFSET_CAPTURE, $at) === 1) {
            return $this->goTo('text', $match[0][1] + strlen($match[0][0]));
        }

        $next = max($at, strlen($data) - $tail);
        return $next === $at ? null : [$next];
    }

    // ── Elements whose content is text ───────────────────────────────────────

    private function textElement($data, $at): ?array
    {
        $ends = preg_match('~</' . $this->element . '(?=[\t\n\f\r />])~i', $data, $match, PREG_OFFSET_CAPTURE, $at) === 1;
        return $ends ? $this->closeElement($match[0][1] + strlen($match[0][0])) : $this->nearEnd($data, $at);
    }

    /** A script ends at `</script`, except inside a `<script` that follows a `<!--` in it. */
    private function script($data, $at): ?array
    {
        $tokens = [
            '~<!--|</script(?=[\t\n\f\r />])~i',
            '~-->|</?script(?=[\t\n\f\r />])~i',
            '~-->|</script(?=[\t\n\f\r />])~i',
        ];
        if (preg_match($tokens[$this->scriptDepth], $data, $match, PREG_OFFSET_CAPTURE, $at) !== 1) return $this->nearEnd($data, $at);

        list($token, $foundAt) = $match[0];
        $next = $foundAt + strlen($token);
        if ($token === '<!--') {
            $this->scriptDepth = 1;
            // Its own dashes may end it at once: `<!-->`.
            return [$foundAt + 2];
        }
        if ($token === '-->') {
            $this->scriptDepth = 0;
            return [$next];
        }
        if ($token[1] !== '/') {
            $this->scriptDepth = 2;
            return [$next];
        }
        if ($this->scriptDepth === 2) {
            $this->scriptDepth = 1;
            return [$next];
        }

        return $this->closeElement($next);
    }

    /** On through the chunk, but for a last `<` or `-` that could start what ends the element. */
    private function nearEnd($data, $at): ?array
    {
        $near = max($at, strlen($data) - strlen('</' . $this->element));
        $next = $near + strcspn($data, '<-', $near);
        return $next === $at ? null : [$next];
    }

    private function closeElement($next): array
    {
        $this->element = null;
        $this->tag = null;
        $this->slash = false;
        return $this->goTo('beforeAttribute', $next);
    }
}
