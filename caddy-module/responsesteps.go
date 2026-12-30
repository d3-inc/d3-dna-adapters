package dna

import (
	"errors"
	"net/http"
	"strings"

	"github.com/caddyserver/caddy/v2/modules/caddyhttp"
)

type stepOutcome string

const (
	stepApplied     stepOutcome = "applied"
	stepSkipped     stepOutcome = "skipped"
	stepUnsupported stepOutcome = "unsupported"
)

// originAnswer is what a step's condition and its fit are read from: the answer as it came, before any step.
type originAnswer struct {
	status    int
	mediaType string
	// wholeBody is whether a body follows that a step may read and change.
	wholeBody bool
}

func answerOf(status int, method string, header http.Header) originAnswer {
	return originAnswer{
		status: status, mediaType: mediaTypeOf(header), wholeBody: holdsWholeBody(status, method, header),
	}
}

// answerWithoutPage is Caddy's own answer when no handler wrote one: an error it reports, or an empty 200.
func answerWithoutPage(err error, header http.Header) originAnswer {
	status := http.StatusOK
	if err != nil {
		status = http.StatusInternalServerError
	}
	var reported caddyhttp.HandlerError
	if errors.As(err, &reported) && reported.StatusCode != 0 {
		status = reported.StatusCode
	}
	return originAnswer{status: status, mediaType: mediaTypeOf(header)}
}

func mediaTypeOf(header http.Header) string {
	mediaType, _, _ := strings.Cut(header.Get("Content-Type"), ";")
	return strings.ToLower(strings.TrimSpace(mediaType))
}

func holdsWholeBody(status int, method string, header http.Header) bool {
	switch status {
	case http.StatusSwitchingProtocols, http.StatusNoContent, http.StatusResetContent, http.StatusPartialContent,
		http.StatusNotModified:
		return false
	}
	encoding := strings.ToLower(strings.TrimSpace(strings.Join(header.Values("Content-Encoding"), ", ")))
	return method != http.MethodHead && len(header.Values("Content-Range")) == 0 &&
		(encoding == "" || encoding == "identity") && !hasCacheDirective(header, "no-transform")
}

func hasCacheDirective(header http.Header, wanted string) bool {
	for _, part := range strings.Split(strings.Join(header.Values("Cache-Control"), ","), ",") {
		name, _, _ := strings.Cut(part, "=")
		if strings.EqualFold(strings.TrimSpace(name), wanted) {
			return true
		}
	}
	return false
}

func (c *stepCondition) holds(answer originAnswer) bool {
	if c == nil {
		return true
	}
	return (c.statuses == nil || containsInt(c.statuses, answer.status)) &&
		(c.types == nil || contains(c.types, answer.mediaType))
}

func containsInt(list []int, value int) bool {
	for _, each := range list {
		if each == value {
			return true
		}
	}
	return false
}

// describesBytes names the headers that no longer hold once a page is edited.
var describesBytes = []string{"content-length", "content-digest", "repr-digest", "content-md5", "etag"}

// runResponseSteps edits the headers in place, in order, and says what became of each step. inserts holds the page
// edits that apply, by the place each goes to.
func runResponseSteps(header http.Header, answer originAnswer, steps []planStep, siteOrigin string) (outcomes []stepOutcome, inserts map[string]string) {
	inserts = map[string]string{}
	for _, step := range steps {
		outcome := runResponseStep(header, answer, step)
		if step.do == stepHTMLInsert && outcome == stepApplied {
			inserts[step.insert.at] += renderTag(step.insert, siteOrigin)
		}
		outcomes = append(outcomes, outcome)
	}
	if len(inserts) > 0 {
		for _, name := range describesBytes {
			removeHeader(header, name)
		}
	}
	return outcomes, inserts
}

func runResponseStep(header http.Header, answer originAnswer, step planStep) stepOutcome {
	switch {
	case answer.status == http.StatusSwitchingProtocols:
		return stepSkipped
	case step.do == stepUnread:
		return stepUnsupported
	case !step.when.holds(answer):
		return stepSkipped
	case applyHeaderStep(header, step):
		return stepApplied
	case !answer.wholeBody:
		return stepSkipped
	case step.do == stepHTMLInsert && answer.mediaType == "text/html":
		return stepApplied
	case step.do == stepHTMLInsert:
		return stepSkipped
	}
	return stepUnsupported
}

// applyHeaderStep is false for a step of another kind.
func applyHeaderStep(header http.Header, step planStep) bool {
	switch step.do {
	case stepHeaderSet:
		removeHeader(header, step.name)
		header.Set(step.name, step.value)
	case stepHeaderAppend:
		appendHeader(header, step.name, step.value)
	case stepHeaderRemove:
		removeHeader(header, step.name)
	default:
		return false
	}
	return true
}

// appendHeader adds a value after every value the answer has, whatever case each was written in.
func appendHeader(header http.Header, name, value string) {
	values := header.Values(name)
	for each, more := range header {
		if strings.EqualFold(each, name) && each != http.CanonicalHeaderKey(name) {
			values = append(values, more...)
			delete(header, each)
		}
	}
	header[http.CanonicalHeaderKey(name)] = append(values, value)
}

// removeHeader reads names in any case, as a handler may have written one to the map uncanonicalized.
func removeHeader(header http.Header, name string) {
	for each := range header {
		if strings.EqualFold(each, name) {
			delete(header, each)
		}
	}
}

// editsPage is whether an insert may run, so that the origin must send a page that can be read.
func editsPage(steps []planStep) bool {
	for _, step := range steps {
		if step.do == stepHTMLInsert {
			return true
		}
	}
	return false
}

func requiredStepFailed(steps []planStep, outcomes []stepOutcome) bool {
	for i, outcome := range outcomes {
		if outcome == stepUnsupported && steps[i].isRequired() {
			return true
		}
	}
	return false
}

// needsAMissingStep is whether a required step cannot run whatever the origin answers, so the origin is not called.
func (p plan) needsAMissingStep() bool {
	return hasUnreadRequiredStep(p.request) || hasUnreadRequiredStep(p.response)
}

func hasUnreadRequiredStep(steps []planStep) bool {
	for _, step := range steps {
		if step.do == stepUnread && step.isRequired() {
			return true
		}
	}
	return false
}
