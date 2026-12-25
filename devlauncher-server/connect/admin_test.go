package main

import (
	"database/sql"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestAdminWizard(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err = initDirectory(db); err != nil {
		t.Fatal(err)
	}
	if err = initSync(db); err != nil {
		t.Fatal(err)
	}
	path := t.TempDir() + "/setup.json"
	mux := http.NewServeMux()
	if err = mountAdmin(mux, nil, path, "code"); err != nil {
		t.Fatal(err)
	}
	var cookie *http.Cookie
	call := func(route, body string, want int) {
		t.Helper()
		r := httptest.NewRequest("POST", "https://demo.invalid/"+route+"/api", strings.NewReader(body))
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Origin", "https://demo.invalid")
		if cookie != nil {
			r.AddCookie(cookie)
		}
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		if w.Code != want {
			t.Fatalf("%d %s", w.Code, w.Body.String())
		}
		if c := w.Result().Cookies(); len(c) > 0 && c[0].Value != "" {
			cookie = c[0]
			if !cookie.Secure || !cookie.HttpOnly {
				t.Fatal("cookie flags")
			}
		}
	}
	setup := `{"action":"setup","ip":"192.0.2.20","domain":"","email":"me@example.org","code":"code","password":"example-passphrase"}`
	call("setup", strings.Replace(setup, "code\":\"code", "code\":\"bad", 1), 403)
	call("setup", setup, 200)
	call("setup", setup, 403)
	mux = http.NewServeMux()
	if err = mountAdmin(mux, db, path, "newcode"); err != nil {
		t.Fatal(err)
	}
	call("setup", setup, 403)
	call("admin", `{"action":"overview"}`, 401)
	call("admin", `{"action":"login","password":"wrong"}`, 401)
	call("admin", `{"action":"login","password":"example-passphrase"}`, 200)
	call("admin", `{"action":"invite"}`, 200)
	call("admin", `{"action":"key"}`, 200)
	call("admin", `{"action":"overview"}`, 200)
	call("admin", `{"action":"logout"}`, 200)
	call("admin", `{"action":"overview"}`, 401)
}
