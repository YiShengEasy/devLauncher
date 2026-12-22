package diag

import (
	"context"
	"net"
	"strings"
	"testing"
	"time"
)

func TestFastestMeasured(t *testing.T) {
	m := &metrics{m: map[string][]point{}}
	for k, d := range map[string]int{"relay": 28, "www": 1, "tcp": 44, "udp": 31, "rtc": 55} {
		for range 4 {
			m.sample(k, time.Duration(d)*time.Millisecond)
		}
	}
	if m.result().Best != "relay" {
		t.Fatal("faster relay must win")
	}
	for range 6 {
		m.sample("rtc", 20*time.Millisecond)
	}
	if m.result().Best != "rtc" {
		t.Fatal("faster direct must win")
	}
	for _, k := range []string{"rtc", "relay"} {
		for i := range m.m[k] {
			m.m[k][i].t = time.Now().Add(-6 * time.Second)
		}
	}
	if m.result().Best != "udp" {
		t.Fatal("stale path retained")
	}
	m.sample("relay", time.Millisecond)
	if m.result().Best != "udp" {
		t.Fatal("one sample")
	}
}
func TestPeerOnly(t *testing.T) {
	l := Link{PeerIP: net.ParseIP("192.0.2.10"), Key: []byte(strings.Repeat("x", 32))}
	v := signed9(l.Key, "p[\"127.0.0.1:1234\",\"192.0.2.10:3210\"]")
	if len(peers9(v, l)) != 1 || len(peers9(v+"0", l)) != 0 {
		t.Fatal("candidate scope")
	}
}
func TestUDPEcho(t *testing.T) {
	ctx, stop := context.WithTimeout(context.Background(), 2400*time.Millisecond)
	defer stop()
	first, e := net.ListenPacket("udp4", "127.0.0.1:0")
	if e != nil {
		t.Fatal(e)
	}
	defer first.Close()
	second, e := net.ListenPacket("udp4", "127.0.0.1:0")
	if e != nil {
		t.Fatal(e)
	}
	defer second.Close()
	results := make(chan int, 2)
	run := func(c, d net.PacketConn, phone bool) {
		count := 0
		l := Link{Phone: phone, Key: make([]byte, 32), PeerIP: net.IPv4(127, 0, 0, 1), Sample: func(_ string, _ time.Duration) { count++ }}
		echoes9(ctx, l, c, []*net.UDPAddr{d.LocalAddr().(*net.UDPAddr)}, func(int, int) {})
		results <- count
	}
	go run(first, second, false)
	go run(second, first, true)
	if (<-results) < 3 || (<-results) < 3 {
		t.Fatal("missing echoes")
	}
}
