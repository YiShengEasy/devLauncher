package main

import (
	"golang.org/x/sys/unix"
	"net"
	"testing"
)

func TestNoUnboundSockets(t *testing.T) {
	n := &physicalNet{byIP: map[string]net.Interface{}}
	for _, ip := range []string{"0.0.0.0", "127.0.0.1", "100.64.1.1", "198.18.0.1", "::1"} {
		if _, err := n.ListenUDP("udp", &net.UDPAddr{IP: net.ParseIP(ip)}); err == nil {
			t.Fatal("accepted unlisted interface")
		}
	}
	if _, err := n.DialUDP("udp4", nil, nil); err == nil {
		t.Fatal("accepted unbound socket")
	}
}
func TestPhysicalBinding(t *testing.T) {
	n, err := hardware(nil)
	if err != nil {
		t.Fatal(err)
	}
	for ip, it := range n.byIP {
		udp, err := n.ListenUDP("udp", &net.UDPAddr{IP: net.ParseIP(ip)})
		if err != nil {
			t.Fatal(err)
		}
		defer udp.Close()
		raw, err := udp.(*net.UDPConn).SyscallConn()
		if err != nil {
			t.Fatal(err)
		}
		var index int
		level, opt := unix.IPPROTO_IP, unix.IP_BOUND_IF
		if native6(net.ParseIP(ip)) {
			level, opt = unix.IPPROTO_IPV6, unix.IPV6_BOUND_IF
		}
		if e := raw.Control(func(fd uintptr) { index, err = unix.GetsockoptInt(int(fd), level, opt) }); e != nil {
			t.Fatal(e)
		}
		if err != nil || index == 0 || index != it.Index {
			t.Fatal("unexpected physical interface index")
		}
		t.Log("bound to", it.Name)
	}
}

func TestNativeIPv6(t *testing.T) {
	for _, ip := range []string{"::", "::1", "::ffff:8.8.8.8", "fe80::1", "fd00::1", "ff00::2", "64:ff9b::1", "2001:db8::1", "2002::1", "2001:0::1", "3fff::1", "2400:1::5efe:100:200"} {
		if native6(net.ParseIP(ip)) {
			t.Fatal("accepted non-native or reserved IPv6", ip)
		}
	}
	if !native6(net.ParseIP("2400:abcd:abcd::1")) {
		t.Fatal("rejected global IPv6")
	}
}

func TestIPv4Bases(t *testing.T) {
	for _, ip := range []string{"8.8.4.4", "100.76.2.3", "192.168.0.9"} {
		if !eligible4(net.ParseIP(ip)) {
			t.Fatalf("excluded physical base %s", ip)
		}
	}
	for _, ip := range []string{"0.0.0.1", "127.0.0.1", "198.18.0.12", "169.254.2.1", "192.0.2.1", "224.0.0.1", "240.1.1.1", "::1"} {
		if eligible4(net.ParseIP(ip)) {
			t.Fatalf("unexpected IPv4 base %s", ip)
		}
	}
	if publicEndpoint(net.ParseIP("100.76.2.3")) {
		t.Fatal("carrier base exposed")
	}
}
