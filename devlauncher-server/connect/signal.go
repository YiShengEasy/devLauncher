package main

import (
	"errors"
	"regexp"
	"sync"
	"time"
)

// Signal carries negotiation data only. A successful exchange grants no
// access to the desktop, files or conversations.
type Signal struct {
	To      string `json:"to"`
	From    string `json:"from"`
	Kind    string `json:"kind"`
	Session string `json:"session"`
	Data    string `json:"data"`
}

const (
	signalLifetime       = 90 * time.Second
	maxNegotiations      = 64
	maxGroupNegotiations = maxNegotiations / 2
	maxPerPeer           = 4
	maxCandidates        = 32
)

var (
	validSignalSession = regexp.MustCompile(`^[a-zA-Z0-9_-]{16,96}$`)
	errSignal          = errors.New("invalid or unavailable negotiation")
)

// Session names come from clients. Only the authenticated device supplies the
// namespace, including when TURN looks up a previously answered offer.
type negotiationKey struct {
	group, session string
}

type negotiation struct {
	initiator, responder string
	expires              time.Time
	answered, closed     bool
	candidates           [2]int
}

func (n *negotiation) includes(id string) bool {
	return id == n.initiator || id == n.responder
}

// The queue is bounded by the number of sessions and messages per session.
// Keep closed IDs until expiry so delayed candidates can't enter a new exchange.
type signals struct {
	mu       sync.Mutex
	sessions map[negotiationKey]*negotiation
	pending  map[string][]Signal
}

// Call with mu held. Compact in place and drop references to SDP/ICE payloads.
func (s *signals) prune(now time.Time) {
	for key, n := range s.sessions {
		if !now.Before(n.expires) {
			delete(s.sessions, key)
		}
	}
	for group := range s.pending {
		s.drain(group, "", now)
	}
}

// An empty recipient only drops expired and revoked signals.
func (s *signals) drain(group, recipient string, now time.Time) []Signal {
	result := []Signal{}
	queue := s.pending[group]
	out := queue[:0]
	for _, m := range queue {
		n := s.sessions[negotiationKey{group, m.Session}]
		if n == nil || !now.Before(n.expires) {
			continue
		}
		if m.To == recipient {
			result = append(result, m)
		} else {
			out = append(out, m)
		}
	}
	clear(queue[len(out):])
	if len(out) == 0 {
		delete(s.pending, group)
	} else {
		s.pending[group] = out
	}
	return result
}

func (s *signals) send(from, to Device, m Signal) error {
	if from.Pending || to.Pending || from.ID == "" || to.ID == "" || from.ID == to.ID || from.GroupID == "" || from.GroupID != to.GroupID ||
		(!from.Owner && !to.Owner) || m.To != to.ID || (m.From != "" && m.From != from.ID) ||
		!validSignalSession.MatchString(m.Session) || len(m.Data) > 32<<10 || (m.Data == "") != (m.Kind == "close") {
		return errSignal
	}
	m.From = from.ID
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	if from.ExpiresAt <= now.UnixMilli() || to.ExpiresAt <= now.UnixMilli() {
		return errSignal
	}
	key := negotiationKey{from.GroupID, m.Session}
	if m.Kind == "offer" {
		s.prune(now)
		if s.sessions[key] != nil || len(s.sessions) >= maxNegotiations {
			return errSignal
		}
		peers, total, groupCount := 0, 0, 0
		for k, other := range s.sessions {
			if k.group != key.group {
				continue
			}
			groupCount++
			if other.includes(from.ID) && other.includes(to.ID) {
				total++
				if !other.closed {
					peers++
				}
			}
		}
		if groupCount >= maxGroupNegotiations || peers >= maxPerPeer || total >= 2*maxPerPeer {
			return errSignal
		}
		if s.sessions == nil {
			s.sessions = make(map[negotiationKey]*negotiation)
			s.pending = make(map[string][]Signal)
		}
		s.sessions[key] = &negotiation{initiator: from.ID, responder: to.ID, expires: time.UnixMilli(min(now.Add(signalLifetime).UnixMilli(), from.ExpiresAt, to.ExpiresAt))}
	} else {
		n := s.sessions[key]
		if n == nil || n.closed || !now.Before(n.expires) || !n.includes(from.ID) || !n.includes(to.ID) {
			return errSignal
		}
		switch m.Kind {
		case "answer":
			if from.ID != n.responder || n.answered {
				return errSignal
			}
			n.answered = true
		case "candidate":
			side := 0
			if from.ID == n.responder {
				side = 1
			}
			if len(m.Data) > 2048 || n.candidates[side] >= maxCandidates {
				return errSignal
			}
			n.candidates[side]++
		case "close":
			n.closed = true
		default:
			return errSignal
		}
	}
	s.pending[key.group] = append(s.pending[key.group], m)
	return nil
}

func (s *signals) poll(me Device) []Signal {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	if me.Pending || me.ExpiresAt <= now.UnixMilli() {
		return []Signal{}
	}
	return s.drain(me.GroupID, me.ID, now)
}

func (s *signals) remove(group, id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for key, n := range s.sessions {
		if key.group == group && n.includes(id) {
			delete(s.sessions, key)
		}
	}
	s.drain(group, "", time.Now())
}

func (s *signals) removeGroup(group string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for key := range s.sessions {
		if key.group == group {
			delete(s.sessions, key)
		}
	}
	delete(s.pending, group)
}
