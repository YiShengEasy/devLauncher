package main

import (
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestSignalingIsolation(t *testing.T) {
	var s signals
	until := time.Now().Add(time.Hour).UnixMilli()
	mac := Device{ExpiresAt: until, ID: "mac", GroupID: "a", Owner: true}
	phone := Device{ExpiresAt: until, ID: "phone", GroupID: "a"}
	tablet := Device{ExpiresAt: until, ID: "tablet", GroupID: "a"}
	outsider := Device{ExpiresAt: until, ID: "tablet", GroupID: "b"}
	m := Signal{To: mac.ID, Kind: "offer", Session: "qwerty1234567890", Data: "SDP"}
	check := func(from, to Device, msg Signal, valid bool) {
		t.Helper()
		if err := s.send(from, to, msg); (err == nil) != valid {
			t.Fatalf("%s to %s %s valid=%t: %v", from.ID, to.ID, msg.Kind, valid, err)
		}
	}
	check(outsider, mac, m, false)
	pending := phone
	pending.Pending = true
	check(pending, mac, m, false)
	expired := mac
	expired.ExpiresAt = 0
	check(phone, expired, m, false)
	check(mac, mac, m, false)
	check(phone, tablet, m, false)
	bad := m
	bad.To = tablet.ID
	check(phone, tablet, bad, false)
	bad = m
	bad.From = tablet.ID
	check(phone, mac, bad, false)
	bad = m
	bad.Session = "short"
	check(phone, mac, bad, false)
	bad = m
	bad.Data = strings.Repeat("x", 32769)
	check(phone, mac, bad, false)
	check(phone, mac, m, true)
	check(phone, mac, m, false)
	m.Kind = "candidate"
	check(tablet, mac, m, false)
	check(phone, mac, m, true)
	m.Kind = "answer"
	check(phone, mac, m, false)
	m.To = phone.ID
	check(mac, phone, m, true)
	check(mac, phone, m, false)
	if len(s.poll(tablet)) != 0 || len(s.poll(Device{ExpiresAt: until, ID: mac.ID, GroupID: "b"})) != 0 {
		t.Fatal("misdelivery")
	}
	inbox := s.poll(mac)
	if len(inbox) != 2 || inbox[0].Kind != "offer" || inbox[0].From != phone.ID || inbox[1].Kind != "candidate" || len(s.poll(mac)) != 0 {
		t.Fatal(inbox)
	}
	if inbox := s.poll(phone); len(inbox) != 1 || inbox[0].Kind != "answer" {
		t.Fatal(inbox)
	}
	m.Kind = "close"
	m.Data = ""
	check(mac, phone, m, true)
	check(mac, phone, m, false)
	m.Kind = "offer"
	m.Data = "SDP"
	check(mac, phone, m, false)
	s.remove(mac.GroupID, mac.ID)
	if len(s.poll(phone)) != 0 || len(s.sessions) != 0 {
		t.Fatal("pending after revoke")
	}
}

func TestSignalingLimitsAndExpiry(t *testing.T) {
	var s signals
	until := time.Now().Add(time.Hour).UnixMilli()
	a := Device{ExpiresAt: until, ID: "a", Owner: true, GroupID: "g"}
	b := Device{ExpiresAt: until, ID: "b", GroupID: "g"}
	m := Signal{Kind: "offer", To: "b", Data: "sdp"}
	for i := 0; i <= maxPerPeer; i++ {
		m.Session = fmt.Sprintf("%016d", i)
		if (s.send(a, b, m) == nil) != (i < maxPerPeer) {
			t.Fatal("invalid session count", i)
		}
	}
	m.Session = fmt.Sprintf("%016d", 0)
	m.Kind = "candidate"
	m.Data = strings.Repeat("x", 2049)
	if s.send(a, b, m) == nil {
		t.Fatal("oversize")
	}
	m.Data = "ice"
	var wg sync.WaitGroup
	for i := 0; i < 2*maxCandidates; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); _ = s.send(a, b, m) }()
	}
	wg.Wait()
	if len(s.pending[a.GroupID]) != maxPerPeer+maxCandidates {
		t.Fatal(len(s.pending[a.GroupID]))
	}
	s.sessions[negotiationKey{a.GroupID, m.Session}].expires = time.Now().Add(-time.Second)
	if s.send(a, b, m) == nil || len(s.poll(b)) != maxPerPeer-1 {
		t.Fatal("expired")
	}
}

func TestSignalNamespace(t *testing.T) {
	// Reuse *both* member IDs in different groups as well as the session
	// ID so accidental reliance on global device uniqueness fails here.
	until := time.Now().Add(time.Hour).UnixMilli()
	owner := func(group string) Device { return Device{ID: "mac", GroupID: group, Owner: true, ExpiresAt: until} }
	member := func(group string) Device { return Device{ID: "phone", GroupID: group, ExpiresAt: until} }
	const id = "shared-session-1"
	for _, action := range []string{"poll", "close", "revoke", "expire", "leave"} {
		t.Run(action, func(t *testing.T) {
			var s signals
			send := func(group, kind, data string) {
				t.Helper()
				if err := s.send(member(group), owner(group), Signal{Session: id, Kind: kind, To: "mac", Data: data}); err != nil {
					t.Fatal(err)
				}
			}
			send("a", "offer", "A")
			send("b", "offer", "B")
			switch action {
			case "poll":
				if got := s.poll(owner("a")); len(got) != 1 || got[0].Data != "A" {
					t.Fatal("misdelivered offer")
				}
			case "close":
				send("a", "close", "")
			case "revoke":
				s.remove("a", "phone")
			case "expire":
				s.sessions[negotiationKey{"a", id}].expires = time.Now().Add(-time.Second)
				s.prune(time.Now())
			case "leave":
				s.removeGroup("a")
			}
			if action != "close" && len(s.poll(owner("a"))) != 0 {
				t.Fatal("stale offer")
			}
			send("b", "candidate", "B1")
			if got := s.poll(owner("b")); len(got) != 2 || got[0].Data != "B" || got[1].Data != "B1" {
				t.Fatal("other group's queue changed")
			}
		})
	}
}

func TestSignalGroupBudget(t *testing.T) {
	var s signals
	until := time.Now().Add(time.Hour).UnixMilli()
	offer := func(group string, i int) error {
		owner := Device{ID: "mac", GroupID: group, Owner: true, ExpiresAt: until}
		phone := Device{ID: fmt.Sprint(i / maxPerPeer), GroupID: group, ExpiresAt: until}
		return s.send(owner, phone, Signal{Session: fmt.Sprintf("%016d", i), Kind: "offer", To: phone.ID, Data: "offer"})
	}
	for _, group := range []string{"a", "b"} {
		for i := range maxGroupNegotiations {
			if err := offer(group, i); err != nil {
				t.Fatal(group, i, err)
			}
		}
		if offer(group, maxGroupNegotiations) == nil {
			t.Fatal("missing group limit")
		}
	}
	if offer("c", 0) == nil {
		t.Fatal("missing global limit")
	}
	s.removeGroup("a")
	if offer("c", 0) != nil {
		t.Fatal("capacity not released")
	}
}
