package main

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
	"time"
)

func TestLongJoinHTTP(t *testing.T) {
	db, owner, key := directoryFixture(t)
	other, otherKey := testGroup(t, db)
	old, oldKey := testApplicant(t, db, owner)
	if err := approve(db, owner, old.ID); err != nil {
		t.Fatal(err)
	}
	pending, _ := testApplicant(t, db, owner)
	s := &service{db: db}
	type result struct {
		Device                    Device
		Token, Code, RenewalToken string
		Enabled                   bool
		ExpiresAt                 int64
	}
	call := func(action, token string, body reply, want int) result {
		t.Helper()
		var payload bytes.Buffer
		if err := json.NewEncoder(&payload).Encode(body); err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest("POST", "https://"+hosts.connect+"/v1/"+action, &payload)
		req.Header.Set("Content-Type", "application/json")
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		w := httptest.NewRecorder()
		s.ServeHTTP(w, req)
		if w.Code != want {
			t.Fatalf("%s got %d want %d", action, w.Code, want)
		}
		if w.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("cacheable enrollment")
		}
		var out result
		if want == 200 || want == 201 {
			if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
				t.Fatal(err)
			}
		} else if w.Body.Len() > 0 {
			t.Fatal("unexpected response body")
		}
		return out
	}
	pass := reply{"password": "test-only-2026"}
	call("join-code/set", "", pass, 401)
	call("join-code/set", oldKey, pass, 403)
	call("join-code/set", key, reply{"password": "short"}, 403)
	status := call("join-code/status", key, reply{}, 200)
	if status.Enabled {
		t.Fatal("enabled by default")
	}
	data := call("join-code/set", key, pass, 201)
	if !data.Enabled || !regexp.MustCompile("^[A-Z2-7]{4}(-[A-Z2-7]{4}){2}$").MatchString(data.Code) || len(data.RenewalToken) != 43 || data.ExpiresAt < owner.ExpiresAt {
		t.Fatal("invalid credentials")
	}
	if err := initDirectory(db); err != nil {
		t.Fatal(err)
	}
	status = call("join-code/status", key, reply{}, 200)
	if !status.Enabled || status.Code != "" || status.RenewalToken != "" {
		t.Fatal("unexpected status")
	}
	call("renew", otherKey, reply{"renewalToken": data.RenewalToken}, 403)
	call("renew", key, reply{"renewalToken": data.RenewalToken}, 200)
	q := reply{"name": "Mac", "code": strings.ToLower(strings.ReplaceAll(data.Code, "-", "")), "password": "wrong-pass"}
	call("join-code/enroll", "", q, 403)
	q["password"] = pass["password"]
	q["id"] = other.ID
	call("join-code/enroll", "", q, 403)
	q["id"] = owner.ID
	phone := call("join-code/enroll", "", q, 201)
	if !phone.Device.Pending || phone.Device.Owner {
		t.Fatal("must remain pending")
	}
	if _, err := authenticate(db, phone.Token); err == nil {
		t.Fatal("pending access")
	}
	if approve(db, other, phone.Device.ID) == nil {
		t.Fatal("cross-group approval")
	}
	if err := approve(db, owner, phone.Device.ID); err != nil {
		t.Fatal(err)
	}
	if isDirectoryHost(db, Device{ID: phone.Device.ID, GroupID: owner.GroupID}) {
		t.Fatal("phone is a host")
	}
	delete(q, "id")
	stale := call("join-code/enroll", "", q, 201)
	changed := reply{"password": "new-pass-1234"}
	call("join-code/password", key, changed, 204)
	if approve(db, owner, stale.Device.ID) == nil {
		t.Fatal("old pending request kept")
	}
	call("join-code/enroll", "", q, 403)
	q["password"] = changed["password"]
	call("join-code/enroll", "", q, 201)
	next := call("join-code/set", key, changed, 201)
	call("renew", key, reply{"renewalToken": data.RenewalToken}, 403)
	call("join-code/enroll", "", q, 403)
	q["code"] = next.Code
	call("join-code/enroll", "", q, 201)
	call("join-code/disable", key, reply{}, 204)
	call("join-code/enroll", "", q, 403)
	if err := approve(db, owner, pending.ID); err != nil {
		t.Fatal("lost unrelated invite", err)
	}
	for _, token := range []string{key, phone.Token, oldKey} {
		d, err := authenticate(db, token)
		if err != nil || d.GroupID != owner.GroupID {
			t.Fatal("member lost or reassigned", err)
		}
	}
}

