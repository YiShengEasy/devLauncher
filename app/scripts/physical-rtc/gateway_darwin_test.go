package main

import (
	"bufio"
	"bytes"
	"context"
	"github.com/pion/stun/v4"
	"golang.org/x/sys/unix"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"
)

func TestRouterLease(t *testing.T) {
	if os.Getenv("DL_ROUTER_TEST") != "en0" {
		t.Skip("requires local gateway opt-in")
	}
	n, err := hardware(nil)
	if err != nil || n.primary.Name != "en0" {
		t.Fatal("en0 not primary")
	}
	c, err := n.ListenUDP("udp4", &net.UDPAddr{IP: n.source})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	state := ""
	gatewayLease(ctx, n.primary, c.LocalAddr().(*net.UDPAddr), gatewayID(ctx, n.primary, n.source), func(s string, addr *stun.XORMappedAddress) {
		state = s
		t.Log("router result", s, "same port", addr != nil && addr.Port == c.LocalAddr().(*net.UDPAddr).Port)
		cancel()
	})
	if state == "" {
		t.Fatal("missing outcome")
	}
}

// One explicit IGD discovery on en0. Only accept the identified router.
func TestPhysicalGatewayIGD(t *testing.T) {
	if os.Getenv("DL_ROUTER_TEST") != "en0" {
		t.Skip("requires local gateway opt-in")
	}
	n, err := hardware(nil)
	if err != nil || n.primary.Name != "en0" {
		t.Fatal("no physical gateway")
	}
	router := physicalRouter(context.Background(), n.primary, n.source)
	if router == nil {
		t.Fatal("not an on-link router")
	}
	s, err := n.ListenUDP("udp4", &net.UDPAddr{IP: n.source})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	dst := &net.UDPAddr{IP: router, Port: 1900}
	multicast := os.Getenv("DL_GATEWAY_DISCOVERY") == "once"
	if multicast {
		if gatewayID(context.Background(), n.primary, n.source) == "" {
			t.Fatal("physical gateway not verified")
		}
		raw, e := s.(*net.UDPConn).SyscallConn()
		if e != nil {
			t.Fatal(e)
		}
		if err = raw.Control(func(fd uintptr) {
			e = unix.SetsockoptInet4Addr(int(fd), unix.IPPROTO_IP, unix.IP_MULTICAST_IF, [4]byte(n.source.To4()))
			if e == nil {
				e = unix.SetsockoptByte(int(fd), unix.IPPROTO_IP, unix.IP_MULTICAST_TTL, 1)
			}
		}); err != nil || e != nil {
			t.Fatal("cannot scope IGD request")
		}
		dst.IP = net.IPv4(239, 255, 255, 250)
	}
	s.SetDeadline(time.Now().Add(2200 * time.Millisecond))
	req := "M-SEARCH * HTTP/1.1\r\nHOST: " + dst.String() + "\r\nMAN: \"ssdp:discover\"\r\nMX: 1\r\nST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\n\r\n"
	if _, err = s.WriteTo([]byte(req), dst); err != nil {
		t.Fatal("gateway IGD request failed")
	}
	var buf [4096]byte
	var size int
	for {
		var src net.Addr
		size, src, err = s.ReadFrom(buf[:])
		if err != nil {
			t.Log("no on-link IGD reply")
			return
		}
		if src.(*net.UDPAddr).IP.Equal(router) {
			break
		}
	}
	resp, err := http.ReadResponse(bufio.NewReader(bytes.NewReader(buf[:size])), nil)
	if err != nil {
		t.Fatal("unrecognized gateway response")
	}
	defer resp.Body.Close()
	u, err := url.Parse(resp.Header.Get("Location"))
	if err != nil || u.Scheme != "http" || u.Hostname() != router.String() || u.User != nil {
		t.Fatal("non-local response")
	}
	if path := os.Getenv("DL_GATEWAY_LOCATION"); multicast && path != "" && u.RawQuery == "" {
		f, e := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if e != nil {
			t.Fatal("location output unavailable")
		}
		defer f.Close()
		if _, e = f.WriteString(u.String()); e != nil {
			t.Fatal("location write failed")
		}
	}
	t.Log("router offers IGD")
}

func TestControlMapping(t *testing.T) {
	g := gatewayControl{local: &net.UDPAddr{IP: net.IPv4(192, 168, 1, 2), Port: 53211}}
	g.nonce[0] = 1
	req := g.pcp(53211, 90)
	if be.Uint32(req[4:]) != 90 || req[36] != 17 || be.Uint16(req[40:]) != 53211 {
		t.Fatal("incorrect PCP scope")
	}
	req[1] = 129
	copy(req[44:], net.IPv4(8, 8, 4, 4).To16())
	if m, ttl := g.decode(req, nil); m == nil || ttl != 90 || m.Port != 53211 {
		t.Fatal("missing verified answer")
	}
	req[24]++
	if m, _ := g.decode(req, nil); m != nil {
		t.Fatal("wrong nonce accepted")
	}
	if be.Uint32(g.pcp(0, 0)[4:]) != 0 || be.Uint16(g.pmp(0, 0)[4:]) != 53211 {
		t.Fatal("incorrect release")
	}
	if publicEndpoint(net.ParseIP("100.64.1.2")) || publicEndpoint(net.ParseIP("198.18.0.2")) {
		t.Fatal("synthetic address")
	}
}

func TestLateCandidate(t *testing.T) {
	good := "candidate:2 1 udp 1694498814 8.8.4.4 53000 typ srflx raddr 0.0.0.0 rport 0"
	if !validLate(good) {
		t.Fatal("valid mapping rejected")
	}
	for _, bad := range []string{good + "\r\n", strings.Replace(good, "8.8.4.4", "10.0.0.1", 1), strings.Replace(good, "srflx", "relay", 1), strings.Replace(good, "53000", "53", 1)} {
		if validLate(bad) {
			t.Fatal("invalid mapping accepted")
		}
	}
}
