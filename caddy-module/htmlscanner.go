package dna

import (
	"bytes"
	"slices"
)

// The elements whose content is text, not markup, up to their own end tag. A browser that runs scripts reads a
// noscript that way too, and nothing ends a plaintext.
var textElements = []string{
	"script", "style", "title", "textarea", "xmp", "iframe", "noembed", "noframes", "noscript", "plaintext",
}

type scanState int

const (
	inMarkup scanState = iota
	// afterOpen follows a `<`, and afterClose a `</`.
	afterOpen
	afterClose
	inTagName
	beforeAttribute
	inAttributeName
	afterAttributeName
	beforeAttributeValue
	inQuotedValue
	inUnquotedValue
	// inDeclaration is a doctype or anything else that ends at the first `>`.
	inDeclaration
	inComment
	inText
	afterTextOpen
	inTextTagName
)

// Four bytes as htmlScanner.recent holds them.
const (
	opensComment          = '<'<<24 | '!'<<16 | '-'<<8 | '-'
	closesCommentWithBang = '-'<<24 | '-'<<16 | '!'<<8 | '>'
)

// scriptEscape is how far a script's text is into `<!-- <script>`, inside which `</script>` does not end it.
type scriptEscape int

const (
	notEscaped scriptEscape = iota
	escapedOnce
	escapedTwice
)

// tagNameKept holds one byte more than any name the scanner looks for, so a longer name never equals one.
const tagNameKept = len("plaintext") + 1

// htmlScanner adds tags to a page as it streams. It reads the page as a browser's tokenizer does, and between chunks
// keeps only its place and an end tag it has not read the name of yet: `</head` at most.
type htmlScanner struct {
	inserts map[string]string

	state   scanState
	closing bool
	name    []byte
	quote   byte
	textOf  string
	escape  scriptEscape
	recent  uint32
	// bytesIn counts the bytes of a declaration or a comment, as far as either needs to know.
	bytesIn    int
	headOpened bool
	bodyOpened bool

	out   []byte
	tagAt int
	held  []byte
}

func newHTMLScanner(inserts map[string]string) *htmlScanner { return &htmlScanner{inserts: inserts} }

// feed returns the page so far, with each tag whose place has come. What it returns is valid until the next feed.
func (s *htmlScanner) feed(chunk []byte) []byte {
	if len(s.inserts) == 0 && len(s.held) == 0 {
		return chunk
	}
	s.out = append(s.out[:0], s.held...)
	s.held, s.tagAt = s.held[:0], 0
	for len(chunk) > 0 {
		if len(s.inserts) == 0 {
			s.out = append(s.out, chunk...)
			return s.out
		}
		if s.state == inMarkup {
			next := bytes.IndexByte(chunk, '<')
			if next == -1 {
				next = len(chunk)
			}
			s.out = append(s.out, chunk[:next]...)
			if chunk = chunk[next:]; len(chunk) == 0 {
				break
			}
		}
		s.out = append(s.out, chunk[0])
		s.advance(chunk[0])
		chunk = chunk[1:]
	}
	if s.mayBeAnEndTagToPrecede() {
		s.held = append(s.held, s.out[s.tagAt:]...)
		return s.out[:s.tagAt]
	}
	return s.out
}

// rest is what feed held back, once the page has ended.
func (s *htmlScanner) rest() []byte {
	held := s.held
	s.held = nil
	return held
}

func (s *htmlScanner) mayBeAnEndTagToPrecede() bool {
	switch s.state {
	case afterOpen, afterClose:
		return s.awaitsEndOf("head") || s.awaitsEndOf("body")
	case inTagName:
		return s.closing && (s.awaitsEndOf("head") && bytes.HasPrefix([]byte("head"), s.name) ||
			s.awaitsEndOf("body") && bytes.HasPrefix([]byte("body"), s.name))
	}
	return false
}

func (s *htmlScanner) awaitsEndOf(element string) bool {
	opened := element == "head" && s.headOpened || element == "body" && s.bodyOpened
	return opened && s.inserts[element+"-end"] != ""
}

func (s *htmlScanner) advance(c byte) {
	s.recent = s.recent<<8 | uint32(c)
	switch s.state {
	case inMarkup:
		s.openAt(c)
	case afterOpen:
		s.afterOpenBracket(c)
	case afterClose:
		switch {
		case isASCIILetter(c):
			s.startName(c, true, inTagName)
		case c == '>':
			s.state = inMarkup
		default:
			s.state, s.bytesIn = inDeclaration, 0
		}
	case inTagName:
		if isNameEnd(c) {
			s.nameRead()
			s.state = beforeAttribute
			s.endTagAt(c)
		} else {
			s.extendName(c)
		}
	case beforeAttribute, inAttributeName, afterAttributeName, beforeAttributeValue, inQuotedValue, inUnquotedValue:
		s.inAttributes(c)
	case inDeclaration:
		s.inDeclaration(c)
	case inComment:
		s.inComment(c)
	default:
		s.inElementText(c)
	}
}

// openAt notes where a tag may begin, so that a tag of ours can go before it.
func (s *htmlScanner) openAt(c byte) {
	if c == '<' {
		s.state = afterOpen
		s.tagAt = len(s.out) - 1
	} else {
		s.state = inMarkup
	}
}

