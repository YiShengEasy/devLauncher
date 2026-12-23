package main

import (
	"crypto/hmac"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"log"
	"os"
	"time"
)

func (s *service) turnReady() bool {
	if len(s.secret) < 32 {
		return false
	}
	file := s.pauseFile
	if file == "" {
		file = "/run/devlauncher-connect/turn-paused"
	}
	_, err := os.Lstat(file)
	return os.IsNotExist(err)
}

// All issuance endpoints share a small, bounded sliding window under service.mu.
const (
	maxRelayIssues       = 48
	maxGroupRelayIssues  = maxRelayIssues / 2
	maxDeviceRelayIssues = 12
)

type relayIssue struct {
	at                 time.Time
	group, host, phone string
}
type relayBudget struct {
	recent []relayIssue
	warned time.Time
}

func (b *relayBudget) allow(now time.Time, group, host, phone string) bool {
	for len(b.recent) > 0 && now.Sub(b.recent[0].at) >= time.Minute {
		b.recent = b.recent[1:]
	}
	var groupCount, hostCount, phoneCount int
	for _, v := range b.recent {
		if v.group != group {
			continue
		}
		groupCount++
		if v.host == host || v.phone == host {
			hostCount++
		}
		if phone != "" && (v.host == phone || v.phone == phone) {
			phoneCount++
		}
	}
	if len(b.recent) >= maxRelayIssues || groupCount >= maxGroupRelayIssues ||
		hostCount >= maxDeviceRelayIssues || phoneCount >= maxDeviceRelayIssues {
		if now.Sub(b.warned) >= time.Minute {
			log.Print("TURN issuance throttled")
			b.warned = now
		}
		return false
	}
	b.recent = append(b.recent, relayIssue{now, group, host, phone})
	return true
}

func relayExpiry(now time.Time, grantMS int64) int64 {
	return min(now.Unix()/60*60+300, grantMS/1000)
}

func (s *service) credential(device Device, end int64) reply {
	// Keep one quota principal per device per window across data and desktop,
	// without including the directory identifier in coturn logs.
	alias := hmac.New(sha256.New, s.secret)
	alias.Write([]byte("relay:" + device.GroupID + ":" + device.ID))
	user := fmt.Sprintf("%d:%x", end, alias.Sum(nil)[:16])
	mac := hmac.New(sha1.New, s.secret) // coturn REST API
	mac.Write([]byte(user))
	return reply{"username": user, "credential": base64.StdEncoding.EncodeToString(mac.Sum(nil)), "expiresAt": end * 1000, "urls": []string{"turn:turn.example.invalid:3478?transport=udp", "turn:turn.example.invalid:3478?transport=tcp", "turns:turn.example.invalid:5349?transport=tcp"}}
}

// Both endpoints must still belong to this group, even if a pending signal
// survived a directory change. Recheck centrally before charging the budget.
func (s *service) turn(me Device, id string, now time.Time) (int, any) {
	if !s.turnReady() {
		return 503, nil
	}
	s.queue.mu.Lock()
	defer s.queue.mu.Unlock()
	n := s.queue.sessions[negotiationKey{me.GroupID, id}]
	if n == nil || !n.answered || n.closed || !n.includes(me.ID) || !now.Before(n.expires) {
		return 403, nil
	}
	var deadline int64
	err := s.db.QueryRow(`SELECT min(a.expires_at,b.expires_at) FROM devices a
 JOIN devices b ON a.group_id=b.group_id WHERE a.id=? AND b.id=? AND a.group_id=?
 AND a.pending=0 AND b.pending=0 AND (a.owner=1 OR b.owner=1)`,
		n.initiator, n.responder, me.GroupID).Scan(&deadline)
	if err != nil {
		return 403, nil
	}
	end := relayExpiry(now, min(deadline, me.ExpiresAt, n.expires.UnixMilli()))
	if end <= now.Unix() {
		return 403, nil
	}
	if !s.relayLimit.allow(now, me.GroupID, me.ID, "") {
		return 429, nil
	}
	return 200, s.credential(me, end)
}

// The lab route and the legacy queue have distinct namespaces. Only issue
// credentials for the authenticated endpoint after target approval and
// browser handoff. The peer requests its own credentials.
func (s *service) routeTurn(me Device, q request, now time.Time) (int, any) {
	r := s.routes.sessions[q.ID]
	if r == nil || !r.participates(me) || !r.Approved || r.browser == nil ||
		r.Purpose != q.Purpose || !s.routeCurrent(r, now.UnixMilli()) {
		return 403, nil
	}
	switch r.Purpose {
	case "desktop", "chat", "files":
	default:
		return 403, nil
	}
	end := relayExpiry(now, min(me.ExpiresAt, r.ExpiresAt))
	if end <= now.Unix() {
		return 403, nil
	}
	if !s.turnReady() {
		return 503, nil
	}
	if !s.relayLimit.allow(now, me.GroupID, me.ID, "") {
		return 429, nil
	}
	return 200, s.credential(me, end)
}

// For same-origin WebRTC, the Mac broker holds both grants and is responsible
// for separately checking the local desktop grant before requesting desktop ICE.
func (s *service) relay(host Device, q request, now time.Time) (int, any) {
	if !s.turnReady() {
		return 503, nil
	}
	if host.GroupID == "" || !host.Online || q.ID == host.ID || (q.Purpose != "data" && q.Purpose != "desktop") {
		return 403, nil
	}
	phone, err := authenticate(s.db, q.PeerToken)
	if err != nil || !phone.Online || phone.ID != q.ID || phone.GroupID != host.GroupID {
		return 403, nil
	}
	var one int
	if err := s.db.QueryRow(`SELECT 1 FROM relay_bindings b
 JOIN devices h ON h.id=b.host JOIN devices p ON p.id=b.phone
 WHERE h.id=? AND p.id=? AND h.group_id=? AND p.group_id=h.group_id
 AND h.pending=0 AND p.pending=0 AND h.expires_at>? AND p.expires_at>?`,
		host.ID, phone.ID, host.GroupID, now.UnixMilli(), now.UnixMilli()).Scan(&one); err != nil {
		return 403, nil
	}
	end := relayExpiry(now, min(host.ExpiresAt, phone.ExpiresAt))
	if end <= now.Unix() {
		return 403, nil
	}
	if !s.relayLimit.allow(now, host.GroupID, host.ID, phone.ID) {
		return 429, nil
	}
	return 200, reply{"host": s.credential(host, end), "phone": s.credential(phone, end)}
}
