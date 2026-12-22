package diag

import (
	"context"
	"encoding/json"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/pion/ice/v4"
)

func TestRTCAuthenticatedCandidates(t *testing.T) {
	link := Link{Key: []byte("0123456789abcdef"), PeerIP: net.IPv4(8, 8, 8, 8)}
	mapped := rtcEndpoint{"8.8.8.8", 52031}
	sig := rtcSignal{Offer: true, Ufrag: "valid", Pwd: strings.Repeat("a", 22), Fingerprint: strings.Repeat("AA:", 31) + "AA", Mapped: []rtcEndpoint{mapped}}
	build := func(v rtcSignal) string { v.Tag = v.tag(link.Key); raw, _ := json.Marshal(v); return string(raw) }
	good := build(sig)
	sd, err := rtcRemote(link, good)
	if err != nil || len(sd.candidates) != 1 || strings.Contains(sd.SDP, "candidate:") || !strings.Contains(sd.candidates[0].Candidate, "8.8.8.8 52031 typ srflx") {
		t.Fatal("valid srflx")
	}
	for _, x := range []rtcEndpoint{{"10.1.2.3", 52031}, {"2001:4860::1", 5000}, {"1.2.3.4", 52031}, {"8.8.8.8", 80}, {"8.8.8.8", 65536}} {
		v := sig
		v.Mapped = []rtcEndpoint{x}
		if _, e := rtcRemote(link, build(v)); e == nil {
			t.Fatal("accepted unapproved destination")
		}
	}
	if _, err := rtcRemote(link, strings.Replace(good, "52031", "52032", 1)); err == nil {
		t.Fatal("tampering")
	}
	sig.Ufrag += "\r\na=candidate:1"
	if _, err := rtcRemote(link, build(sig)); err == nil {
		t.Fatal("injection")
	}
	link.Phone = true
	if _, err := rtcRemote(link, good); err == nil {
		t.Fatal("role reflection")
	}
}

func TestRTCCandidateScope(t *testing.T) {
	for _, ip := range []string{"10.1.2.3", "127.0.0.1", "198.18.1.2", "100.64.2.1", "224.0.0.1", "169.254.1.2", "172.17.0.1", "2001:4860::1"} {
		if rtcPublic(net.ParseIP(ip)) {
			t.Errorf("not public IPv4: %s", ip)
		}
	}
	s := rtcSocket{peer: net.IPv4(8, 8, 8, 8)}
	if !s.allowed(&rtcServers[0]) || !s.allowed(&net.UDPAddr{IP: s.peer, Port: 51000}) ||
		s.allowed(&net.UDPAddr{IP: s.peer, Port: 443}) || s.allowed(&net.UDPAddr{IP: rtcServers[0].IP, Port: 5678}) {
		t.Fatal("UDP filter")
	}
	if RunRTC(context.Background(), Bind{}, Link{}) == nil {
		t.Fatal("missing physical bind")
	}
}

// Use two real Pion data channels. Only public endpoint discovery and platform
// binding are substituted for loopback. No STUN or server access is required.
func TestRTCLoopback(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	b := Bind{IP: net.IPv4(127, 0, 0, 1), Interface: "lo0"}
	wires := [2]chan string{make(chan string, 1), make(chan string, 1)}
	links := [2]*channel{}
	samples := make(chan int, 32)
	exits := make(chan error, 2)
	start := time.Now().Add(400 * time.Millisecond)
	for i := range 2 {
		s, err := net.ListenUDP("udp4", &net.UDPAddr{IP: b.IP})
		if err != nil {
			t.Fatal(err)
		}
		defer s.Close()
		l := Link{Start: start, Phone: i == 0, PeerIP: b.IP, Key: []byte("0123456789abcdef"),
			Send: func(k, v string) error { wires[1-i] <- v; return nil },
			Receive: func(ctx context.Context, k string) (string, error) {
				select {
				case v := <-wires[i]:
					return v, nil
				case <-ctx.Done():
					return "", ctx.Err()
				}
			},
			Sample: func(path string, d time.Duration) {
				if path == "rtc" && d > 0 {
					samples <- i
				}
			},
		}
		links[i] = newChannel(l.Key, l.Phone)
		l.channel = links[i]
		l.sent = func() int { return 42 }
		discover := func(context.Context, *ice.UniversalUDPMuxDefault) []rtcEndpoint {
			return []rtcEndpoint{{b.IP.String(), s.LocalAddr().(*net.UDPAddr).Port}}
		}
		go func() { exits <- rtcSession(ctx, b, l, s, discover) }()
	}
	var count [2]int
	for count[0] < 3 || count[1] < 3 {
		select {
		case i := <-samples:
			count[i]++
		case e := <-exits:
			t.Fatalf("premature close: %v", e)
		case <-ctx.Done():
			t.Fatal(count)
		}
	}
	assertLink(t, links[0], "rtc")
	cancel()
	for range 2 {
		select {
		case <-exits:
		case <-time.After(2 * time.Second):
			t.Fatal("RTC did not close")
		}
	}
}