func (s *htmlScanner) afterOpenBracket(c byte) {
	switch {
	case isASCIILetter(c):
		s.startName(c, false, inTagName)
	case c == '/':
		s.state = afterClose
	case c == '!' || c == '?':
		s.state, s.bytesIn = inDeclaration, 0
	default:
		s.openAt(c)
	}
}

func (s *htmlScanner) startName(c byte, closing bool, state scanState) {
	s.name = s.name[:0]
	s.extendName(c)
	s.closing = closing
	s.state = state
}

func (s *htmlScanner) extendName(c byte) {
	if 'A' <= c && c <= 'Z' {
		c += 'a' - 'A'
	}
	if len(s.name) < tagNameKept {
		s.name = append(s.name, c)
	}
}

// nameRead puts what goes before an end tag in front of it.
func (s *htmlScanner) nameRead() {
	name := string(s.name)
	if s.closing && (name == "head" || name == "body") && s.awaitsEndOf(name) {
		s.out = slices.Insert(s.out, s.tagAt, []byte(s.take(name+"-end"))...)
	}
}

func (s *htmlScanner) take(anchor string) string {
	html := s.inserts[anchor]
	delete(s.inserts, anchor)
	return html
}

// endTagAt ends the tag at its `>`: a start tag then takes what goes after it, or begins an element of text.
func (s *htmlScanner) endTagAt(c byte) {
	if c != '>' {
		return
	}
	s.state = inMarkup
	if s.closing {
		return
	}
	switch name := string(s.name); {
	case name == "head":
		s.headOpened = true
		s.out = append(s.out, s.take("head-start")...)
	case name == "body":
		s.bodyOpened = true
		s.out = append(s.out, s.take("body-start")...)
	case contains(textElements, name):
		s.textOf, s.escape, s.recent = name, notEscaped, 0
		s.state = inText
	}
}

// inAttributes follows quotes only where a value begins with one: a quote inside a name opens nothing.
func (s *htmlScanner) inAttributes(c byte) {
	switch s.state {
	case inQuotedValue:
		if c == s.quote {
			s.state = beforeAttribute
		}
		return
	case beforeAttributeValue:
		switch {
		case c == '"' || c == '\'':
			s.quote, s.state = c, inQuotedValue
		case c != '>' && !isHTMLSpace(c):
			s.state = inUnquotedValue
		}
	case inUnquotedValue:
		if isHTMLSpace(c) {
			s.state = beforeAttribute
		}
	case inAttributeName, afterAttributeName:
		switch {
		case c == '=':
			s.state = beforeAttributeValue
		case c == '/':
			s.state = beforeAttribute
		case isHTMLSpace(c):
			s.state = afterAttributeName
		default:
			s.state = inAttributeName
		}
	case beforeAttribute:
		if c != '/' && !isHTMLSpace(c) {
			s.state = inAttributeName
		}
	}
	s.endTagAt(c)
}

func (s *htmlScanner) inDeclaration(c byte) {
	s.bytesIn = min(s.bytesIn+1, len("--")+1)
	switch {
	case s.recent == opensComment && s.bytesIn == len("--"):
		s.state, s.bytesIn = inComment, 0
	case c == '>':
		s.state = inMarkup
	}
}

// inComment ends at `-->`, whose dashes may be the opening ones, or at `--!>`, whose dashes may not.
func (s *htmlScanner) inComment(c byte) {
	s.bytesIn = min(s.bytesIn+1, len("--!>"))
	if s.endsWithDashes(c) || s.recent == closesCommentWithBang && s.bytesIn == len("--!>") {
		s.state = inMarkup
	}
}

func (s *htmlScanner) endsWithDashes(c byte) bool {
	return c == '>' && s.recent>>8&0xffff == '-'<<8|'-'
}

func (s *htmlScanner) inElementText(c byte) {
	if s.textOf == "script" {
		if s.escape == notEscaped && s.recent == opensComment {
			s.escape = escapedOnce
		} else if s.escape != notEscaped && s.endsWithDashes(c) {
			s.escape = notEscaped
		}
	}
	switch {
	case s.state == afterTextOpen && c == '/':
		s.name, s.closing, s.state = s.name[:0], true, inTextTagName
	case s.state == afterTextOpen && s.escape == escapedOnce && isASCIILetter(c):
		s.startName(c, false, inTextTagName)
	case s.state == inTextTagName && isASCIILetter(c):
		s.extendName(c)
	case s.state == inTextTagName && isNameEnd(c):
		s.state = inText
		s.textTagRead(c)
	case c == '<':
		s.state = afterTextOpen
	default:
		s.state = inText
	}
}

func (s *htmlScanner) textTagRead(c byte) {
	if string(s.name) != s.textOf || s.textOf == "plaintext" {
		return
	}
	switch {
	case !s.closing:
		s.escape = escapedTwice
	case s.escape == escapedTwice:
		s.escape = escapedOnce
	default:
		s.state = beforeAttribute
		s.endTagAt(c)
	}
}

func isNameEnd(c byte) bool { return isHTMLSpace(c) || c == '/' || c == '>' }

func isHTMLSpace(c byte) bool { return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' }

func isASCIILetter(c byte) bool { return 'a' <= c && c <= 'z' || 'A' <= c && c <= 'Z' }
