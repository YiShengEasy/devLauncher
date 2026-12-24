package main

import (
	"crypto/subtle"
	"encoding/json"
	"io"
	"net/http"
	"sort"
	"strings"
	"time"
)

// All mutations use service.mu. Temporary routes are deliberately lost on
// restart. A browser session never doubles as a directory credential.
type hostKey struct{ group, id string }
type portalRoutes struct {
	workspace map[hostKey]bool
	hosts     map[hostKey]string
	sessions  map[string]*routeSession
}

func (s *service) routingEnabled() bool { return s.groupLab || s.desktopRoutes }

// The staged desktop switch must never expose lab group administration,
// generic data channels or TURN credentials on an existing directory.
func (s *service) v2Endpoint(path string) bool {
	if s.groupLab {
		return strings.HasPrefix(path, "/v2/")
	}
	switch path {
	case "/v2/devices", "/v2/heartbeat", "/v2/hosts/start", "/v2/sessions",
		"/v2/sessions/list", "/v2/sessions/inbox", "/v2/sessions/approve",
		"/v2/sessions/handoff", "/v2/sessions/close":
		return s.desktopRoutes
	}
	return false
}

type routeRow struct {
	ID        string `json:"id"`
	Source    string `json:"source"`
	Target    string `json:"target"`
	Purpose   string `json:"purpose"`
	ExpiresAt int64  `json:"expiresAt"`
	Approved  bool   `json:"approved"`
	Redeemed  bool   `json:"redeemed"`
}

// Only participants see their sessions. Never copy a ticket, registration
// generation, pairing key or browser secret into the local directory view.
func (s *service) desktopList(me Device, now int64) reply {
	targets := []string{}
	seen := map[string]bool{}
	for slot := range s.portals {
		d := slot.owner
		if !slot.ready || d.GroupID != me.GroupID || d.ID == me.ID || d.ExpiresAt <= now || seen[d.ID] ||
			slot.generation == "" || s.routes.hosts[hostKey{d.GroupID, d.ID}] != slot.generation {
			continue
		}
		seen[d.ID] = true
		targets = append(targets, d.ID)
	}
	sort.Strings(targets)
	in, out := []routeRow{}, []routeRow{}
	for _, r := range s.routes.sessions {
		if !r.participates(me) || !s.routeCurrent(r, now) {
			continue
		}
		row := routeRow{r.ID, r.Source, r.Target, r.Purpose, r.ExpiresAt, r.Approved, r.browser != nil}
		if r.Source == me.ID {
			out = append(out, row)
		} else {
			in = append(in, row)
		}
	}
	for _, rows := range [][]routeRow{in, out} {
		sort.Slice(rows, func(i, j int) bool {
			if rows[i].ExpiresAt == rows[j].ExpiresAt {
				return rows[i].ID < rows[j].ID
			}
			return rows[i].ExpiresAt < rows[j].ExpiresAt
		})
	}
	office := []string{}
	for _, id := range targets {
		if s.routes.workspace[hostKey{me.GroupID, id}] {
			office = append(office, id)
		}
	}
	return reply{"officeTargets": office, "targets": targets, "incoming": in, "outgoing": out}
}

type routeSession struct {
	ID                string `json:"id"`
	Source            string `json:"source"`
	Target            string `json:"target"`
	Purpose           string `json:"purpose"`
	ExpiresAt         int64  `json:"expiresAt"`
	Approved          bool   `json:"approved"`
	group, generation string
	limit             int64
	ticket, browser   []byte
	timer             *time.Timer
}

func (r *routeSession) host() hostKey { return hostKey{r.group, r.Target} }
func (r *routeSession) participates(d Device) bool {
	return r.group == d.GroupID && (r.Source == d.ID || r.Target == d.ID)
}

// Pairing only forwards a local pairing request. All business routes also
// require the target's independent pairing cookie and its local access checks.
// The scoped RTC stream binds individual data-channel requests to the same
// purpose. The generic v1 direct API remains inaccessible.
func (r *routeSession) allows(path string) bool {
	if path == "/api/rtc" {
		return r.Purpose == "chat" || r.Purpose == "files" || r.Purpose == "desktop"
	}
	switch r.Purpose {
	case "pair":
		return path == "/api/pair"
	case "desktop":
		return path == "/api/ping" || path == "/api/desktop" || path == "/desktop/ws"
	case "files":
		return path == "/api/ping" || path == "/api/state" || path == "/api/files" || path == "/api/upload" || path == "/api/file" || path == "/api/drop/received"
	case "chat":
		switch path {
		case "/api/ping", "/api/state", "/api/quota", "/api/thread", "/api/events", "/api/image", "/api/send", "/api/respond", "/api/interrupt":
			return true
		}
	}
	return false
}

func (s *service) closeRoute(r *routeSession) {
	delete(s.routes.sessions, r.ID)
	if r.timer != nil {
		r.timer.Stop()
	}
	for slot := range s.portals {
		if slot.session == r.ID {
			delete(s.portals, slot)
			slot.close()
		}
	}
}

