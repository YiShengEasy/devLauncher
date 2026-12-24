package main

import (
	"bytes"
	"io"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func TestDeployment(t *testing.T) {
	t.Chdir(t.TempDir())
	const host = "remote.example.org"
	for _, bad := range []string{"", "/", "a..b", "https://remote.example.org", "a:8080", "foo bar", "-foo"} {
		if validHost(bad) {
			t.Fatalf("accepted %q", bad)
		}
	}
	if !validHost(host) {
		t.Fatal("host")
	}
	check := func(b *broker, addr string, status int) {
		t.Helper()
		w := httptest.NewRecorder()
		routes(host, b).ServeHTTP(w, httptest.NewRequest("GET", "http://"+addr, nil))
		if w.Code != status {
			t.Fatalf("%s got %d", addr, w.Code)
		}
	}
	b, err := loadBroker()
	if err != nil || b != nil {
		t.Fatal("unexpected initial state")
	}
	check(b, host+"/v1/direct-check", 503)
	check(b, "localhost/ready", 503)
	var output bytes.Buffer
	if err := initialize(&output); err != nil {
		t.Fatal(err)
	}
	if initialize(io.Discard) == nil {
		t.Fatal("overwrote credentials")
	}
	info, err := os.Stat("config.json")
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatal("config permissions")
	}
	b, err = loadBroker()
	if err != nil || b == nil || time.Until(b.expiry) > 5*time.Minute {
		t.Fatal("invalid broker config")
	}
	check(b, "localhost/ready", 200)
	check(b, "invalid.example.org/v1/direct-check", 403)
	check(b, host+"/v1/direct-check", 400)
	fields := strings.Fields(output.String())
	mac, code := fields[2], fields[len(fields)-1]
	if !isHex(mac, 64) || len(code) != 8 || !match(mac, b.mac) || !match(code, b.code) {
		t.Fatal("provisioning failed")
	}
	token, ok := b.authorize("phone", code)
	if !ok {
		t.Fatal("pairing failed")
	}
	b, err = loadBroker()
	if err != nil || !match(token, b.phone) {
		t.Fatal("pairing not persisted")
	}
	if _, ok := b.authorize("phone", code); ok {
		t.Fatal("pairing code reused")
	}
}

func TestPublicIPv4Host(t *testing.T) {
	const host = "192.0.2.1"
	if !validHost(host) {
		t.Fatal("public IPv4 host rejected")
	}
	for _, invalid := range []string{"127.0.0.1", "10.0.0.1", "192.0.2.300", "192.0.2.1:8443", "2001:db8::1", "https://192.0.2.1"} {
		if validHost(invalid) {
			t.Fatalf("accepted %q", invalid)
		}
	}
	handler := routes(host, &broker{})
	for authority, status := range map[string]int{host: 400, host + ":8443": 403, "192.0.2.2": 403} {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest("GET", "https://"+authority+"/v1/direct-check", nil))
		if w.Code != status {
			t.Fatalf("host %s got %d", authority, w.Code)
		}
	}
}
