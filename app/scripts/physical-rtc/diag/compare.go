package diag

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"net"
	"strconv"
	"time"
)

const (
	noControl       = "对照未完成"
	differentEgress = "出口不一致"
	noResponse      = "对照无响应"
	coldAccepted    = "异端口主动包可达"
	warmOnly        = "仅主动联系后可达"
	remapped        = "主动联系后端口改变"
)

func filterProof(k []byte, label string) []byte {
	h := hmac.New(sha256.New, k)
	h.Write([]byte("DL-filter-v2/" + label))
	return h.Sum(nil)
}

// Keep the STUN socket alive for the direct checks. Neither control
// message is a peer echo or a candidate for route selection.
func compareFilter(ctx context.Context, c net.PacketConn, l Link, base *net.UDPAddr) string {
	if base == nil || time.Until(l.Start) < 1500*time.Millisecond {
		return noControl
	}
	nonce := id9()
	key, _ := hex.DecodeString(nonce)
	if l.Send("compare", base.String()+","+nonce) != nil {
		return noControl
	}
	wait, stop := context.WithTimeout(ctx, 700*time.Millisecond)
	defer stop()
	reply, e := l.Receive(wait, "comparison")
	if e != nil {
		return noControl
	}
	if reply == "mismatch" {
		return differentEgress
	}
	port, e := strconv.Atoi(reply)
	if e != nil || port < 1024 || port > 65535 || port == 3478 {
		return noControl
	}
	dst := &net.UDPAddr{IP: net.IPv4(192, 0, 2, 10), Port: port}
	result := comparePackets(ctx, c, dst, key)
	if l.extended && l.detail != nil && time.Until(l.Start) > 900*time.Millisecond {
		state, other := crossCheck(ctx, c, base, dst, key)
		l.detail("mapping", state)
		if state == "changed" && l.alternate != nil && other.IP.Equal(base.IP) {
			l.alternate(other)
		}
	}
	return result
}
func comparePackets(ctx context.Context, c net.PacketConn, dst *net.UDPAddr, key []byte) string {
	var buf [96]byte
	cold := filterProof(key, "cold")
	same := filterProof(key, "same")
	changed := filterProof(key, "changed")
	req := filterProof(key, "request")
	for i, window := range []int{230, 140, 180, 240} {
		if ctx.Err() != nil {
			return noControl
		}
		if i > 0 {
			if _, e := c.WriteTo(req, dst); e != nil {
				return noControl
			}
		}
		end := time.Now().Add(time.Duration(window) * time.Millisecond)
		if c.SetReadDeadline(end) != nil {
			return noControl
		}
		for time.Now().Before(end) {
			n, addr, e := c.ReadFrom(buf[:])
			if e != nil {
				if err, ok := e.(net.Error); ok && err.Timeout() {
					break
				}
				return noControl
			}
			if addr.String() != dst.String() {
				continue
			}
			if i == 0 && hmac.Equal(buf[:n], cold) {
				return coldAccepted
			}
			if i > 0 && hmac.Equal(buf[:n], same) {
				return warmOnly
			}
			if i > 0 && hmac.Equal(buf[:n], changed) {
				return remapped
			}
		}
	}
	return noResponse
}
