package main

import (
	"crypto/hmac"
	"encoding/hex"
	"github.com/gorilla/websocket"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestComparisonOnLoopback(t *testing.T) {
	c, e := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if e != nil {
		t.Fatal(e)
	}
	defer c.Close()
	key := make([]byte, 16)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u := websocket.Upgrader{}
		ws, err := u.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer ws.Close()
		comparison(&endpoint{Conn: ws, ip: net.IPv4(127, 0, 0, 1), role: "mac"}, c.LocalAddr().String()+","+hex.EncodeToString(key))
	}))
	defer server.Close()
	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Close()
	deadline := time.Now().Add(3 * time.Second)
	ws.SetReadDeadline(deadline)
	c.SetDeadline(deadline)
	var f packet
	if ws.ReadJSON(&f) != nil || f.Kind != "comparison" || f.Data != "49259" {
		t.Fatal(f)
	}
	var b [96]byte
	for i := 0; i < 3; i++ {
		n, a, err := c.ReadFromUDP(b[:])
		if err != nil || strconv.Itoa(a.Port) != f.Data || !hmac.Equal(b[:n], proof(key, "cold")) {
			t.Fatal("missing cold")
		}
		if i == 2 {
			c.WriteToUDP([]byte("invalid"), a)
			for j := 0; j < 3; j++ {
				c.WriteToUDP(proof(key, "request"), a)
				n, _, err = c.ReadFromUDP(b[:])
				if err != nil || !hmac.Equal(b[:n], proof(key, "same")) {
					t.Fatal("missing reply")
				}
			}
		}
	}
}

func TestComparisonNoReuse(t *testing.T) {
	phone, err := comparisonSocket("phone")
	if err != nil {
		t.Fatal(err)
	}
	defer phone.Close()
	if phone.LocalAddr().(*net.UDPAddr).Port != 49258 {
		t.Fatal("unexpected comparison port")
	}
	if c, e := comparisonSocket("phone"); e == nil {
		c.Close()
		t.Fatal("reused occupied port")
	}
}
