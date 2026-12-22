package main

import (
	"github.com/gorilla/websocket"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

func TestPaired(t *testing.T) {
	t.Chdir(t.TempDir())
	mac := random()
	b := &broker{mac: digest(mac), code: digest("01234567"), expiry: time.Now().Add(time.Minute)}
	server := httptest.NewServer(http.HandlerFunc(b.serve))
	defer server.Close()
	dial := func(role, v string, ok bool) *websocket.Conn {
		h := http.Header{}
		h.Set("X-DL-Observed-IP", "192.0.2.10")
		h.Set("X-DL-Role", role)
		h.Set("Authorization", "Bearer "+v)
		c, _, e := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), h)
		if ok != (e == nil) {
			t.Fatal("unexpected auth", role, ok)
		}
		if c != nil {
			c.SetReadDeadline(time.Now().Add(3 * time.Second))
		}
		return c
	}
	get := func(c *websocket.Conn, k string) string {
		var f packet
		if c.ReadJSON(&f) != nil || f.Kind != k {
			t.Fatal("missing", k)
		}
		return f.Data
	}
	dial("mac", "01234567", false)
	dial("phone", "11234567", false)
	m := dial("mac", mac, true)
	defer m.Close()
	get(m, "wait")
	h := http.Header{}
	h.Set("X-DL-Observed-IP", "192.0.2.10")
	h.Set("X-DL-Role", "mac")
	h.Set("X-DL-Mode", "en0-check")
	h.Set("Authorization", "Bearer "+mac)
	self, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), h)
	if err != nil {
		t.Fatal(err)
	}
	self.SetReadDeadline(time.Now().Add(2 * time.Second))
	self.WriteJSON(packet{"compare", "127.0.0.1:4000," + strings.Repeat("a", 32)})
	if get(self, "comparison") != "mismatch" {
		t.Fatal("unexpected destination")
	}
	self.Close()
	p := dial("phone", "01234567", true)
	defer p.Close()
	token := get(p, "paired")
	if len(token) != 64 || read("phone") != digest(token) {
		t.Fatal("provisioning not persisted")
	}
	if st, _ := os.Stat("phone"); st.Mode().Perm() != 0600 {
		t.Fatal("unsafe credential mode")
	}
	dial("phone", "01234567", false)
	dial("mac", token, false)
	if get(m, "begin") != get(p, "begin") {
		t.Fatal("session mismatch")
	}
	p.WriteJSON(packet{"clock", ""})
	get(p, "clock")
	m.WriteJSON(packet{"relay", "a"})
	if get(p, "relay") != "a" {
		t.Fatal("relay")
	}
	p.WriteJSON(packet{"relay", "b"})
	if get(m, "relay") != "b" {
		t.Fatal("relay")
	}
}
