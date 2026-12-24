package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"net/http/httptest"
	"testing"
)

// Exercise routing and JSON boundaries rather than service.handle directly.
// Synthetic requests never reach a network interface or production database.
func TestGroupLabDirectoryHTTP(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := initDirectory(db); err != nil {
		t.Fatal(err)
	}
	s := &service{db: db}
	call := func(path, auth string, body reply, want int) []byte {
		t.Helper()
		method := "GET"
		var payload bytes.Buffer
		if body != nil {
			method = "POST"
			if err := json.NewEncoder(&payload).Encode(body); err != nil {
				t.Fatal(err)
			}
		}
		req := httptest.NewRequest(method, "https://"+hosts.connect+path, &payload)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if auth != "" {
			req.Header.Set("Authorization", "Bearer "+auth)
		}
		w := httptest.NewRecorder()
		s.ServeHTTP(w, req)
		if w.Code != want {
			t.Fatalf("%s %s status %d, want %d", method, path, w.Code, want)
		}
		if w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s missing no-store", path)
		}
		if want >= 400 && w.Body.Len() != 0 {
			t.Fatalf("%s returned data on failure", path)
		}
		return w.Body.Bytes()
	}
	type result struct {
		Device      Device
		Token, Code string
	}
	post := func(path, auth string, body reply) result {
		t.Helper()
		var got result
		if err := json.Unmarshal(call("/v2/"+path, auth, body, 201), &got); err != nil {
			t.Fatal(err)
		}
		return got
	}
	bootstrapCode := func() string {
		t.Helper()
		code, err := bootstrapGroup(db)
		if err != nil {
			t.Fatal(err)
		}
		return code
	}
	directory := func(viewer result, ids ...string) {
		t.Helper()
		raw := call("/v2/devices", viewer.Token, nil, 200)
		var rows []Device
		if err := json.Unmarshal(raw, &rows); err != nil {
			t.Fatal(err)
		}
		if len(rows) != len(ids) {
			t.Fatalf("got %d devices, want %d", len(rows), len(ids))
		}
		expect := map[string]bool{}
		for _, id := range ids {
			expect[id] = true
		}
		for _, d := range rows {
			if !expect[d.ID] {
				t.Fatal("unexpected member")
			}
			delete(expect, d.ID)
		}
		if bytes.Contains(raw, []byte(viewer.Token)) || bytes.Contains(raw, []byte("groupId")) {
			t.Fatal("directory leaked internal metadata")
		}
	}
	group := reply{"name": "Mac", "code": bootstrapCode()}
	call("/v2/groups", "", group, 404)
	call("/v2/devices", "", nil, 404)
	s.groupLab = true
	call("/v1/enroll", "", group, 403)
	legacyCode, err := bootstrap(db)
	if err != nil {
		t.Fatal(err)
	}
	call("/v2/enroll", "", reply{"code": legacyCode, "name": "Mac"}, 403)
	a := post("groups", "", group)
	if !a.Device.Owner || a.Device.Pending || a.Token == "" {
		t.Fatal("invalid first owner")
	}
	call("/v2/groups", "", group, 403)
	b := post("groups", "", reply{"code": bootstrapCode(), "name": "Mac"})
	join := func(owner result) result {
		t.Helper()
		code := post("invites", owner.Token, reply{}).Code
		data := reply{"code": code, "name": "Mac"}
		applicant := post("enroll", "", data)
		if !applicant.Device.Pending || applicant.Device.Owner || applicant.Token == "" {
			t.Fatal("expected pending device")
		}
		call("/v2/enroll", "", data, 403)
		call("/v2/devices", applicant.Token, nil, 401)
		return applicant
	}
	x := join(a)
	id := reply{"id": x.Device.ID}
	directory(a, a.Device.ID, x.Device.ID)
	directory(b, b.Device.ID)
	call("/v2/members/approve", b.Token, id, 403)
	call("/v2/members/approve", a.Token, id, 204)
	directory(x, x.Device.ID, a.Device.ID)
	call("/v2/members/revoke", b.Token, id, 403)
	call("/v2/members/revoke", a.Token, id, 204)
	call("/v2/devices", x.Token, nil, 401)
	directory(a, a.Device.ID)
	y := join(a)
	target := reply{"id": y.Device.ID}
	call("/v2/members/approve", a.Token, target, 204)
	call("/v2/groups/transfer", b.Token, target, 403)
	call("/v2/groups/transfer", a.Token, target, 204)
	call("/v2/groups/recovery", a.Token, reply{}, 403)
	info := reply{"name": "Replacement", "code": post("groups/recovery", y.Token, reply{}).Code}
	replacement := post("groups/recover", "", info)
	if !replacement.Device.Owner || replacement.Device.ExpiresAt != a.Device.ExpiresAt {
		t.Fatal("invalid recovered owner")
	}
	call("/v2/groups/recover", "", info, 403)
	call("/v2/devices", a.Token, nil, 401)
	call("/v2/devices", y.Token, nil, 401)
	directory(replacement, replacement.Device.ID)
	directory(b, b.Device.ID)
	call("/v2/members/leave", replacement.Token, reply{}, 204)
	call("/v2/devices", replacement.Token, nil, 401)
	directory(b, b.Device.ID)
}

func TestDirectoryAndPortalHealthHidePresence(t *testing.T) {
	db, owner, _ := directoryFixture(t)
	s := &service{db: db}
	for _, lab := range []bool{false, true} {
		s.groupLab = lab
		for _, host := range []string{hosts.connect, hosts.remote} {
			for _, slots := range []map[*portalSlot]bool{nil, {&portalSlot{owner: owner, ready: true}: true}} {
				s.portals = slots
				w := httptest.NewRecorder()
				s.ServeHTTP(w, httptest.NewRequest("GET", "https://"+host+"/healthz", nil))
				var body reply
				if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &body) != nil || len(body) != 1 || body["status"] != "ok" {
					t.Fatalf("health at %s must report only service status", host)
				}
			}
		}
	}
}
