package dna

import "encoding/base64"

func profileAsksForBody(held *profile, facts requestFacts) bool {
	if held == nil {
		return false
	}
	for _, match := range held.sendBody {
		if matchesRequest(match, facts) {
			return true
		}
	}
	return false
}

// bodyField is what the call says of the body. A site that keeps bodies back says so on every call, asked or not, so
// the endpoint never asks in vain.
func bodyField(body requestBody, asked, allowed bool) map[string]string {
	switch {
	case !allowed:
		return map[string]string{"omitted": "site"}
	case !asked:
		return nil
	case body.omitted != "":
		return map[string]string{"omitted": body.omitted}
	}
	return map[string]string{"base64": base64.StdEncoding.EncodeToString(body.bytes)}
}
