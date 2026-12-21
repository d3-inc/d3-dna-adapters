package dna

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"math"
	"strconv"
	"strings"
	"unicode/utf8"
)

// decodeJSON reads one JSON document as JSON.parse does, numbers kept as written, trailing bytes refused.
func decodeJSON(data []byte) (any, bool) {
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		return nil, false
	}
	if _, err := decoder.Token(); !errors.Is(err, io.EOF) {
		return nil, false
	}
	return value, true
}

// numberOf reads a JSON number as a JavaScript double: past the range it is infinite, as JSON.parse makes it.
func numberOf(value any) (float64, bool) {
	number, ok := value.(json.Number)
	if !ok {
		return 0, false
	}
	f, err := strconv.ParseFloat(string(number), 64)
	if err != nil && !errors.Is(err, strconv.ErrRange) {
		return 0, false
	}
	return f, true
}

func isWholeNumber(value any, min, max float64) (int, bool) {
	f, ok := numberOf(value)
	if !ok || math.IsInf(f, 0) || f != math.Trunc(f) || f < min || f > max {
		return 0, false
	}
	return int(f), true
}

// jsNumberText is String(number) in JavaScript, which is what a lifted number travels as.
func jsNumberText(f float64) string {
	switch {
	case math.IsNaN(f) || math.IsInf(f, 0):
		return "null"
	case f == 0:
		return "0"
	}
	if abs := math.Abs(f); abs >= 1e21 || abs < 1e-6 {
		text := strconv.FormatFloat(f, 'e', -1, 64)
		mantissa, exponent, _ := strings.Cut(text, "e")
		sign, digits := exponent[:1], strings.TrimLeft(exponent[1:], "0")
		return mantissa + "e" + sign + digits
	}
	return strconv.FormatFloat(f, 'f', -1, 64)
}

// jsonStringifiedSize is the UTF-8 length of JSON.stringify(value), so the profile cap reads as the endpoint's does.
func jsonStringifiedSize(value any) int {
	switch v := value.(type) {
	case nil:
		return len("null")
	case bool:
		if v {
			return len("true")
		}
		return len("false")
	case json.Number:
		f, _ := numberOf(v)
		return len(jsNumberText(f))
	case string:
		return jsonStringSize(v)
	case []any:
		size := len("[]") + max(len(v)-1, 0)
		for _, each := range v {
			size += jsonStringifiedSize(each)
		}
		return size
	case map[string]any:
		size := len("{}") + max(len(v)-1, 0)
		for key, each := range v {
			size += jsonStringSize(key) + len(":") + jsonStringifiedSize(each)
		}
		return size
	}
	return 0
}

func jsonStringSize(s string) int {
	size := len(`""`)
	for _, r := range s {
		switch {
		case r == '"' || r == '\\' || r == '\b' || r == '\f' || r == '\n' || r == '\r' || r == '\t':
			size += 2
		case r < 0x20:
			size += len(`\u0000`)
		default:
			size += utf8.RuneLen(r)
		}
	}
	return size
}

func isRecord(value any) (map[string]any, bool) {
	record, ok := value.(map[string]any)
	return record, ok
}

func hasOnly(record map[string]any, keys ...string) bool {
	for key := range record {
		if !contains(keys, key) {
			return false
		}
	}
	return true
}
