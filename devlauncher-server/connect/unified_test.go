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

func TestEdgeModes(t *testing.T) {
	previous := hosts
	defer func() { hosts = previous }()
	for _, port := range []string{"0", "0443", "65536", "443/path", "-1"} {
		t.Setenv("DL_PUBLIC_PORT", port)
		if _, e := publicAuthority("desk.test"); e == nil {
			t.Fatal(port)
		}
	}
	for _, proxy := range []string{"0", "1"} {
		t.Setenv("DL_PROXY", proxy)
		t.Setenv("DL_PUBLIC_PORT", "17443")
		t.Setenv("REMOTE_HOST", "desk.test")
		t.Setenv("PUBLIC_IP", "192.0.2.77")
		var err error
		hosts, err = unifiedHosts()
		if err != nil || hosts.turn != "desk.test" || hosts.remote != "desk.test:17443" {
			t.Fatal(hosts, err)
		}
		db, e := sql.Open("sqlite", ":memory:")
		if e != nil {
			t.Fatal(e)
		}
		db.SetMaxOpenConns(1)
		h := serveUnified(http.NewServeMux(), &service{db: db}, t.TempDir())
		request := func(host, path, peer, proto string, status int) string {
			t.Helper()
			r := httptest.NewRequest("GET", path, nil)
			r.Host = host
			r.RemoteAddr = peer
			r.Header.Set("X-Forwarded-Proto", proto)
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != status {
				t.Fatalf("%s %s: %d", host, path, w.Code)
			}
			return w.Body.String()
		}
		path := "/.well-known/devlauncher.json"
		peer := "172.18.0.1:43210"
		if proxy == "1" {
			request(hosts.remote, path, peer, "http", 403)
			request(hosts.remote, path, "192.0.2.10:321", "https", 403)
		}
		request("desk.test", path, peer, "https", 403)
		if !strings.Contains(request(hosts.remote, path, peer, "https", 200), "https://desk.test:17443") {
			t.Fatal("port lost")
		}
		if !strings.HasPrefix(request(hosts.remote, "/admin/server.png", peer, "https", 200), "\x89PNG") {
			t.Fatal("QR")
		}
		db.Close()
	}
}
