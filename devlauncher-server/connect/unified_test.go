package main

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func TestUnifiedOrigins(t *testing.T) {
	old := hosts
	defer func() { hosts = old }()
	dir := t.TempDir()
	if err := os.WriteFile(dir+"/index.html", []byte("mobile"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"desk.example.org", "192.0.2.33"} {
		for _, turn := range []bool{false, true} {
			t.Setenv("PUBLIC_IP", "192.0.2.33")
			t.Setenv("REMOTE_HOST", name)
			var err error
			hosts, err = unifiedHosts()
			if err != nil {
				t.Fatal(err)
			}
			db, err := sql.Open("sqlite", ":memory:")
			if err != nil {
				t.Fatal(err)
			}
			if err = initDirectory(db); err != nil {
				t.Fatal(err)
			}
			s := &service{db: db, desktopRoutes: true}
			if turn {
				s.secret = []byte(strings.Repeat("x", 64))
			}
			h := serveUnified(http.NewServeMux(), s, dir)
			get := func(host, url string, status int) string {
				r := httptest.NewRequest("GET", "https://"+host+url, nil)
				r.URL.Scheme, r.URL.Host = "", ""
				w := httptest.NewRecorder()
				h.ServeHTTP(w, r)
				if w.Code != status {
					t.Fatalf("%s %d %s", url, w.Code, w.Body.String())
				}
				return w.Body.String()
			}
			get("other.example.org", "/", 403)
			get(name, "/healthz", 200)
			if get(name, "/", 200) != "mobile" {
				t.Fatal("static")
			}
			get(name, "/api/sync/status", 401)
			get(name, "/api/group", 403)
			if !strings.Contains(get(name, "/runtime-config.js", 200), "https://"+name) {
				t.Fatal("runtime")
			}
			var cfg map[string]any
			if json.Unmarshal([]byte(get(name, "/.well-known/devlauncher.json", 200)), &cfg) != nil || len(cfg) != 6 || cfg["turnEnabled"] != turn || cfg["connect"] != cfg["remote"] || cfg["remote"] != "https://"+name {
				t.Fatal(cfg)
			}
			db.Close()
		}
	}
}
