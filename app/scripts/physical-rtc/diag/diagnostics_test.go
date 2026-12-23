package diag

import (
	"context"
	"encoding/json"
	"net"
	"strings"
	"testing"
	"time"
)

func TestCandidateBoundaries(t *testing.T) {
	l := Link{Key: make([]byte, 32), PeerIP: net.ParseIP("192.0.2.10"), extended: true, sameExit: true, Phone: true}
	m := metrics{m: map[string][]point{}}
	b := Bind{IP: net.ParseIP("192.168.1.23"), Network: "wifi", Prefix: 24}
	m.configure(&l, b)
	signed := func(peer string) string {
		data, _ := json.Marshal([]string{peer, "192.0.2.10:4500", "192.0.2.10:4600", "192.0.2.10:4700"})
		return signed9(l.Key, "m"+string(data))
	}
	valid := signed("192.168.1.152:50222/24")
	if len(peers9(valid, l)) != 4 {
		t.Fatal("missing LAN or alternate public mapping")
	}
	for _, bad := range []string{"192.168.1.23:1234/24", "192.168.2.152:5000/24", "192.168.1.152:1234/25", "192.168.1.152:1234", "192.168.1.152:1234/0", "192.168.1.255:5000/24", "192.168.1.0:5000/24", "10.1.1.5:5555/8", "127.0.0.1:5000/8", "192.168.1.152:22/24", "100.64.1.5:2000/10"} {
		if len(peers9(signed(bad), l)) != 3 {
			t.Fatalf("unexpected host %s", bad)
		}
	}
	if len(peers9(valid+"!", l)) != 0 {
		t.Fatal("tamper accepted")
	}
	l.sameExit = false
	if len(peers9(valid, l)) != 3 {
		t.Fatal("cross-network private address")
	}
	l = Link{Key: l.Key, PeerIP: l.PeerIP, extended: true, sameExit: true, Phone: true}
	b.Network = "cellular"
	m.configure(&l, b)
	if len(peers9(valid, l)) != 3 {
		t.Fatal("cellular private address")
	}
	l.extended = false
	if len(peers9(valid, l)) != 0 {
		t.Fatal("legacy offer")
	}
}
func TestCompareABA(t *testing.T) {
	a := &net.UDPAddr{IP: net.ParseIP("192.0.2.10"), Port: 4600}
	b := &net.UDPAddr{IP: a.IP, Port: 4700}
	if classify(a, a, a) != "same" || classify(a, b, a) != "changed" || classify(a, a, b) != "drift" || classify(a, b, nil) != "unknown" || classify(a, nil, a) != "unknown" {
		t.Fatal("inconclusive mapping classified")
	}
}
func TestReportIsolationAndRouting(t *testing.T) {
	l := Link{extended: true}
	m := metrics{m: map[string][]point{}}
	m.configure(&l, Bind{})
	l.observed("lan", false)
	if m.report.LAN == "verified" {
		t.Fatal("request alone")
	}
	l.observed("lan", true)
	l.observed("udp", false)
	l.observed("other", false)
	for i, k := range routeNames {
		for range 4 {
			m.sample(k, time.Duration(i+1)*time.Millisecond)
		}
	}
	r := m.result()
	if r.Best != "lan" || r.LocalEcho != 1 || r.LAN != "verified" || r.PublicEcho != 0 || r.UnexpectedSource != 1 {
		t.Fatal("lost path attribution")
	}
	r.Token = "private"
	r.Network = "private"
	r.Gateway = "verified"
	r.Mapping = "private"
	r.TCPReason = "private"
	body := phoneReport(r, true)
	if len(body) > 2048 || strings.Contains(string(body), "private") || strings.Contains(string(body), "gateway") || !strings.Contains(string(body), "\"udpPublicEcho\":0") {
		t.Fatal("wire fields")
	}
	if len(phoneReport(r, false)) > 900 {
		t.Fatal("legacy wire size")
	}
}
func TestGatewayProofAndRelease(t *testing.T) {
	released := make(chan struct{})
	dst := &net.UDPAddr{IP: net.ParseIP("192.0.2.10"), Port: 4141}
	b := Bind{Lease: func(ctx context.Context, local *net.UDPAddr, emit func(string, *net.UDPAddr)) {
		emit("mapped", dst)
		<-ctx.Done()
		close(released)
	}}
	var got string
	l := Link{extended: true, Send: func(k, v string) error { got = v; return nil }, detail: func(string, string) {}}
	r, stop := startLease(context.Background(), b, l, dst)
	r.report(nil, l)
	if got != "unknown" {
		t.Fatal("unverified gateway")
	}
	r.report([]string{"192.0.2.10:4142"}, l)
	if got != "mismatch" {
		t.Fatal("mismatch")
	}
	r.report([]string{dst.String()}, l)
	if got != "verified" {
		t.Fatal("match")
	}
	stop()
	select {
	case <-released:
	default:
		t.Fatal("lease outlived check")
	}
	l.Phone = true
	if r, _ := startLease(context.Background(), b, l, dst); r != nil {
		t.Fatal("phone lease")
	}
}

func TestLocalEchoIsSeparate(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 1500*time.Millisecond)
	defer cancel()
	var pair [2]net.PacketConn
	for i := range pair {
		c, err := net.ListenPacket("udp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer c.Close()
		pair[i] = c
	}
	got := make(chan Report, 2)
	for i := range pair {
		go func() {
			m := metrics{m: map[string][]point{}}
			l := Link{Phone: i == 0, extended: true, sameExit: true, Key: make([]byte, 32), PeerIP: net.ParseIP("192.0.2.10"), Sample: m.sample}
			m.configure(&l, Bind{})
			echoes9(ctx, l, pair[i], []*net.UDPAddr{pair[1-i].LocalAddr().(*net.UDPAddr)}, func(int, int) {})
			got <- m.result()
		}()
	}
	for range 2 {
		r := <-got
		if r.Best != "lan" || r.LAN != "verified" || r.LocalEcho < 3 || r.PublicIn != 0 {
			t.Fatal("route attribution")
		}
	}
}
