package main

import (
	"database/sql"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestAPI(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := initDirectory(db); err != nil {
		t.Fatal(err)
	}
	s := &service{db: db}
	call := func(route, token, body string, want int) reply {
		r := httptest.NewRequest("POST", "https://"+hosts.connect+"/v1/"+route, strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Authorization", "Bearer "+token)
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%s expected %d got %d", route, want, w.Code)
		}
		var data reply
		if w.Code == 201 || w.Code == 200 && route != "devices" {
			if err := json.Unmarshal(w.Body.Bytes(), &data); err != nil {
				t.Fatal(err)
			}
		}
		return data
	}
	code, err := bootstrap(db)
	if err != nil {
		t.Fatal(err)
	}
	join := func(c string) (string, string) {
		v := call("enroll", "", `{"code":"`+c+`","name":"test"}`, 201)
		return v["token"].(string), v["device"].(map[string]any)["id"].(string)
	}
	owner, oid := join(code)
	invite := call("invite", owner, "{}", 201)
	token, id := join(invite["code"].(string))
	call("devices", token, "{}", 401)
	target := `{"id":"` + id + `"}`
	call("approve", owner, target, 204)
	call("heartbeat", token, "{}", 204)
	call("invite", token, "{}", 403)
	for range 10 {
		call("enroll", "", "{", 403)
	}
	call("enroll", "", "{}", 429)
	call("devices", token, "{}", 200)
	session := `{"signal":{"session":"abcdefghijklmnop"`
	turn := session + "}}"
	call("send", token, session+`,"kind":"offer","data":"sdp","to":"`+oid+`"}}`, 204)
	call("turn", token, turn, 503)
	s.secret = []byte(strings.Repeat("x", 32))
	call("turn", token, turn, 403)
	call("send", owner, session+`,"kind":"answer","data":"sdp","to":"`+id+`"}}`, 204)
	if call("turn", token, turn, 200)["expiresAt"].(float64) > float64(time.Now().Add(5*time.Minute).UnixMilli()) {
		t.Fatal("excess lifetime")
	}
	call("revoke", owner, target, 204)
	call("poll", token, "{}", 401)
	call("turn", owner, turn, 403)
	if v := call("poll", owner, "{}", 200)["signals"]; v != nil && len(v.([]any)) != 0 {
		t.Fatal("queue not cleared")
	}
}

func TestHostedEnrollmentAndExit(t *testing.T) {
	db, owner, token := directoryFixture(t)
	code, err := invite(db, owner)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := enrollHosted(db, code, "phone", "wrong-host"); err == nil {
		t.Fatal("wrong host")
	}
	_, member, err := enrollHosted(db, code, "phone", owner.ID)
	if err != nil {
		t.Fatal(err)
	}
	s := &service{db: db}
	for _, key := range []string{member, token} {
		if status, _ := s.handle("/v1/leave", "Bearer "+key, request{}, true); status != 204 {
			t.Fatal(status)
		}
	}
	if _, err := bootstrap(db); err != nil {
		t.Fatal(err)
	}
}

func TestLinkPairedPhone(t *testing.T) {
	db, owner, token := directoryFixture(t)
	s := &service{db: db}
	code, err := invite(db, owner)
	if err != nil {
		t.Fatal(err)
	}
	call := func(bearer string, q request, want int) any {
		got, data := s.handle("/v1/link", "Bearer "+bearer, q, true)
		if got != want {
			t.Fatalf("link status %d, want %d", got, want)
		}
		return data
	}
	q := request{Name: " Phone "}
	call("", q, 401)
	call(token, request{Name: " "}, 403)
	call(token, request{Name: "Phone", ID: "other"}, 403)
	result := call(token, q, 201).(reply)
	phone := result["device"].(Device)
	credential := result["token"].(string)
	if phone.Name != "Phone" || phone.Pending || phone.Owner || phone.GroupID != owner.GroupID || phone.ExpiresAt != owner.ExpiresAt {
		t.Fatal("wrong phone scope")
	}
	call(credential, q, 403)
	if err := db.QueryRow("SELECT 1 FROM relay_bindings JOIN directory_audit ON target=phone AND actor=host WHERE action='link' AND phone=? AND host=?", phone.ID, owner.ID).Scan(new(int)); err != nil {
		t.Fatal(err)
	}
	if _, _, err := enroll(db, code, "another"); err != nil {
		t.Fatal("invite consumed", err)
	}
	if err := revoke(db, owner, phone.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := authenticate(db, credential); err == nil {
		t.Fatal("revoked phone authenticated")
	}
	if _, err := db.Exec("UPDATE devices SET expires_at=0 WHERE id=?", owner.ID); err != nil {
		t.Fatal(err)
	}
	call(token, q, 401)
	if _, _, err := linkPhone(db, owner, "stale"); err == nil {
		t.Fatal("expired owner")
	}
}
