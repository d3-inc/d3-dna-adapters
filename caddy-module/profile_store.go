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
	// profileRefreshInterval is how often a host's block rules give way to one call, so a rule that blocks too much
	// is replaced within a minute.
	profileRefreshInterval = time.Minute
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
	profile    *profile
	expiresAt  time.Time
	lastCallAt time.Time
	order      uint64
}

// profileStore holds one profile per host in memory. A restart holds nothing, so each host's first request calls.
type profileStore struct {
	mu       sync.Mutex
	held     map[string]*heldProfile
	maxHosts int
	next     uint64
}

func newProfileStore(maxHosts int) *profileStore {
	return &profileStore{held: map[string]*heldProfile{}, maxHosts: maxHosts}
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
		profile:    p,
		expiresAt:  now.Add(time.Duration(p.ttlSeconds) * time.Second),
		lastCallAt: now,
		order:      s.next,
	}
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

func (s *profileStore) claimRefresh(host string, now time.Time) bool {
	key, keyed := profileHostOf(host)
	if !keyed {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	entry, ok := s.held[key]
	if !ok || now.Sub(entry.lastCallAt) < profileRefreshInterval {
		return false
	}
	entry.lastCallAt = now
	return true
}

func (s *profileStore) noteCall(host string, now time.Time) {
	key, keyed := profileHostOf(host)
	if !keyed {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if entry, ok := s.held[key]; ok {
		entry.lastCallAt = now
	}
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
