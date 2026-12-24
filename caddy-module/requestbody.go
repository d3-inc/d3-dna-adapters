package dna

import (
	"bytes"
	"io"
	"net/http"
	"strings"
	"time"
)

const (
	bufferedBodyMaxBytes = 1 << 20
	// defaultBodyWait bounds what an upload that stays open, or a client that stalls, adds before the decision.
	defaultBodyWait = time.Second
	bodyReadSize    = 32 << 10
)

const (
	omittedTooLarge   = "too-large"
	omittedUnreadable = "unreadable"
)

// requestBody holds the whole body, or names in `omitted` why it does not.
type requestBody struct {
	bytes   []byte
	omitted string
}

// bufferBody reads a body of up to the cap within the wait. Whole or not, the origin still gets what was read, then
// the rest as it arrives.
func bufferBody(w http.ResponseWriter, r *http.Request, wait time.Duration) requestBody {
	switch {
	case r.Body == nil || r.Body == http.NoBody || r.ContentLength == 0:
		return requestBody{}
	// The digest rules read none on these, but the origin gets it, so it is not reported as empty.
	case r.Method == http.MethodGet || r.Method == http.MethodHead:
		return requestBody{omitted: omittedUnreadable}
	case r.ContentLength > bufferedBodyMaxBytes:
		return requestBody{omitted: omittedTooLarge}
	case staysOpen(r):
		return requestBody{omitted: omittedUnreadable}
	}

	source := r.Body
	var head []byte
	replay := func(next io.Reader) {
		r.Body = replayedBody{Reader: io.MultiReader(bytes.NewReader(head), next, source), Closer: source}
	}
	timer := time.NewTimer(wait)
	defer timer.Stop()
	for {
		pending := readInBackground(source)
		select {
		case <-timer.C:
			replay(&pendingRead{from: pending})
			// Go's HTTP/1 server otherwise holds any answer back until the read still running returns.
			_ = http.NewResponseController(w).EnableFullDuplex()
			return requestBody{omitted: omittedUnreadable}
		case read := <-pending:
			head = append(head, read.bytes...)
			switch {
			case len(head) > bufferedBodyMaxBytes:
				replay(&pendingRead{result: &bodyRead{err: read.err}})
				return requestBody{omitted: omittedTooLarge}
			case read.err == io.EOF:
				replay(http.NoBody)
				return requestBody{bytes: head}
			case read.err != nil:
				replay(&pendingRead{result: &bodyRead{err: read.err}})
				return requestBody{omitted: omittedUnreadable}
			}
		}
	}
}

// staysOpen names the requests whose client waits for an answer before it ends the body.
func staysOpen(r *http.Request) bool {
	return r.Method == http.MethodConnect || r.Header.Get("Upgrade") != "" ||
		strings.HasPrefix(strings.ToLower(r.Header.Get("Content-Type")), "application/grpc")
}

type bodyRead struct {
	bytes []byte
	err   error
}

// readInBackground makes one read, whose result waits in the channel, so a read nobody collects ends by itself.
func readInBackground(source io.Reader) <-chan bodyRead {
	result := make(chan bodyRead, 1)
	go func() {
		chunk := make([]byte, bodyReadSize)
		n, err := source.Read(chunk)
		result <- bodyRead{bytes: chunk[:n], err: err}
	}()
	return result
}

// pendingRead replays one background read. It ends in EOF after a clean one, so a MultiReader goes on to the source.
type pendingRead struct {
	from   <-chan bodyRead
	result *bodyRead
}

func (p *pendingRead) Read(into []byte) (int, error) {
	if p.result == nil {
		read := <-p.from
		p.result = &read
	}
	if len(p.result.bytes) > 0 {
		n := copy(into, p.result.bytes)
		p.result.bytes = p.result.bytes[n:]
		return n, nil
	}
	if p.result.err != nil {
		return 0, p.result.err
	}
	return 0, io.EOF
}

type replayedBody struct {
	io.Reader
	io.Closer
}
