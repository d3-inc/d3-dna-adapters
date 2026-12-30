package dna

import (
	"encoding/json"
	"regexp"
	"strings"
	"sync"
	"time"
)

const (
	profileStoreMaxHosts = 256
	// profileRefreshInterval is the longest a host goes without a call while requests arrive that a block rule or
	// sampling would answer without one.
	profileRefreshInterval = time.Minute
	// relayPause is how long a host's relay rules are skipped after a relay fails, so a service that is down costs one
	// request a minute, not every page a rule names.
	relayPause = time.Minute
)

var plainHost = regexp.MustCompile(`^(?:[a-z0-9_-]+(?:\.[a-z0-9_-]+)*|\[[0-9a-f:.]+\])$`)

func profileHostOf(host string) (string, bool) {
	for i := 0; i < len(host); i++ {
		if host[i] < 0x21 || host[i] > 0x7e {
			return "", false
		}
	}
	lowered := strings.ToLower(host)
	portAt := strings.Index(lowered, ":")
	if strings.HasPrefix(lowered, "[") {
		portAt = strings.Index(lowered, "]:") + 1
	}
	named := lowered
	if portAt > 0 {
		named = lowered[:portAt]
	}
	named = strings.TrimRight(named, ".")
	return named, plainHost.MatchString(named)
}

type heldProfile struct {
	profile   *profile
	expiresAt time.Time
	order     uint64
}

// profileStore holds one profile per host in memory. A restart holds nothing, so each host's first request calls.
type profileStore struct {
	mu         sync.Mutex
	held       map[string]*heldProfile
	lastCallAt map[string]time.Time
	// relaysPausedUntil is held as widely as the profiles are.
	relaysPausedUntil map[string]time.Time
	maxHosts          int
	next              uint64
}

func newProfileStore(maxHosts int) *profileStore {
	return &profileStore{
		held: map[string]*heldProfile{}, lastCallAt: map[string]time.Time{},
		relaysPausedUntil: map[string]time.Time{}, maxHosts: maxHosts,
	}
}

func (s *profileStore) current(host string, now time.Time) *profile {
	key, keyed := profileHostOf(host)
	if !keyed {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	entry, ok := s.held[key]
	if !ok {
		return nil
	}
	if !now.Before(entry.expiresAt) {
		delete(s.held, key)
		// Its rate-1 rules went with it, so the next request asks again rather than being drawn at the site's own rate.
		delete(s.lastCallAt, key)
		return nil
	}
	return entry.profile
}

func (s *profileStore) remember(host string, p *profile, now time.Time) {
	key, keyed := profileHostOf(host)
	if !keyed {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.next++
	s.held[key] = &heldProfile{
		profile:   p,
		expiresAt: now.Add(time.Duration(p.ttlSeconds) * time.Second),
		order:     s.next,
	}
	s.rememberCall(key, now)
	s.dropOldestPastLimit()
}

func (s *profileStore) forget(host string) {
	key, keyed := profileHostOf(host)
	if !keyed {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.held, key)
}

type profileTaken int

const (
	profileNone profileTaken = iota
	profileKept
	profileDropped
	profileRefused
)

// takeFromDecision holds the profile a decision carried. One this build cannot read is refused and the old one goes
// too, since the endpoint sent a new one only because the old one is out of date.
func (s *profileStore) takeFromDecision(host string, raw json.RawMessage, now time.Time) profileTaken {
	if _, keyed := profileHostOf(host); raw == nil || !keyed {
		return profileNone
	}
	document, ok := decodeJSON(raw)
	if ok && document == nil {
		s.forget(host)
		return profileDropped
	}
	parsed := parseProfile(document)
	if !ok || parsed == nil {
		s.forget(host)
		return profileRefused
	}
	s.remember(host, parsed, now)
	return profileKept
}

// claimRefresh is true where the host has had no call for a minute: that request takes one, and claims the turn.
func (s *profileStore) claimRefresh(host string, now time.Time) bool {
	key, keyed := profileHostOf(host)
	if !keyed {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if last, called := s.lastCallAt[key]; called && now.Sub(last) < profileRefreshInterval {
		return false
	}
	return s.rememberCall(key, now)
}

func (s *profileStore) noteCall(host string, now time.Time) {
	key, keyed := profileHostOf(host)
	if !keyed {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.rememberCall(key, now)
}

func (s *profileStore) pauseRelays(host string, now time.Time) {
	key, keyed := profileHostOf(host)
	if !keyed {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.relaysPausedUntil[key] = now.Add(relayPause)
	for len(s.relaysPausedUntil) > s.maxHosts {
		delete(s.relaysPausedUntil, oldestOf(s.relaysPausedUntil))
	}
}

func (s *profileStore) relaysPaused(host string, now time.Time) bool {
	key, keyed := profileHostOf(host)
	if !keyed {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	until, paused := s.relaysPausedUntil[key]
	if paused && !now.Before(until) {
		delete(s.relaysPausedUntil, key)
		return false
	}
	return paused
}

func oldestOf(times map[string]time.Time) string {
	oldestHost, oldest := "", time.Time{}
	for host, at := range times {
		if oldestHost == "" || at.Before(oldest) {
			oldestHost, oldest = host, at
		}
	}
	return oldestHost
}

// rememberCall is false where remembering this call would forget another host's from the last minute. Past that many
// busy hosts every request would otherwise find its host forgotten, claim a turn, and switch sampling off.
func (s *profileStore) rememberCall(key string, now time.Time) bool {
	if _, known := s.lastCallAt[key]; !known && len(s.lastCallAt) >= s.maxHosts {
		oldestHost := oldestOf(s.lastCallAt)
		if now.Sub(s.lastCallAt[oldestHost]) < profileRefreshInterval {
			return false
		}
		delete(s.lastCallAt, oldestHost)
	}
	s.lastCallAt[key] = now
	return true
}

func (s *profileStore) dropOldestPastLimit() {
	for len(s.held) > s.maxHosts {
		oldestHost, oldest := "", uint64(0)
		for host, entry := range s.held {
			if oldestHost == "" || entry.order < oldest {
				oldestHost, oldest = host, entry.order
			}
		}
		delete(s.held, oldestHost)
	}
}
