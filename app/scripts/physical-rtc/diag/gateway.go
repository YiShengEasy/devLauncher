package diag

import (
	"context"
	"net"
	"time"
)

type leaseResult struct {
	state  string
	mapped *net.UDPAddr
}

// Use the actual test socket. A gateway reply is never itself an echo and
// never authorizes sending to an address that was not observed externally.
func startLease(ctx context.Context, b Bind, l Link, local *net.UDPAddr) (*leaseResult, func()) {
	if l.Phone || !l.extended {
		return nil, func() {}
	}
	if b.Lease == nil {
		return &leaseResult{state: "unknown"}, func() {}
	}
	life, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	result := make(chan *leaseResult, 1)
	go func() {
		defer close(done)
		first := true
		b.Lease(life, local, func(state string, addr *net.UDPAddr) {
			if first {
				first = false
				result <- &leaseResult{state, addr}
			} else if life.Err() == nil && state == "changed" {
				l.detail("gateway", "mismatch")
				l.Send("gateway", "mismatch")
			}
		})
		if first {
			result <- &leaseResult{state: "unknown"}
		}
	}()
	closeLease := func() { cancel(); <-done }
	select {
	case r := <-result:
		return r, closeLease
	case <-life.Done():
	case <-time.After(1650 * time.Millisecond):
	}
	cancel()
	return &leaseResult{state: "unknown"}, closeLease
}

func (r *leaseResult) report(found []string, l Link) {
	state := "unavailable"
	switch r.state {
	case "unknown", "denied", "no-router":
		state = "unknown"
	case "double-nat":
		state = "nonpublic"
	case "mapped":
		state = "unknown"
		if r.mapped != nil && len(found) > 0 {
			state = "mismatch"
			for _, candidate := range found {
				if candidate == r.mapped.String() {
					state = "verified"
					break
				}
			}
		}
	}
	l.detail("gateway", state)
	l.Send("gateway", state)
}
