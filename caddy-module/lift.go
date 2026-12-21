package dna

import (
	"bytes"
	"math"
	"regexp"
	"strconv"
	"strings"
)

const (
	liftedValueMaxLength = 256
	liftBodyMaxBytes     = 1 << 20
)

var utf8ByteOrderMark = []byte("\xef\xbb\xbf")

var arrayIndex = regexp.MustCompile(`^(0|[1-9][0-9]*)$`)

func liftedValues(lifts []liftRule, facts requestFacts, contentType string, body []byte) map[string]string {
	var wanted []liftRule
	for _, lift := range lifts {
		if matchesRequest(lift.match, facts) {
			wanted = append(wanted, lift)
		}
	}
	if len(wanted) == 0 || !isJSONContentType(contentType) || len(body) == 0 || len(body) > liftBodyMaxBytes {
		return nil
	}
	document, ok := decodeJSON(bytes.TrimPrefix(body, utf8ByteOrderMark))
	if !ok {
		return nil
	}

	lifted := map[string]string{}
	for _, lift := range wanted {
		if value, ok := liftableText(readPointer(document, lift.pointer)); ok {
			lifted[lift.as] = value
		}
	}
	return lifted
}

type missing struct{}

func readPointer(document any, pointer string) any {
	node := document
	for _, token := range strings.Split(pointer[1:], "/") {
		key := strings.ReplaceAll(strings.ReplaceAll(token, "~1", "/"), "~0", "~")
		switch current := node.(type) {
		case []any:
			if !arrayIndex.MatchString(key) {
				return missing{}
			}
			index, err := strconv.Atoi(key)
			if err != nil || index >= len(current) {
				return missing{}
			}
			node = current[index]
		case map[string]any:
			child, ok := current[key]
			if !ok {
				return missing{}
			}
			node = child
		default:
			return missing{}
		}
	}
	return node
}

func liftableText(value any) (string, bool) {
	var text string
	switch v := value.(type) {
	case string:
		text = v
	case bool:
		text = strconv.FormatBool(v)
	default:
		f, ok := numberOf(value)
		if !ok || math.IsInf(f, 0) {
			return "", false
		}
		text = jsNumberText(f)
	}
	return text, len(text) <= liftedValueMaxLength && printableASCII.MatchString(text)
}

func isJSONContentType(contentType string) bool {
	mediaType, _, _ := strings.Cut(contentType, ";")
	mediaType = strings.ToLower(strings.TrimSpace(mediaType))
	return mediaType == "application/json" || strings.HasSuffix(mediaType, "+json")
}
