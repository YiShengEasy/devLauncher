package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestStandalonePhone(t *testing.T) {
	l, owner := newRouteLab(t)
	same, other := l.start(l.member(owner)), l.start(l.secondOwner())
	l.groupLab = false
	l.desktopRoutes = true
	same.generation = l.call(same, "hosts/start", request{Purpose: "office"}, 201).(reply)["generation"].(string)
	for _, computer := range []routePeer{same, other} {
		l.portals[&portalSlot{owner: computer.Device, generation: computer.generation, ready: true}] = true
	}
	const pass = "phone-test-only"
	auth, err := configureJoin(l.db, owner.Device, "set", pass)
	if err != nil {
		t.Fatal(err)
	}
	origin := "https://" + hosts.remote
	var cookie *http.Cookie
	call := func(site string, body reply, expect int) (*httptest.ResponseRecorder, reply) {
		t.Helper()
		data, _ := json.Marshal(body)
		req := httptest.NewRequest("POST", "/api/group", bytes.NewReader(data))
		req.Host = hosts.remote
		req.Header.Set("Origin", site)
		req.Header.Set("Content-Type", "application/json")
		if cookie != nil {
			req.AddCookie(cookie)
		}
		res := httptest.NewRecorder()
		l.ServeHTTP(res, req)
		if res.Code != expect || res.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%v: status %v wanted %v", body["operation"], res.Code, expect)
		}
		var out reply
		if res.Body.Len() > 0 {
			if err := json.Unmarshal(res.Body.Bytes(), &out); err != nil {
				t.Fatal(err)
			}
			if out["token"] != nil || out["password"] != nil || bytes.Contains(res.Body.Bytes(), []byte(other.ID)) {
				t.Fatal("private information in response")
			}
		}
		return res, out
	}
	status := reply{"operation": "status"}
	join := reply{"operation": "join", "code": auth["code"], "password": pass, "name": "phone", "temporary": true}
	call("https://not.example", join, 403)
	cookie = &http.Cookie{Name: phoneCookie, Value: owner.token}
	call(origin, reply{"operation": "leave", "id": owner.ID}, 401)
	cookie = nil
	res, own := call(origin, join, 201)
	cookie = res.Result().Cookies()[0]
	if cookie.Name != phoneCookie || !cookie.Secure || !cookie.HttpOnly || cookie.MaxAge != 0 || cookie.SameSite != http.SameSiteStrictMode || own["pending"] != true {
		t.Fatal("missing pending phone isolation")
	}
	id := own["id"].(string)
	call(origin, join, 409)
	_, v := call(origin, status, 200)
	if v["devices"] != nil || v["pending"] != true {
		t.Fatal("disclosed directory")
	}
	req := reply{"operation": "request", "id": same.ID, "purpose": "desktop"}
	call(origin, req, 403)
	if err := approve(l.db, owner.Device, id); err != nil {
		t.Fatal(err)
	}
	_, v = call(origin, status, 200)
	if len(v["devices"].([]any)) != 2 || v["temporary"] != true {
		t.Fatal("incorrect device list")
	}
	call(origin, reply{"operation": "request", "id": other.ID, "purpose": "desktop"}, 403)
	call(origin, reply{"operation": "heartbeat"}, 204)
	_, session := call(origin, req, 201)
	row := session["id"].(string)
	if r := l.routes.sessions[row]; r.limit-r.ExpiresAt != (14 * time.Minute).Milliseconds() {
		t.Fatal("new phone did not negotiate a 15-minute session with a one-minute handoff")
	}
	handoff := reply{"operation": "handoff", "id": row}
	call(origin, handoff, 403)
	l.call(same, "sessions/approve", request{ID: row, Generation: same.generation, Purpose: "desktop"}, 204)
	_, ticket := call(origin, handoff, 201)
	if len(ticket["code"].(string)) != 43 {
		t.Fatal("ticket missing")
	}
	call(origin, reply{"operation": "leave", "id": other.ID}, 403)
	call(origin, reply{"operation": "leave", "id": id}, 204)
	call(origin, status, 401)
	if l.routes.sessions[row] != nil {
		t.Fatal("route persisted after leave")
	}
	cookie = nil
	join["temporary"] = false
	res, own = call(origin, join, 201)
	cookie = res.Result().Cookies()[0]
	if cookie.MaxAge <= 0 {
		t.Fatal("missing persistent cookie")
	}
	call(origin, reply{"operation": "leave", "id": own["id"]}, 204)
	if _, err := authenticate(l.db, owner.token); err != nil {
		t.Fatal("lost unrelated pairing")
	}
}
