package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"
)

func TestDirectoryModeBeforeMigration(t *testing.T) {
	for _, lab := range []bool{false, true} {
		path := filepath.Join(t.TempDir(), "directory.db")
		db, err := sql.Open("sqlite", path)
		if err != nil {
			t.Fatal(err)
		}
		if err := checkDirectoryMode(db, lab); err != nil {
			t.Fatal(err)
		}
		if err := initDirectory(db); err != nil {
			t.Fatal(err)
		}
		if err := db.Close(); err != nil {
			t.Fatal(err)
		}
		other, err := sql.Open("sqlite", "file:"+path+"?mode=rw")
		if err != nil {
			t.Fatal(err)
		}
		if err := checkDirectoryMode(other, !lab); err != errDirectoryDenied {
			t.Fatalf("wrong mode for lab=%v: %v", lab, err)
		}
		if err := checkDirectoryMode(other, lab); err != nil {
			t.Fatal(err)
		}
		if err := other.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestPruneHostGeneration(t *testing.T) {
	l, a := newRouteLab(t)
	b := l.start(l.member(a))
	c := l.start(l.secondOwner())
	r := l.open(a, b)
	if _, err := l.db.Exec("UPDATE devices SET expires_at=1 WHERE id=?", b.ID); err != nil {
		t.Fatal(err)
	}
	l.pruneHosts(time.Now().UnixMilli())
	if len(l.routes.hosts) != 1 || l.routes.hosts[hostKey{c.GroupID, c.ID}] != c.generation || l.routes.sessions[r.ID] != nil {
		t.Fatal("expiry did not isolate affected host")
	}
}

func TestScopedResponse(t *testing.T) {
	for _, tc := range []struct {
		status int
		kind   string
		accept bool
	}{
		{200, "text/html", false}, {302, "application/json", false},
		{200, "image/svg+xml", false}, {200, "application/json; charset=utf-8", true},
		{200, "text/event-stream", true}, {200, "application/octet-stream", true},
	} {
		res := &http.Response{StatusCode: tc.status, Header: make(http.Header), Body: http.NoBody}
		res.Header.Set("Content-Type", tc.kind)
		for _, name := range []string{"Set-Cookie", "Clear-Site-Data", "Refresh", "Location", "Access-Control-Allow-Origin", "X-Accel-Redirect"} {
			res.Header.Set(name, "unsafe")
		}
		if (scopedResponse(res, false) == nil) != tc.accept {
			t.Fatalf("wrong scoped response decision for %v", tc)
		}
		if !tc.accept {
			continue
		}
		res.Trailer = http.Header{"Set-Cookie": {"unsafe"}}
		_, err := io.ReadAll(res.Body)
		if err != nil || len(res.Trailer) != 0 || res.Header.Get("Content-Security-Policy") == "" {
			t.Fatal("unrestricted scoped response")
		}
		for name := range res.Header {
			if res.Header.Get(name) == "unsafe" {
				t.Fatalf("leaked %s", name)
			}
		}
	}
}

type routePeer struct {
	Device
	token, generation string
}

func TestStagedDesktopList(t *testing.T) {
	l, a := newRouteLab(t)
	b, c, outsider := l.member(a), l.member(a), l.secondOwner()
	l.groupLab = false
	l.call(a, "sessions/list", request{}, 404)
	l.desktopRoutes = true
	for _, path := range []string{"groups", "members/approve", "groups/transfer", "turn", "enroll"} {
		l.call(a, path, request{}, 404)
	}
	b, c, outsider = l.start(b), l.start(c), l.start(outsider)
	for _, d := range []routePeer{b, c, outsider} {
		l.portals[&portalSlot{owner: d.Device, generation: d.generation, ready: true}] = true
	}
	l.call(a, "sessions", request{ID: b.ID, Purpose: "chat"}, 403)
	l.call(a, "sessions", request{ID: outsider.ID, Purpose: "desktop"}, 403)
	pending := l.open(a, b)
	list := func(p routePeer) reply { return l.call(p, "sessions/list", request{}, 200).(reply) }
	if ids := list(a)["targets"].([]string); len(ids) != 2 || ids[0] == outsider.ID || ids[1] == outsider.ID {
		t.Fatal("directory includes unavailable or unrelated host")
	}
	for _, p := range []routePeer{c, outsider} {
		v := list(p)
		if len(v["incoming"].([]routeRow))+len(v["outgoing"].([]routeRow)) != 0 {
			t.Fatal("unrelated request disclosed")
		}
	}
	row := list(b)["incoming"].([]routeRow)[0]
	if row.ID != pending.ID || row.Approved || row.Redeemed || row.Source != a.ID {
		t.Fatal("invalid incoming projection")
	}
	l.call(b, "sessions/approve", request{ID: row.ID, Generation: b.generation, Purpose: "desktop"}, 204)
	code := l.handoff(a, row.ID)
	data, _ := json.Marshal(list(a))
	if bytes.Contains(data, []byte(code)) || bytes.Contains(data, []byte(b.generation)) {
		t.Fatal("secret in public snapshot")
	}
	if l.exchange(row.ID, code, "https://"+hosts.remote).Code != 200 || !list(a)["outgoing"].([]routeRow)[0].Redeemed {
		t.Fatal("missing redemption")
	}
	l.call(b, "sessions/close", request{ID: row.ID}, 204)
	if len(list(a)["outgoing"].([]routeRow)) != 0 {
		t.Fatal("closed route still visible")
	}
}

type routeLab struct {
	*service
	t *testing.T
}

func newRouteLab(t *testing.T) (*routeLab, routePeer) {
	t.Helper()
	db, owner, token := directoryFixture(t)
	l := &routeLab{&service{db: db, groupLab: true, portals: make(map[*portalSlot]bool)}, t}
	t.Cleanup(func() {
		l.mu.Lock()
		defer l.mu.Unlock()
		for _, r := range l.routes.sessions {
			l.closeRoute(r)
		}
	})
	return l, routePeer{Device: owner, token: token}
}

func (l *routeLab) call(p routePeer, path string, q request, want int) any {
	l.t.Helper()
	got, data := l.handle("/v2/"+path, "Bearer "+p.token, q, true)
	if got != want || got >= 400 && data != nil {
		l.t.Fatalf("%s returned %d, want %d and empty errors", path, got, want)
	}
	return data
}

func (l *routeLab) secondOwner() routePeer {
	l.t.Helper()
	code, err := bootstrapGroup(l.db)
	if err != nil {
		l.t.Fatal(err)
	}
	d, token, err := enrollGroup(l.db, code, "Mac")
	if err != nil {
		l.t.Fatal(err)
	}
	return routePeer{Device: d, token: token}
}

func (l *routeLab) member(owner routePeer) routePeer {
	l.t.Helper()
	code, err := invite(l.db, owner.Device)
	if err != nil {
		l.t.Fatal(err)
	}
	d, token, err := enrollMember(l.db, code, "Mac", "")
	if err != nil {
		l.t.Fatal(err)
	}
	l.call(owner, "members/approve", request{ID: d.ID}, 204)
	d, err = authenticate(l.db, token)
	if err != nil {
		l.t.Fatal(err)
	}
	return routePeer{Device: d, token: token}
}

func (l *routeLab) start(host routePeer) routePeer {
	l.t.Helper()
	host.generation = l.call(host, "hosts/start", request{}, 201).(reply)["generation"].(string)
	return host
}

// Use a ready slot only for directory lookup. These tests never dial sockets.
func (l *routeLab) open(src, dst routePeer) routeSession {
	l.t.Helper()
	slot := &portalSlot{owner: dst.Device, generation: dst.generation, ready: true}
	l.portals[slot] = true
	defer delete(l.portals, slot)
	return l.call(src, "sessions", request{ID: dst.ID, Purpose: "desktop"}, 201).(routeSession)
}

func (l *routeLab) handoff(src routePeer, id string) string {
	l.t.Helper()
	return l.call(src, "sessions/handoff", request{ID: id}, 201).(reply)["code"].(string)
}

func (l *routeLab) exchange(id, code, origin string) *httptest.ResponseRecorder {
	body, _ := json.Marshal(reply{"id": id, "code": code})
	req := httptest.NewRequest("POST", "/v2/handoff", bytes.NewReader(body))
	req.Host = hosts.remote
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", origin)
	w := httptest.NewRecorder()
	l.ServeHTTP(w, req)
	return w
}

func (l *routeLab) checkBrowser(id, path string, wantTarget string, cookies ...*http.Cookie) {
	l.t.Helper()
	req := httptest.NewRequest("GET", "/s/"+id+path, nil)
	for _, c := range cookies {
		req.AddCookie(c)
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	r := l.browserRoute(req, id, path)
	if wantTarget == "" {
		if r != nil {
			l.t.Fatal("unexpected route")
		}
	} else if r == nil || r.ID != id || r.Target != wantTarget {
		l.t.Fatal("wrong or unavailable route")
	}
}

func TestRouteIsolationAndHandoff(t *testing.T) {
	l, a := newRouteLab(t)
	b, c := l.member(a), l.start(l.member(a))
	d := l.start(l.secondOwner())
	_, phone, err := linkPhone(l.db, a.Device, "Mac")
	if err != nil {
		t.Fatal(err)
	}
	l.call(routePeer{token: phone}, "hosts/start", request{}, 403)
	// The foreign destination really is online. Its caller sees exactly
	// the same response as an unknown or offline device, and no prompt.
	slot := &portalSlot{owner: d.Device, generation: d.generation, ready: true}
	l.portals[slot] = true
	for _, id := range []string{d.ID, directoryRandom(16), c.ID} {
		l.call(b, "sessions", request{ID: id, Purpose: "desktop"}, 403)
	}
	delete(l.portals, slot)
	r := l.open(b, c)
	for _, p := range []routePeer{a, b, d} {
		if list := l.call(p, "sessions/inbox", request{}, 200).([]routeSession); len(list) != 0 {
			t.Fatal("unrelated prompt")
		}
	}
	if list := l.call(c, "sessions/inbox", request{}, 200).([]routeSession); len(list) != 1 || list[0].ID != r.ID || list[0].Source != b.ID {
		t.Fatal("incorrect prompt")
	}
	q := request{ID: r.ID, Generation: c.generation, Purpose: r.Purpose}
	l.call(b, "sessions/handoff", q, 403)
	for _, p := range []routePeer{a, b, d} {
		l.call(p, "sessions/approve", q, 403)
	}
	l.call(c, "sessions/approve", request{ID: r.ID, Generation: d.generation, Purpose: r.Purpose}, 403)
	l.call(c, "sessions/approve", request{ID: r.ID, Generation: c.generation, Purpose: "files"}, 403)
	l.call(c, "sessions/approve", q, 204)
	l.call(c, "sessions/approve", q, 403)
	l.call(c, "sessions/handoff", q, 403)
	l.call(d, "sessions/close", q, 204)
	old, code := l.handoff(b, r.ID), l.handoff(b, r.ID)
	origin := "https://" + hosts.remote
	if l.exchange(r.ID, old, origin).Code != 403 || l.exchange(r.ID, code, "https://example.org").Code != 403 {
		t.Fatal("accepted rotated code or invalid origin")
	}
	done := make(chan *httptest.ResponseRecorder, 2)
	for range 2 {
		go func() { done <- l.exchange(r.ID, code, origin) }()
	}
	win, loss := <-done, <-done
	if loss.Code == 200 {
		win, loss = loss, win
	}
	if win.Code != 200 || loss.Code != 403 || loss.Header().Get("Set-Cookie") != "" || loss.Body.Len() != 0 {
		t.Fatal("handoff was not single-use")
	}
	l.call(b, "sessions/handoff", q, 403)
	cookies := win.Result().Cookies()
	if len(cookies) != 1 || !cookies[0].Secure || !cookies[0].HttpOnly || cookies[0].SameSite != http.SameSiteStrictMode || cookies[0].Path != "/" || cookies[0].Name != routeCookie+r.ID {
		t.Fatal("incorrect handoff cookie")
	}
	l.checkBrowser(r.ID, "/desktop/ws", c.ID, cookies[0])
	l.checkBrowser(r.ID, "/desktop/ws", "")
	l.checkBrowser(r.ID, "/desktop/ws", "", cookies[0], cookies[0])
	for _, path := range []string{"/api/send", "/api/files", "/api/direct", "/api/pair"} {
		l.checkBrowser(r.ID, path, "", cookies[0])
	}
	l.call(b, "sessions/close", q, 204)
	l.checkBrowser(r.ID, "/desktop/ws", "", cookies[0])
}

func TestRouteRestartAndRevocation(t *testing.T) {
	l, a := newRouteLab(t)
	b, c := l.start(l.member(a)), l.start(l.member(a))
	d := l.start(l.secondOwner())
	e := l.member(d)
	connect := func(from, to routePeer) (string, *http.Cookie) {
		t.Helper()
		r := l.open(from, to)
		l.call(to, "sessions/approve", request{ID: r.ID, Generation: to.generation, Purpose: r.Purpose}, 204)
		w := l.exchange(r.ID, l.handoff(from, r.ID), "https://"+hosts.remote)
		if w.Code != 200 {
			t.Fatal("handoff failed", w.Code)
		}
		return r.ID, w.Result().Cookies()[0]
	}
	bc, bcCookie := connect(b, c)
	cb, cbCookie := connect(c, b)
	ed, edCookie := connect(e, d)
	const path = "/desktop/ws"
	l.checkBrowser(bc, path, "", edCookie)
	l.checkBrowser(ed, path, d.ID, edCookie, bcCookie)
	stale := c.generation
	c = l.start(c)
	l.checkBrowser(bc, path, "", bcCookie)
	l.checkBrowser(cb, path, b.ID, cbCookie)
	l.checkBrowser(ed, path, d.ID, edCookie)
	fresh := l.open(b, c)
	l.call(c, "sessions/approve", request{ID: fresh.ID, Generation: stale, Purpose: fresh.Purpose}, 403)
	l.call(a, "members/revoke", request{ID: b.ID}, 204)
	l.checkBrowser(cb, path, "", cbCookie)
	if list := l.call(c, "sessions/inbox", request{}, 200).([]routeSession); len(list) != 0 {
		t.Fatal("revoked member prompt survived")
	}
	l.checkBrowser(ed, path, d.ID, edCookie)
	l.call(a, "members/leave", request{}, 204)
	l.checkBrowser(ed, path, d.ID, edCookie)
}

func TestWorkspaceOnlyOnUpgradedHosts(t *testing.T) {
	l, a := newRouteLab(t)
	b := l.member(a)
	l.groupLab = false
	l.desktopRoutes = true
	b.generation = l.call(b, "hosts/start", request{Purpose: "office"}, 201).(reply)["generation"].(string)
	l.portals[&portalSlot{owner: b.Device, generation: b.generation, ready: true}] = true
	list := l.call(a, "sessions/list", request{}, 200).(reply)
	if ids := list["officeTargets"].([]string); len(ids) != 1 || ids[0] != b.ID {
		t.Fatal("workspace unavailable")
	}
	for _, purpose := range []string{"files", "chat"} {
		r := l.call(a, "sessions", request{ID: b.ID, Purpose: purpose}, 201).(routeSession)
		if !r.allows("/api/state") || r.allows("/api/desktop") || r.allows("/api/connect") || r.allows("/api/send") != (purpose == "chat") || r.allows("/api/file") != (purpose == "files") {
			t.Fatal("scope leak")
		}
	}
	if len(l.call(b, "sessions/list", request{}, 200).(reply)["incoming"].([]routeRow)) != 2 {
		t.Fatal("lost requests")
	}
}

func TestRouteLifetimeNegotiation(t *testing.T) {
	for _, sourceNew := range []bool{false, true} {
		for _, targetNew := range []bool{false, true} {
			l, a := newRouteLab(t)
			b := l.member(a)
			l.groupLab = false
			l.desktopRoutes = true
			register := func(p routePeer, modern bool) routePeer {
				q := request{}
				if modern {
					q.Purpose = "office"
				}
				p.generation = l.call(p, "hosts/start", q, 201).(reply)["generation"].(string)
				return p
			}
			a, b = register(a, sourceNew), register(b, targetNew)
			start := time.Now()
			r := l.open(a, b)
			if r.ExpiresAt < start.Add(time.Minute).UnixMilli() || r.ExpiresAt > time.Now().Add(time.Minute).UnixMilli() {
				t.Fatal("handoff deadline changed")
			}
			remaining := 4 * time.Minute
			if sourceNew && targetNew {
				remaining = 14 * time.Minute
			}
			if r.limit-r.ExpiresAt != remaining.Milliseconds() {
				t.Fatalf("unexpected route duration src=%v dst=%v", sourceNew, targetNew)
			}
			l.call(b, "sessions/approve", request{ID: r.ID, Generation: b.generation, Purpose: "desktop"}, 204)
			w := l.exchange(r.ID, l.handoff(a, r.ID), "https://"+hosts.remote)
			if w.Code != 200 || l.routes.sessions[r.ID].ExpiresAt != r.limit {
				t.Fatal("exchange did not apply negotiated deadline")
			}
			cookie := w.Result().Cookies()[0]
			l.checkBrowser(r.ID, "/desktop/ws", b.ID, cookie)
			if _, err := l.db.Exec("UPDATE devices SET expires_at=0 WHERE id=?", a.ID); err != nil {
				t.Fatal(err)
			}
			l.checkBrowser(r.ID, "/desktop/ws", "", cookie)
		}
	}
}
