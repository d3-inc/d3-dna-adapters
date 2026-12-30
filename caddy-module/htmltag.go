package dna

import (
	"bytes"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/caddyserver/caddy/v2/modules/caddyhttp"
)

var attributeEscapes = strings.NewReplacer("&", "&amp;", `"`, "&quot;", "<", "&lt;", ">", "&gt;")

// renderTag writes a path with the site's origin, because a page's `<base>` would point it at another host.
func renderTag(insert htmlInsert, siteOrigin string) string {
	if insert.tag == "json" {
		return `<script type="application/ld+json">` + jsonForScript(insert.json) + `</script>`
	}
	var tag strings.Builder
	tag.WriteString("<" + insert.tag)
	for _, name := range tagRules[insert.tag].attributes {
		value, present := insert.attrs[name]
		if !present {
			continue
		}
		tag.WriteString(" " + name)
		if (name == "src" || name == "href") && strings.HasPrefix(value, "/") {
			value = siteOrigin + value
		}
		if value != "" {
			tag.WriteString(`="` + attributeEscapes.Replace(value) + `"`)
		}
	}
	tag.WriteString(">")
	if insert.tag == "script" {
		tag.WriteString("</script>")
	}
	return tag.String()
}

// jsonForScript escapes `<`, `>` and `&`, so a value can never close the script it is written in.
func jsonForScript(value json.RawMessage) string {
	var compact, escaped bytes.Buffer
	if json.Compact(&compact, value) != nil {
		return "null"
	}
	json.HTMLEscape(&escaped, compact.Bytes())
	return escaped.String()
}

// siteOriginOf is the scheme and host the visitor used. A proxy's word for the scheme counts only from one the site
// lists in trusted_proxies.
func siteOriginOf(r *http.Request) string {
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	if trusted, _ := caddyhttp.GetVar(r.Context(), caddyhttp.TrustedProxyVarKey).(bool); trusted {
		if forwarded := strings.ToLower(r.Header.Get("X-Forwarded-Proto")); forwarded == "http" || forwarded == "https" {
			scheme = forwarded
		}
	}
	return scheme + "://" + strings.ToLower(r.Host)
}
