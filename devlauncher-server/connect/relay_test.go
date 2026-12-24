package main

import (
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestRelay(t *testing.T) {
	db, owner, token := directoryFixture(t)
	s := service{db: db, pauseFile: filepath.Join(t.TempDir(), "paused")}
	auth := "Bearer " + token
	inviteCode, err := invite(db, owner)
	if err != nil {
		t.Fatal(err)
	}
	phone, pToken, err := enrollHosted(db, inviteCode, "phone", owner.ID)
	if err != nil {
		t.Fatal(err)
	}
	q := request{ID: phone.ID, PeerToken: pToken, Purpose: "data"}
	check := func(path string, q request, want int) reply {
		t.Helper()
		got, data := s.handle("/v1/"+path, auth, q, true)
		if got != want {
			t.Fatalf("%s: want %d got %d", path, want, got)
		}
		if got != 200 {
			return nil
		}
		return data.(reply)
	}
	check("heartbeat", request{}, 204)
	check("relay", q, 503)
	s.secret = []byte(strings.Repeat("x", 32))
	if check("heartbeat", request{}, 200)["turnAvailable"] != true {
		t.Fatal("not ready")
	}
	check("relay", q, 403)
	if err := approve(db, owner, phone.ID); err != nil {
		t.Fatal(err)
	}
	check("relay", q, 403)
	if err := heartbeat(db, phone); err != nil {
		t.Fatal(err)
	}
	check("relay", request{ID: owner.ID, PeerToken: token, Purpose: "data"}, 403)
	check("relay", request{ID: phone.ID, PeerToken: token, Purpose: "data"}, 403)
	check("relay", request{ID: phone.ID, PeerToken: pToken, Purpose: "unknown"}, 403)
	deadline := time.Now().Add(80 * time.Second).UnixMilli()
	if _, err := db.Exec("UPDATE devices SET expires_at=? WHERE id=?", deadline, phone.ID); err != nil {
		t.Fatal(err)
	}
	issued := check("relay", q, 200)
	h, p := issued["host"].(reply), issued["phone"].(reply)
	if h["username"] == p["username"] || h["credential"] == p["credential"] {
		t.Fatal("credentials shared")
	}
	for _, v := range []reply{h, p} {
		if v["expiresAt"] != deadline/1000*1000 || len(v["urls"].([]string)) != 3 {
			t.Fatal("invalid credentials")
		}
	}
	raw, _ := json.Marshal(issued)
	for _, sensitive := range []string{token, pToken, phone.ID, owner.ID, string(s.secret)} {
		if strings.Contains(string(raw), sensitive) {
			t.Fatal("private field leaked")
		}
	}
	q.Purpose = "desktop"
	if check("relay", q, 200)["host"].(reply)["username"] != h["username"] {
		t.Fatal("username churn")
	}
	if err := os.WriteFile(s.pauseFile, nil, 0600); err != nil {
		t.Fatal(err)
	}
	check("heartbeat", request{}, 204)
	check("relay", q, 503)
	check("turn", request{}, 503)
	if err := os.Remove(s.pauseFile); err != nil {
		t.Fatal(err)
	}
	for range 10 {
		check("relay", q, 200)
	}
	body, _ := json.Marshal(q)
	r := httptest.NewRequest("POST", "https://"+hosts.connect+"/v1/relay", strings.NewReader(string(body)))
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Authorization", auth)
	w := httptest.NewRecorder()
	s.ServeHTTP(w, r)
	if w.Code != 429 || w.Header().Get("Retry-After") != "60" || w.Body.Len() != 0 {
		t.Fatal("throttle failed")
	}
	if err := revoke(db, owner, phone.ID); err != nil {
		t.Fatal(err)
	}
	check("relay", q, 403)
	var count int
	if err := db.QueryRow("SELECT count(*) FROM relay_bindings").Scan(&count); err != nil || count != 0 {
		t.Fatal("stale binding")
	}
}

func TestRelayBudget(t *testing.T) {
	now := time.Now()
	b := relayBudget{}
	for _, group := range []string{"a", "b"} {
		for i := range maxGroupRelayIssues {
			if !b.allow(now, group, fmt.Sprint(i), "") {
				t.Fatal("early throttle")
			}
		}
		if b.allow(now, group, "new", "other") {
			t.Fatal("missing group limit")
		}
	}
	if b.allow(now, "c", "new", "other") {
		t.Fatal("missing aggregate limit")
	}
	now = now.Add(time.Minute)
	for _, group := range []string{"a", "b"} {
		for i := range maxDeviceRelayIssues {
			if !b.allow(now, group, fmt.Sprint(i), "p") {
				t.Fatal("expired limit or device count shared across groups")
			}
		}
		if b.allow(now, group, "p", "") || b.allow(now, group, "new", "p") {
			t.Fatal("missing per-peer limit")
		}
	}
}

func TestRelayAndTurnGroupIsolation(t *testing.T) {
	db, a, tokenA := directoryFixture(t)
	code, err := bootstrapGroup(db)
	if err != nil {
		t.Fatal(err)
	}
	b, tokenB, err := enrollGroup(db, code, a.Name)
	if err != nil {
		t.Fatal(err)
	}
	s := service{db: db, pauseFile: filepath.Join(t.TempDir(), "paused"), secret: []byte(strings.Repeat("x", 32))}
	call := func(token, path string, q request, want int) any {
		t.Helper()
		status, v := s.handle("/v1/"+path, "Bearer "+token, q, true)
		if status != want {
			t.Fatalf("%s expected %d got %d", path, want, status)
		}
		return v
	}
	const session = "shared-session-1"
	link := func(owner Device) request {
		t.Helper()
		d, peer, err := linkPhone(db, owner, "phone")
		if err != nil {
			t.Fatal(err)
		}
		call(peer, "heartbeat", request{}, 200)
		call(peer, "send", request{Signal: Signal{Kind: "offer", To: owner.ID, Data: owner.ID, Session: session}}, 204)
		return request{ID: d.ID, PeerToken: peer, Purpose: "desktop"}
	}
	turn := request{Signal: Signal{Session: session}}
	answer := func(token string, p request) {
		t.Helper()
		call(token, "send", request{Signal: Signal{Kind: "answer", To: p.ID, Data: "sdp", Session: session}}, 204)
	}
	p := link(a)
	answer(tokenA, p)
	call(tokenA, "turn", turn, 200)
	q := link(b)
	// The answered offer in A does not entitle B to use the same session ID.
	call(tokenB, "turn", turn, 403)
	call(tokenA, "relay", q, 403)
	call(tokenB, "relay", p, 403)
	call(tokenB, "send", request{Signal: Signal{Kind: "answer", To: p.ID, Data: "sdp", Session: session}}, 403)
	if len(s.relayLimit.recent) != 1 {
		t.Fatal("denied requests charged budget")
	}
	answer(tokenB, q)
	call(tokenB, "turn", turn, 200)
	call(tokenB, "relay", q, 200)
	call(tokenA, "leave", request{}, 204)
	call(p.PeerToken, "turn", turn, 401)
	call(tokenB, "turn", turn, 200)
	call(tokenB, "relay", q, 200)
	signals := call(tokenB, "poll", request{}, 200).(reply)["signals"].([]Signal)
	if len(signals) != 1 || signals[0].Data != b.ID {
		t.Fatal("owner leave broke another group's negotiation")
	}
	// Even a direct directory revocation, before the queue is notified, must
	// prevent new credentials for the former peer.
	if err := revoke(db, b, q.ID); err != nil {
		t.Fatal(err)
	}
	call(tokenB, "turn", turn, 403)
	call(tokenB, "relay", q, 403)
}

func TestRelayPrincipalScope(t *testing.T) {
	s := service{secret: []byte(strings.Repeat("x", 32))}
	name := func(group string) any {
		return s.credential(Device{ID: "same", GroupID: group}, 100)["username"]
	}
	if name("a") == name("b") || name("a") != name("a") {
		t.Fatal("TURN principal must be stable within one group only")
	}
}

func TestRelayRouteAuthorization(t *testing.T) {
	db, host, token := directoryFixture(t)
	phone, bearer, err := linkPhone(db, host, "phone")
	if err != nil {
		t.Fatal(err)
	}
	_, other, err := linkPhone(db, host, "phone")
	if err != nil {
		t.Fatal(err)
	}
	code, err := bootstrapGroup(db)
	if err != nil {
		t.Fatal(err)
	}
	_, outsider, err := enrollGroup(db, code, host.Name)
	if err != nil {
		t.Fatal(err)
	}
	r := &routeSession{
		ID: directoryRandom(16), group: host.GroupID, Target: host.ID, Source: phone.ID,
		Purpose: "desktop", generation: directoryRandom(16), ExpiresAt: time.Now().Add(time.Minute).UnixMilli(),
	}
	s := service{db: db, pauseFile: filepath.Join(t.TempDir(), "paused"), groupLab: true}
	s.routes.hosts = map[hostKey]string{r.host(): r.generation}
	s.routes.sessions = map[string]*routeSession{r.ID: r}
	check := func(auth, purpose string, want int) reply {
		t.Helper()
		status, v := s.handle("/v2/turn", "Bearer "+auth, request{ID: r.ID, Purpose: purpose}, true)
		if status != want {
			t.Fatalf("route TURN expected %d got %d", want, status)
		}
		if want == 200 {
			return v.(reply)
		}
		if v != nil {
			t.Fatal("unexpected response payload")
		}
		return nil
	}
	check(token, "desktop", 403)
	r.Approved = true
	check(token, "desktop", 403)
	r.browser = directoryHash("browser")
	check(token, "desktop", 503)
	s.secret = []byte(strings.Repeat("x", 32))
	check(token, "files", 403)
	check(other, "desktop", 403)
	check(outsider, "desktop", 403)
	r.Purpose = "pair"
	check(token, "pair", 403)
	r.Purpose = "desktop"
	s.routes.hosts[r.host()] = "new"
	check(token, "desktop", 403)
	s.routes.hosts[r.host()] = r.generation
	h, p := check(token, "desktop", 200), check(bearer, "desktop", 200)
	if h["username"] == p["username"] || h["expiresAt"].(int64) > r.ExpiresAt || len(s.relayLimit.recent) != 2 {
		t.Fatal("route TURN scope or budget")
	}
	s.closeRoute(r)
	check(token, "desktop", 403)
	check(bearer, "desktop", 403)
}