func TestRenewableGroupPruning(t *testing.T) {
	db, owner, key := directoryFixture(t)
	other, otherKey := testGroup(t, db)
	app, appToken := testApplicant(t, db, owner)
	if err := approve(db, owner, app.ID); err != nil {
		t.Fatal(err)
	}
	result, err := configureJoin(db, owner, "set", "test-pass")
	if err != nil {
		t.Fatal(err)
	}
	renewal := result["renewalToken"].(string)
	if _, err = db.Exec("UPDATE devices SET expires_at=1"); err != nil {
		t.Fatal(err)
	}
	if err = initDirectory(db); err != nil {
		t.Fatal(err)
	}
	if _, err = authenticate(db, key); err == nil {
		t.Fatal("expired owner access")
	}
	if _, err = renewGroup(db, otherKey, renewal); err == nil {
		t.Fatal("unrelated renewal")
	}
	if _, err = renewGroup(db, key, directoryRandom(32)); err == nil {
		t.Fatal("incorrect renewal")
	}
	if _, err = renewGroup(db, key, renewal); err != nil {
		t.Fatal(err)
	}
	if d, err := authenticate(db, key); err != nil || d.ID != owner.ID {
		t.Fatal("lost owner identity", err)
	}
	if _, err = authenticate(db, appToken); err == nil {
		t.Fatal("expired applicant restored")
	}
	var n int
	if err = db.QueryRow("SELECT count(*) FROM directory_groups WHERE group_id=?", other.GroupID).Scan(&n); err != nil || n != 0 {
		t.Fatal("expired standard group retained", err)
	}
	if _, err = leave(db, key); err != nil {
		t.Fatal(err)
	}
	if _, err = renewGroup(db, key, renewal); err == nil {
		t.Fatal("closed group renewed")
	}
	if err = db.QueryRow("SELECT (SELECT count(*) FROM group_join_codes)+(SELECT count(*) FROM group_renewals)").Scan(&n); err != nil || n != 0 {
		t.Fatal("orphan credentials", err)
	}
}

func TestLongJoinThrottle(t *testing.T) {
	db, _, key := directoryFixture(t)
	s := &service{db: db}
	for i := 0; i < 10; i++ {
		if status, _ := s.handle("/v1/join-code/enroll", "", request{}, true); status != 403 {
			t.Fatalf("attempt %d: %d", i, status)
		}
	}
	if status, _ := s.handle("/v1/join-code/enroll", "", request{}, true); status != 429 {
		t.Fatal("no join limit")
	}
	if status, _ := s.handle("/v1/invite", "Bearer "+key, request{}, true); status != 201 {
		t.Fatal("existing workflow blocked")
	}
}

func TestLongJoinTransfer(t *testing.T) {
	db, owner, key := directoryFixture(t)
	target, secondKey := testApplicant(t, db, owner)
	if err := approve(db, owner, target.ID); err != nil {
		t.Fatal(err)
	}
	creds, err := configureJoin(db, owner, "set", "test-pass")
	if err != nil {
		t.Fatal(err)
	}
	if err := transferGroup(db, owner, target.ID); err != nil {
		t.Fatal(err)
	}
	for _, bearer := range []string{key, secondKey} {
		if _, err := renewGroup(db, bearer, creds["renewalToken"].(string)); err == nil {
			t.Fatal("old renewal survived transfer")
		}
	}
	if _, _, err := joinByCode(db, request{Code: creds["code"].(string), Password: "test-pass", Name: "new"}); err == nil {
		t.Fatal("old code survived transfer")
	}
}