func (s *service) disconnect(group, id string) {
	if id == "" {
		s.queue.removeGroup(group)
	} else {
		s.queue.remove(group, id)
	}
	for k := range s.routes.hosts {
		if k.group == group && (id == "" || k.id == id) {
			delete(s.routes.hosts, k)
			delete(s.routes.workspace, k)
		}
	}
	for _, r := range s.routes.sessions {
		if r.group == group && (id == "" || r.Source == id || r.Target == id) {
			s.closeRoute(r)
		}
	}
	for slot := range s.portals {
		if slot.owner.GroupID == group && (id == "" || slot.owner.ID == id) {
			delete(s.portals, slot)
			slot.close()
		}
	}
}

func (s *service) routeCurrent(r *routeSession, now int64) bool {
	if r == nil || now >= r.ExpiresAt || s.routes.hosts[r.host()] != r.generation {
		return false
	}
	var count int
	return s.db.QueryRow(`SELECT count(*) FROM devices d WHERE d.group_id=? AND d.id IN (?,?)
 AND d.pending=0 AND d.expires_at>? AND `+liveGroup, r.group, r.Source, r.Target, now, now).Scan(&count) == nil && count == 2
}

// Directory expiry does not issue an explicit leave. Reclaim its generation
// slots so expired groups cannot exhaust the registration limit.
func (s *service) pruneHosts(now int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for k := range s.routes.hosts {
		var live bool
		err := s.db.QueryRow(`SELECT EXISTS(SELECT 1 FROM devices d WHERE d.group_id=? AND d.id=?
 AND d.pending=0 AND d.expires_at>? AND `+liveGroup+`)`, k.group, k.id, now, now).Scan(&live)
		if err == nil && !live {
			s.disconnect(k.group, k.id)
		}
	}
}

func (s *service) routeAction(me Device, path string, q request, now time.Time) (int, any) {
	if !s.groupLab && !isDirectoryHost(s.db, me) {
		return 403, nil
	}
	return s.routeActionChecked(me, path, q, now)
}

// service.mu is held. The caller has authenticated a host or restricted the
// operation to an approved browser member's outgoing session.
func (s *service) routeActionChecked(me Device, path string, q request, now time.Time) (int, any) {
	state := &s.routes
	if state.hosts == nil {
		state.hosts = make(map[hostKey]string)
		state.sessions = make(map[string]*routeSession)
	}
	for _, r := range state.sessions {
		if r.ExpiresAt <= now.UnixMilli() {
			s.closeRoute(r)
		}
	}
	switch path {
	case "/v2/sessions/list":
		return 200, s.desktopList(me, now.UnixMilli())
	case "/v2/turn":
		return s.routeTurn(me, q, now)
	case "/v2/hosts/start":
		if !isDirectoryHost(s.db, me) {
			return 403, nil
		}
		k := hostKey{me.GroupID, me.ID}
		if _, ok := state.hosts[k]; !ok && len(state.hosts) >= 256 {
			return 429, nil
		}
		// Invalidate only this destination's previous generation. A host may
		// itself be a controller of an unrelated, still connected device.
		for _, r := range state.sessions {
			if r.host() == k {
				s.closeRoute(r)
			}
		}
		for slot := range s.portals {
			if slot.generation != "" && slot.owner.ID == me.ID && slot.owner.GroupID == me.GroupID {
				delete(s.portals, slot)
				slot.close()
			}
		}
		if state.workspace == nil {
			state.workspace = make(map[hostKey]bool)
		}
		state.workspace[k] = q.Purpose == "office"
		state.hosts[k] = directoryRandom(16)
		return 201, reply{"generation": state.hosts[k]}
	case "/v2/sessions":
		if !s.groupLab && q.Purpose != "desktop" && q.Purpose != "pair" && !state.workspace[hostKey{me.GroupID, q.ID}] {
			return 403, nil
		}
		if q.ID == me.ID {
			return 403, nil
		}
		switch q.Purpose {
		case "pair", "chat", "desktop", "files":
		default:
			return 400, nil
		}
		key := hostKey{me.GroupID, q.ID}
		gen := state.hosts[key]
		if gen == "" {
			return 403, nil
		}
		var targetExpiry int64
		for slot := range s.portals {
			if slot.owner.ID == key.id && slot.owner.GroupID == key.group && slot.generation == gen && slot.ready {
				targetExpiry = slot.owner.ExpiresAt
				break
			}
		}
		if targetExpiry <= now.UnixMilli() {
			return 403, nil
		}
		var count, personal int
		for _, other := range state.sessions {
			if other.group != me.GroupID {
				continue
			}
			count++
			if other.Source == me.ID {
				personal++
			}
		}
		if personal >= 12 || count >= 64 || len(state.sessions) >= 256 {
			return 429, nil
		}
		// Both ends must understand the longer deadline. The phone flag is
		// internal to the authenticated browser endpoint, never a wire field.
		duration := 5 * time.Minute
		if state.workspace[key] && (q.standalonePhone || state.workspace[hostKey{me.GroupID, me.ID}]) {
			duration = 15 * time.Minute
		}
		deadline := now.Add(duration).UnixMilli()
		sourceExpiry := me.ExpiresAt
		if sourceExpiry < deadline {
			// The short inactivity deadline slides with an authenticated heartbeat.
			// Each request and the stream reaper still check the live membership.
			var end int64
			if s.db.QueryRow("SELECT expires_at FROM devices WHERE group_id=? AND owner=1 AND EXISTS(SELECT 1 FROM temporary_members WHERE id=?)", me.GroupID, me.ID).Scan(&end) == nil {
				sourceExpiry = end
			}
		}
		limit := min(sourceExpiry, targetExpiry, deadline)
		r := &routeSession{ID: directoryRandom(16), Source: me.ID, Target: q.ID, Purpose: q.Purpose,
			group: me.GroupID, generation: gen, limit: limit, ExpiresAt: min(limit, now.Add(time.Minute).UnixMilli())}
		if !s.routeCurrent(r, now.UnixMilli()) {
			return 403, nil
		}
		state.sessions[r.ID] = r
		return 201, *r
	case "/v2/sessions/inbox":
		list := []routeSession{}
		for _, r := range state.sessions {
			if r.Target == me.ID && r.group == me.GroupID && !r.Approved {
				list = append(list, *r)
			}
		}
		return 200, list
	case "/v2/sessions/close":
		if r := state.sessions[q.ID]; r != nil && r.participates(me) {
			s.closeRoute(r)
		}
		return 204, nil
	case "/v2/sessions/approve", "/v2/sessions/handoff":
		r := state.sessions[q.ID]
		if r == nil || !r.participates(me) || !s.routeCurrent(r, now.UnixMilli()) {
			return 403, nil
		}
		if path == "/v2/sessions/approve" {
			if me.ID != r.Target || q.Generation != r.generation || q.Purpose != r.Purpose || r.Approved {
				return 403, nil
			}
			r.Approved = true
			return 204, nil
		}
		if me.ID != r.Source || !r.Approved || r.browser != nil {
			return 403, nil
		}
		code := directoryRandom(32)
		r.ticket = directoryHash(code)
		return 201, reply{"code": code, "id": r.ID, "expiresAt": r.ExpiresAt}
	default:
		return 404, nil
	}
}

