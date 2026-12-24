package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"net"
	"os/exec"
	"strings"
	"time"

	"github.com/pion/stun/v4"
)

// The only allowed control endpoint is the on-link DHCP router of the
// verified IPv4 hardware interface. No gateway supplied by the browser.
func physicalRouter(ctx context.Context, it net.Interface, local net.IP) net.IP {
	if it.Index <= 0 || !local.IsPrivate() || local.To4() == nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 500*time.Millisecond)
	defer cancel()
	data, err := exec.CommandContext(ctx, "/usr/sbin/ipconfig", "getoption", it.Name, "router").Output()
	if err != nil {
		return nil
	}
	router := net.ParseIP(strings.TrimSpace(string(data))).To4()
	if router == nil || !router.IsPrivate() || router.Equal(local) {
		return nil
	}
	addrs, _ := it.Addrs()
	for _, a := range addrs {
		host, network, e := net.ParseCIDR(a.String())
		if e == nil && host.Equal(local) && network.Contains(router) {
			return router
		}
	}
	return nil
}

// Pin explicit consent to the existing DHCP gateway on this physical network.
// Read only the cached link-layer entry for this one gateway. No discovery.
func gatewayID(ctx context.Context, it net.Interface, local net.IP) string {
	if it.Name != "en0" {
		return ""
	}
	router := physicalRouter(ctx, it, local)
	if router == nil {
		return ""
	}
	ctx, cancel := context.WithTimeout(ctx, 400*time.Millisecond)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/usr/sbin/arp", "-n", router.String()).Output()
	if err != nil {
		return ""
	}
	f := strings.Fields(string(out))
	if len(f) < 6 || f[2] != "at" || f[4] != "on" || f[5] != it.Name || strings.Count(f[3], ":") != 5 {
		return ""
	}
	return fmt.Sprintf("%x", sha256.Sum256([]byte(it.Name+"|"+router.String()+"|"+f[3])))
}

type gatewayControl struct {
	conn   *net.UDPConn
	router *net.UDPAddr
	local  *net.UDPAddr
	nonce  [12]byte
}

func (g *gatewayControl) exchange(packet []byte) []byte {
	g.conn.SetDeadline(time.Now().Add(450 * time.Millisecond))
	if _, err := g.conn.WriteToUDP(packet, g.router); err != nil {
		return nil
	}
	buf := make([]byte, 1100)
	for {
		n, src, err := g.conn.ReadFromUDP(buf)
		if err != nil {
			return nil
		}
		if src.IP.Equal(g.router.IP) && src.Port == g.router.Port && n >= 8 && buf[1]&128 != 0 {
			return buf[:n]
		}
	}
}

var be = binary.BigEndian

// PCP MAP, UDP only. Never use THIRD_PARTY, a wildcard or a permanent lifetime.
func (g *gatewayControl) pcp(port uint16, seconds uint32) []byte {
	b := make([]byte, 60)
	b[0], b[1] = 2, 1
	be.PutUint32(b[4:], seconds)
	copy(b[8:], g.local.IP.To16())
	copy(b[24:], g.nonce[:])
	b[36] = 17
	be.PutUint16(b[40:], uint16(g.local.Port))
	be.PutUint16(b[42:], port)
	return b
}
func (g *gatewayControl) pmp(port uint16, seconds uint32) []byte {
	b := make([]byte, 12)
	b[1] = 1
	be.PutUint16(b[4:], uint16(g.local.Port))
	be.PutUint16(b[6:], port)
	be.PutUint32(b[8:], seconds)
	return b
}

func (g *gatewayControl) decode(b []byte, pmpIP net.IP) (*stun.XORMappedAddress, uint32) {
	var ip net.IP
	var port uint16
	var lifetime uint32
	if pmpIP != nil {
		if len(b) != 16 || b[0] != 0 || b[1] != 129 || be.Uint16(b[2:]) != 0 || int(be.Uint16(b[8:])) != g.local.Port {
			return nil, 0
		}
		ip = pmpIP
		port = be.Uint16(b[10:])
		lifetime = be.Uint32(b[12:])
	} else {
		if len(b) < 60 || b[0] != 2 || b[1] != 129 || b[3] != 0 || !bytes.Equal(g.nonce[:], b[24:36]) ||
			b[36] != 17 || int(be.Uint16(b[40:])) != g.local.Port {
			return nil, 0
		}
		ip = net.IP(b[44:60]).To4()
		port = be.Uint16(b[42:])
		lifetime = be.Uint32(b[4:])
	}
	if ip == nil || port < 1024 || lifetime == 0 {
		return nil, 0
	}
	return &stun.XORMappedAddress{IP: ip, Port: int(port)}, lifetime
}