func TestTemporaryMembership(t *testing.T) {
	db, owner, key := directoryFixture(t)
	const password = "an-example-passphrase"
	data, err := configureJoin(db, owner, "set", password)
	if err != nil {
		t.Fatal(err)
	}
	d, token, err := joinByCode(db, request{Code: data["code"].(string), Password: password, Name: "loaner", Temporary: true})
	if err != nil {
		t.Fatal(err)
	}
	if err = approve(db, owner, d.ID); err != nil {
		t.Fatal(err)
	}
	if _, err = renewGroup(db, key, data["renewalToken"].(string)); err != nil {
		t.Fatal(err)
	}
	current, err := authenticate(db, token)
	if err != nil || current.ExpiresAt > time.Now().Add(120*time.Second).UnixMilli() {
		t.Fatalf("temporary member extended: %v", err)
	}
	if err = transferGroup(db, owner, d.ID); err == nil {
		t.Fatal("temporary owner")
	}
	if _, err = db.Exec("UPDATE devices SET expires_at=expires_at-60000 WHERE id=?", d.ID); err != nil {
		t.Fatal(err)
	}
	if err = heartbeat(db, current); err != nil {
		t.Fatal(err)
	}
	live, err := authenticate(db, token)
	if err != nil || live.ExpiresAt < current.ExpiresAt {
		t.Fatal("missing live heartbeat")
	}
	if _, err = db.Exec("UPDATE devices SET expires_at=1 WHERE id=?", d.ID); err != nil {
		t.Fatal(err)
	}
	if err = heartbeat(db, live); err == nil {
		t.Fatal("stale heartbeat")
	}
	if _, err = authenticate(db, token); err == nil {
		t.Fatal("expired member authenticated")
	}
	if _, err = authenticate(db, key); err != nil {
		t.Fatal("lost owner")
	}
}

// Reopen the pre-upgrade schema twice. Owner, computer and phone must keep the
// same bearer, scope and expiry, including the original host-phone binding.
func TestUpgradePreservesExistingThreeDevices(t *testing.T) {
	db, host, ownerKey := directoryFixture(t)
	pc, pcKey := testApplicant(t, db, host)
	if err := approve(db, host, pc.ID); err != nil {
		t.Fatal(err)
	}
	phone, phoneKey, err := linkPhone(db, host, "old-phone")
	if err != nil {
		t.Fatal(err)
	}
	if err = favorite(db, host, pc.ID, true); err != nil {
		t.Fatal(err)
	}
	// Emulate the prior release without long-code tables or triggers.
	if _, err = db.Exec(`DROP TRIGGER clear_join_approved;
      DROP TRIGGER clear_join_requests; DROP TRIGGER clear_join_credentials;
      DROP TRIGGER clear_temporary_member; DROP TABLE temporary_members;
      DROP TABLE group_join_requests; DROP TABLE group_join_codes; DROP TABLE group_renewals;`); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 2; i++ {
		if err = initDirectory(db); err != nil {
			t.Fatal(err)
		}
		for key, expected := range map[string]Device{ownerKey: host, pcKey: pc, phoneKey: phone} {
			actual, err := authenticate(db, key)
			if err != nil || actual.ID != expected.ID || actual.Owner != expected.Owner || actual.GroupID != host.GroupID || actual.ExpiresAt != host.ExpiresAt {
				t.Fatal("existing member changed", err)
			}
		}
		var n int
		if err = db.QueryRow("SELECT count(*) FROM relay_bindings WHERE phone=? AND host=?", phone.ID, host.ID).Scan(&n); err != nil || n != 1 {
			t.Fatal("lost phone binding")
		}
		if err = db.QueryRow("SELECT count(*) FROM favorites WHERE viewer=? AND target=?", host.ID, pc.ID).Scan(&n); err != nil || n != 1 {
			t.Fatal("lost favorite")
		}
		if isDirectoryHost(db, phone) {
			t.Fatal("phone promoted")
		}
	}
}
