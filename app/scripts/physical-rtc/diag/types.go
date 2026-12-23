package diag

import (
	"context"
	"net"
	"syscall"
	"time"
)

type Bind struct {
	Prefix    int
	Network   string
	Lease     func(context.Context, *net.UDPAddr, func(string, *net.UDPAddr))
	IP        net.IP
	Interface string
	Control   func(string, string, syscall.RawConn) error
}
type Link struct {
	extended, sameExit bool
	local              net.IP
	prefix             int
	alternate          func(*net.UDPAddr)
	observed           func(path string, echo bool)
	detail             func(string, string)
	tcpDetail          func(string, time.Duration)
	channel            *channel
	sent               func() int
	Send               func(string, string) error
	Receive            func(context.Context, string) (string, error)
	PeerIP             net.IP
	Phone              bool
	Key                []byte
	Start              time.Time
	Sample             func(string, time.Duration)
	Stage              func(string, string)
}

func (l Link) stage(route, value string) {
	if l.Stage != nil {
		l.Stage(route, value)
	}
}
