// The helper creates one isolated peer per process. Never alter system routes.
// Only interfaces reported by IOKit and currently up may supply ICE sockets.
package main

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"os/exec"
	"regexp"
	"syscall"
	"time"

	"github.com/pion/transport/v5"
	"github.com/pion/transport/v5/stdnet"
	"golang.org/x/sys/unix"
)

var noPhysical = errors.New("no eligible physical interface")

type physicalNet struct {
	*stdnet.Net
	byIP    map[string]net.Interface
	primary net.Interface
	source  net.IP
	server  *serverConfig
}

// Native globally routed unicast only. Exclude special-purpose, transition,
// documentation and embedded IPv4 addresses even on a hardware interface.
func native6(ip net.IP) bool {
	a, ok := netip.AddrFromSlice(ip)
	if !ok || !a.Is6() || a.Is4In6() {
		return false
	}
	b := a.As16()
	return b[0]&0xe0 == 0x20 && !(b[0] == 0x20 && (b[1] == 2 || b[1] == 1 && (b[2] < 2 || b[2] == 0xd && b[3] == 0xb8))) &&
		!(b[0] == 0x3f && b[1] == 0xff && b[2]&0xf0 == 0) &&
		!(b[8]&0xfd == 0 && b[9] == 0 && b[10] == 0x5e && b[11] == 0xfe)
}

// A real adapter may have a globally routed v4 address, an RFC1918
// address, or a shared carrier address. Only global addresses can be
// advertised as native public hosts, after the kernel confirms the bind.
func eligible4(ip net.IP) bool {
	b := ip.To4()
	return b != nil && (ip.IsPrivate() || publicEndpoint(ip) || b[0] == 100 && b[1]&0xc0 == 64)
}

func hardware(cfg *serverConfig) (*physicalNet, error) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	raw, err := exec.CommandContext(ctx, "/usr/sbin/ioreg", "-r", "-c", "IOEthernetInterface", "-l").Output()
	if err != nil {
		return nil, err
	}
	allowed := map[string]bool{}
	for _, m := range regexp.MustCompile(`"BSD Name" = "(en[0-9]+)"`).FindAllSubmatch(raw, -1) {
		allowed[string(m[1])] = true
	}
	base, err := stdnet.NewNet()
	if err != nil {
		return nil, err
	}
	// Prefer the kernel-selected physical uplink. Ignore any tunnel route.
	preferred := ""
	via := "default"
	if cfg != nil {
		via = cfg.PublicIP
	}
	if route, e := exec.CommandContext(ctx, "/sbin/route", "-n", "get", via).Output(); e == nil {
		if m := regexp.MustCompile("interface: +([a-z]+[0-9]+)").FindSubmatch(route); len(m) == 2 && allowed[string(m[1])] {
			preferred = string(m[1])
		}
	}
	n := &physicalNet{Net: base, server: cfg, byIP: map[string]net.Interface{}}
	list, err := net.Interfaces()
	if err != nil {
		return nil, err
	}
	for _, it := range list {
		if !allowed[it.Name] || it.Flags&net.FlagUp == 0 || it.Flags&(net.FlagLoopback|net.FlagPointToPoint) != 0 || len(it.HardwareAddr) != 6 {
			continue
		}
		addrs, _ := it.Addrs()
		for _, addr := range addrs {
			ip, _, err := net.ParseCIDR(addr.String())
			if err != nil || !(eligible4(ip) || native6(ip)) {
				continue
			}
			n.byIP[ip.String()] = it
			if ip.To4() != nil && (n.source == nil || it.Name == preferred && n.primary.Name != preferred) {
				n.primary = it
				n.source = ip.To4()
			}
		}
	}
	if len(n.byIP) == 0 {
		return nil, noPhysical
	}
	return n, nil
}

func bind(index int) func(string, string, syscall.RawConn) error {
	return func(network, _ string, c syscall.RawConn) error {
		level, opt := unix.IPPROTO_IP, unix.IP_BOUND_IF
		if network == "udp6" {
			level, opt = unix.IPPROTO_IPV6, unix.IPV6_BOUND_IF
		}
		if index <= 0 {
			return noPhysical
		}
		var err error
		if e := c.Control(func(fd uintptr) {
			err = unix.SetsockoptInt(int(fd), level, opt, index)
			if err == nil {
				var actual int
				actual, err = unix.GetsockoptInt(int(fd), level, opt)
				if err == nil && actual != index {
					err = noPhysical
				}
			}
		}); e != nil {
			return e
		}
		return err
	}
}

func (n *physicalNet) ListenUDP(network string, addr *net.UDPAddr) (transport.UDPConn, error) {
	if addr == nil || addr.Zone != "" {
		return nil, noPhysical
	}
	family := "udp4"
	if addr.IP.To4() == nil {
		if !native6(addr.IP) {
			return nil, noPhysical
		}
		family = "udp6"
	}
	if network != "udp" && network != family {
		return nil, noPhysical
	}
	it, ok := n.byIP[addr.IP.String()]
	if !ok {
		return nil, noPhysical
	}
	lc := net.ListenConfig{Control: bind(it.Index)}
	conn, err := lc.ListenPacket(context.Background(), family, addr.String())
	if err != nil {
		return nil, err
	}
	event := msg{"event": "bound", "iface": it.Name, "protocol": "udp", "ipv6": family == "udp6"}
	if family == "udp6" || eligible4(addr.IP) {
		// Local private pipe only. The gateway matches this exact socket to SDP.
		event["endpoint"] = conn.LocalAddr().String()
	}
	emit(event)
	return conn.(*net.UDPConn), nil
}

func (n *physicalNet) ListenPacket(network, address string) (net.PacketConn, error) {
	addr, err := net.ResolveUDPAddr(network, address)
	if err != nil {
		return nil, err
	}
	return n.ListenUDP(network, addr)
}

// Only the configured TURN server supports TCP/TLS fallback.
func (n *physicalNet) ResolveTCPAddr(network, addr string) (*net.TCPAddr, error) {
	if !n.server.hasTurn() {
		return nil, noPhysical
	}
	if addr == n.server.TurnHost+":5349" {
		addr = n.server.PublicIP + ":5349"
	}
	if addr != n.server.PublicIP+":5349" && addr != n.server.PublicIP+":3478" {
		return nil, noPhysical
	}
	return net.ResolveTCPAddr("tcp4", addr)
}
func (n *physicalNet) DialTCP(_ string, _, dst *net.TCPAddr) (transport.TCPConn, error) {
	if n.source == nil || dst == nil || !n.server.hasTurn() || dst.IP.String() != n.server.PublicIP || (dst.Port != 3478 && dst.Port != 5349) {
		return nil, noPhysical
	}
	d := net.Dialer{LocalAddr: &net.TCPAddr{IP: n.source}, Control: bind(n.primary.Index), Timeout: 1200 * time.Millisecond}
	c, err := d.Dial("tcp4", dst.String())
	if err != nil {
		return nil, err
	}
	emit(msg{"event": "bound", "iface": n.primary.Name, "protocol": "tcp"})
	return c.(*net.TCPConn), nil
}
func (n *physicalNet) DialUDP(string, *net.UDPAddr, *net.UDPAddr) (transport.UDPConn, error) {
	return nil, noPhysical
}
func (n *physicalNet) Dial(string, string) (net.Conn, error) { return nil, noPhysical }
