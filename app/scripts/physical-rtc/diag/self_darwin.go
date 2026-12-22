package diag

import (
	"context"
	"net"
	"time"
)

// En0Check uses a separate control connection and cannot join a phone session.
func En0Check(parent context.Context, b Bind, auth string) string {
	if b.Interface != "en0" || b.IP.To4() == nil || !b.IP.IsGlobalUnicast() || b.Control == nil {
		return noControl
	}
	ctx, cancel := context.WithTimeout(parent, 8*time.Second)
	defer cancel()
	s, _, err := connect9(ctx, b, auth, false, true)
	if err != nil {
		return noControl
	}
	defer s.Close()
	go s.read(cancel)
	lc := net.ListenConfig{Control: b.Control}
	c, err := lc.ListenPacket(ctx, "udp4", (&net.UDPAddr{IP: b.IP}).String())
	if err != nil {
		return noControl
	}
	defer c.Close()
	stop := context.AfterFunc(ctx, func() { c.Close() })
	defer stop()
	_, msg := mapping9(ctx, c, Link{Send: s.send, Receive: s.receive, Start: time.Now().Add(6 * time.Second)})
	return msg
}