func gatewayLease(ctx context.Context, it net.Interface, local *net.UDPAddr, approved string, notify func(string, *stun.XORMappedAddress)) {
	if local == nil || local.Port < 1024 || local.Port > 65535 || ctx.Err() != nil {
		return
	}
	if approved == "" || gatewayID(ctx, it, local.IP) != approved {
		notify("denied", nil)
		return
	}
	router := physicalRouter(ctx, it, local.IP)
	if router == nil {
		notify("no-router", nil)
		return
	}
	cfg := net.ListenConfig{Control: bind(it.Index)}
	conn, err := cfg.ListenPacket(ctx, "udp4", (&net.UDPAddr{IP: local.IP}).String())
	if err != nil {
		notify("failed", nil)
		return
	}
	defer conn.Close()
	g := gatewayControl{conn: conn.(*net.UDPConn), router: &net.UDPAddr{IP: router, Port: 5351}, local: local}
	if _, err = rand.Read(g.nonce[:]); err != nil {
		notify("failed", nil)
		return
	}
	var pmpIP net.IP
	port := uint16(local.Port)
	makePacket := g.pcp
	response := g.exchange(makePacket(port, 90))
	if len(response) >= 4 && response[0] == 2 && response[3] == 2 {
		notify("denied", nil)
		return
	}
	if response == nil || response[0] == 0 {
		// On legacy routers verify NAT-PMP support before requesting a lease.
		external := g.exchange([]byte{0, 0})
		if len(external) != 12 || external[0] != 0 || external[1] != 128 || be.Uint16(external[2:]) != 0 {
			notify("unavailable", nil)
			return
		}
		pmpIP = net.IP(external[8:12])
		if !publicEndpoint(pmpIP) {
			notify("double-nat", nil)
			return
		}
		makePacket = g.pmp
		if ctx.Err() != nil {
			return
		}
		response = g.exchange(makePacket(port, 90))
	}
	addr, ttl := g.decode(response, pmpIP)
	if addr == nil {
		notify("unsupported", nil)
		return
	}
	// Delete exactly this mapping using the original nonce or internal port.
	defer func() {
		cleanup, cancel := context.WithTimeout(context.Background(), 400*time.Millisecond)
		defer cancel()
		if gatewayID(cleanup, it, local.IP) != approved {
			return
		}
		g.conn.SetWriteDeadline(time.Now().Add(120 * time.Millisecond))
		g.conn.WriteToUDP(makePacket(0, 0), g.router)
	}()
	if !publicEndpoint(addr.IP) {
		notify("double-nat", nil)
		return
	}
	notify("mapped", addr)
	for ctx.Err() == nil {
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Duration(min(ttl, 90)) * time.Second / 2):
		}
		if gatewayID(ctx, it, local.IP) != approved || !physicalRouter(ctx, it, local.IP).Equal(router) {
			return
		}
		next, duration := g.decode(g.exchange(makePacket(uint16(addr.Port), 90)), pmpIP)
		if behavior(addr, next) != "same" {
			notify("changed", nil)
			return
		}
		ttl = duration
	}
}

func publicEndpoint(ip net.IP) bool {
	b := ip.To4()
	return b != nil && ip.IsGlobalUnicast() && !ip.IsPrivate() && b[0] != 0 && b[0] < 224 &&
		!(b[0] == 100 && b[1]&0xc0 == 64) &&
		!(b[0] == 192 && (b[1] == 0 || b[1] == 88 && b[2] == 99)) &&
		!(b[0] == 198 && (b[1]&0xfe == 18 || b[1] == 51 && b[2] == 100)) &&
		!(b[0] == 203 && b[1] == 0 && b[2] == 113)
}
