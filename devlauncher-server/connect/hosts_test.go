package main

import (
	"maps"
	"net/http/httptest"
	"slices"
	"testing"
)

var exampleEnv = map[string]string{
	"CONNECT_HOST": "connect.example.org",
	"REMOTE_HOST":  "remote.example.org",
	"TURN_HOST":    "turn.example.org",
	"PUBLIC_IP":    "192.0.2.1",
}

func init() {
	var err error
	hosts, err = readHosts(func(key string) string { return exampleEnv[key] })
	if err != nil {
		panic(err)
	}
}

func TestConfiguredHosts(t *testing.T) {
	cfg, err := readHosts(func(key string) string {
		return map[string]string{
			"CONNECT_HOST":     "Connect.example.net",
			"REMOTE_HOST":      "office.example.net",
			"TURN_HOST":        "relay.example.net",
			"PUBLIC_IP":        "203.0.113.7",
			"TRUSTED_PROXY_IP": "172.20.0.2",
		}[key]
	})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.connect != "connect.example.net" || cfg.remote != "office.example.net" ||
		!cfg.trustsProxy("172.20.0.2") || cfg.trustsProxy("172.20.0.3") ||
		!slices.Equal(cfg.turnURLs(), []string{
			"turn:203.0.113.7:3478?transport=udp",
			"turn:203.0.113.7:3478?transport=tcp",
			"turns:relay.example.net:5349?transport=tcp",
		}) {
		t.Fatal(cfg)
	}
}

func TestInvalidHosts(t *testing.T) {
	for _, bad := range [][2]string{
		{"CONNECT_HOST", ""},
		{"REMOTE_HOST", "connect.example.org"},
		{"REMOTE_HOST", "https://example.org"},
		{"TURN_HOST", "example.org:5349"},
		{"TURN_HOST", "example.org/path"},
		{"PUBLIC_IP", "127.0.0.1"},
		{"PUBLIC_IP", "10.0.0.1"},
		{"PUBLIC_IP", "2001:db8::1"},
		{"TRUSTED_PROXY_IP", "172.20.0.0/24"},
		{"TRUSTED_PROXY_IP", "203.0.113.8"},
	} {
		env := maps.Clone(exampleEnv)
		env[bad[0]] = bad[1]
		if _, err := readHosts(func(key string) string { return env[key] }); err == nil {
			t.Fatalf("accepted invalid setting %v", bad)
		}
	}
}

func TestIPHosts(t *testing.T) {
	const ip = "192.0.2.1"
	const api = ip + ":8443"
	env := map[string]string{
		"PUBLIC_IP": ip, "CONNECT_HOST": api, "REMOTE_HOST": ip, "TURN_HOST": ip,
	}
	cfg, err := readHosts(func(k string) string { return env[k] })
	if err != nil {
		t.Fatal(err)
	}
	fallback, err := readHosts(func(k string) string { return map[string]string{"PUBLIC_IP": ip}[k] })
	if err != nil || cfg != fallback || cfg.connect != api || cfg.remote != ip || !slices.Equal(cfg.turnURLs(), []string{
		"turn:192.0.2.1:3478?transport=udp",
		"turn:192.0.2.1:3478?transport=tcp",
		"turns:192.0.2.1:5349?transport=tcp",
	}) {
		t.Fatalf("IP endpoints mismatch %+v %+v %v", cfg, fallback, err)
	}
	for _, bad := range [][2]string{
		{"CONNECT_HOST", ip}, {"CONNECT_HOST", ip + ":443"}, {"CONNECT_HOST", ip + ":8080"},
		{"CONNECT_HOST", "connect.example.org"}, {"REMOTE_HOST", "192.0.2.2"},
		{"TURN_HOST", "192.0.2.3"}, {"PUBLIC_IP", "203.0.113.1"},
	} {
		values := maps.Clone(env)
		values[bad[0]] = bad[1]
		if _, err := readHosts(func(k string) string { return values[k] }); err == nil {
			t.Fatalf("accepted inconsistent configuration %v", bad)
		}
	}

	old := hosts
	hosts = cfg
	t.Cleanup(func() { hosts = old })
	db, _, _ := directoryFixture(t)
	s := &service{db: db}
	for _, tc := range []struct {
		method, host, path, origin string
		status                     int
	}{
		{"GET", api, "/healthz", "https://" + api, 200},
		{"GET", api, "/healthz", "https://" + ip, 403},
		{"GET", ip + ":8080", "/healthz", "", 403},
		{"POST", ip, "/api/pair", "https://" + ip, 503},
		{"POST", ip, "/api/pair", "https://" + api, 403},
	} {
		r := httptest.NewRequest(tc.method, tc.path, nil)
		r.Host = tc.host
		if tc.origin != "" {
			r.Header.Set("Origin", tc.origin)
		}
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		if w.Code != tc.status {
			t.Fatalf("%+v got %d", tc, w.Code)
		}
	}
}