const routeCookie = "__Host-dl-route-"

func (s *service) exchangeRoute(w http.ResponseWriter, r *http.Request) {
	var q struct{ ID, Code string }
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024))
	d.DisallowUnknownFields()
	if r.Method != "POST" || len(r.Header.Values("Origin")) != 1 || r.Header.Get("Origin") != "https://"+hosts.remote ||
		r.Header.Get("Content-Type") != "application/json" || r.URL.RawQuery != "" || r.URL.RawPath != "" || r.URL.IsAbs() ||
		d.Decode(&q) != nil || d.Decode(new(any)) != io.EOF || len(q.Code) != 43 {
		w.WriteHeader(403)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	session := s.routes.sessions[q.ID]
	if !s.routeCurrent(session, time.Now().UnixMilli()) || !session.Approved || session.browser != nil ||
		subtle.ConstantTimeCompare(session.ticket, directoryHash(q.Code)) != 1 {
		w.WriteHeader(403)
		return
	}
	session.ticket = nil
	secret := directoryRandom(32)
	session.browser = directoryHash(secret)
	session.ExpiresAt = session.limit
	end := time.UnixMilli(session.limit)
	session.timer = time.AfterFunc(time.Until(end), func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		if s.routes.sessions[session.ID] == session {
			s.closeRoute(session)
		}
	})
	http.SetCookie(w, &http.Cookie{Name: routeCookie + session.ID, Value: secret, Path: "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteStrictMode, Expires: end})
	json.NewEncoder(w).Encode(reply{"base": "/s/" + session.ID, "target": session.Target, "purpose": session.Purpose, "expiresAt": session.ExpiresAt})
}

// Called with service.mu held. A missing, expired or unauthorized session is
// indistinguishable from a session in another group.
func (s *service) browserRoute(req *http.Request, id, path string) *routeSession {
	r := s.routes.sessions[id]
	if r == nil || !r.allows(path) || r.browser == nil {
		return nil
	}
	cs := req.CookiesNamed(routeCookie + id)
	if len(cs) != 1 || subtle.ConstantTimeCompare(r.browser, directoryHash(cs[0].Value)) != 1 || !s.routeCurrent(r, time.Now().UnixMilli()) {
		return nil
	}
	return r
}

func splitRoute(path string) (string, string) {
	if !strings.HasPrefix(path, "/s/") {
		return "", path
	}
	id, rest, ok := strings.Cut(path[3:], "/")
	if !ok || len(id) != 22 {
		return "", ""
	}
	return id, "/" + rest
}
