package diag

import (
	"context"
	"net"
	"time"

	"github.com/pion/stun/v4"
)

// Use the same destination IP, UDP socket and packet type on both ports.
// Only compare if the original mapping is reproducible after the second port.
func crossCheck(ctx context.Context, c net.PacketConn, a, b *net.UDPAddr, key []byte) (string, *net.UDPAddr) {
	var id [12]byte
	copy(id[:], filterProof(key, "binding"))
	second := binding(ctx, c, b, id)
	repeat := binding(ctx, c, &net.UDPAddr{IP: b.IP, Port: 3478}, stun.NewTransactionID())
	return classify(a, second, repeat), second
}
func classify(a, b, repeat *net.UDPAddr) string {
	if a == nil || repeat == nil {
		return "unknown"
	}
	if !a.IP.Equal(repeat.IP) || a.Port != repeat.Port {
		return "drift"
	}
	if b == nil {
		return "unknown"
	}
	if !a.IP.Equal(b.IP) || a.Port != b.Port {
		return "changed"
	}
	return "same"
}
func binding(ctx context.Context, c net.PacketConn, dst *net.UDPAddr, id [12]byte) *net.UDPAddr {
	req := stun.MustBuild(stun.NewTransactionIDSetter(id), stun.BindingRequest)
	var buf [1300]byte
	for _, ms := range []int{140, 230} {
		if ctx.Err() != nil {
			return nil
		}
		if _, err := c.WriteTo(req.Raw, dst); err != nil {
			return nil
		}
		until := time.Now().Add(time.Duration(ms) * time.Millisecond)
		if c.SetReadDeadline(until) != nil {
			return nil
		}
		for ctx.Err() == nil && time.Now().Before(until) {
			n, from, e := c.ReadFrom(buf[:])
			if e != nil {
				break
			}
			if from.String() != dst.String() {
				continue
			}
			var res stun.Message
			var x stun.XORMappedAddress
			if stun.Decode(buf[:n], &res) == nil && res.Type == stun.BindingSuccess && res.TransactionID == id &&
				x.GetFrom(&res) == nil && rtcPublic(x.IP) && x.Port >= 1024 && x.Port <= 65535 {
				return &net.UDPAddr{IP: append(net.IP(nil), x.IP.To4()...), Port: x.Port}
			}
		}
	}
	return nil
}
