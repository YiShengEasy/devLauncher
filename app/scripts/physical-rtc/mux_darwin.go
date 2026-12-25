package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/logging"
	"github.com/pion/stun/v4"
)

type mapping struct {
	local    *net.UDPAddr
	external *stun.XORMappedAddress
}

func behavior(a, b *stun.XORMappedAddress) string {
	if a == nil || b == nil {
		return "unknown"
	}
	if !a.IP.Equal(b.IP) {
		return "different-ip"
	}
	if a.Port != b.Port {
		return "different-port"
	}
	return "same"
}

type directSockets struct {
	ice.UDPMux
	cancel context.CancelFunc
	leases *sync.WaitGroup
}

func (m *directSockets) Close() error {
	m.cancel()
	m.leases.Wait()
	return m.UDPMux.Close()
}

func (n *physicalNet) directMux(diagnostics bool, approved string) (ice.UDPMux, func() []mapping) {
	if n.server == nil {
		return nil, nil
	}
	target := &net.UDPAddr{IP: net.ParseIP(n.server.PublicIP), Port: 3478}
	var muxes []ice.UDPMux
	type result struct {
		mapping
		gateway bool
	}
	results := make(chan result, len(n.byIP)+1)
	var leases sync.WaitGroup
	var gateways int
	ctx, cancel := context.WithCancel(context.Background())
	pending := 0
	for ip, it := range n.byIP {
		base := &net.UDPAddr{IP: net.ParseIP(ip)}
		conn, err := n.ListenUDP("udp", base)
		if err != nil {
			continue
		}
		if native6(base.IP) || !n.server.hasTurn() {
			// A global v6 host candidate needs no NAT mapping. The browser starts
			// the authenticated check and Pion learns its peer-reflexive endpoint.
			muxes = append(muxes, ice.NewUDPMuxDefault(ice.UDPMuxParams{UDPConn: conn, Net: n}))
			continue
		}
		mux := ice.NewUniversalUDPMuxDefault(ice.UniversalUDPMuxParams{UDPConn: conn, Net: n, XORMappedAddrCacheTTL: 500 * time.Millisecond})
		muxes = append(muxes, mux)
		local := conn.LocalAddr().(*net.UDPAddr)
		pending++
		if approved != "" && it.Name == "en0" && local.IP.Equal(n.source) {
			gateways++
			pending++
			leases.Add(1)
			go func() {
				defer leases.Done()
				sent := false
				gatewayLease(ctx, it, local, approved, func(state string, addr *stun.XORMappedAddress) {
					if !sent {
						results <- result{mapping{local, addr}, true}
						sent = true
					}
					emit(msg{"event": "gateway-map", "state": state, "iface": it.Name})
				})
			}()
		}
		// Only contact the operator's STUN endpoint on the same socket as ICE.
		go func() {
			addr, err := mux.GetXORMappedAddrContext(ctx, target, 1350*time.Millisecond)
			if err != nil || addr == nil || addr.IP.To4() == nil || addr.Port < 1 || addr.Port > 65535 {
				addr = nil
			}
			results <- result{mapping{local, addr}, false}
			if !diagnostics || ctx.Err() != nil {
				return
			}
			report := msg{"event": "nat", "iface": it.Name, "mapping": "unknown", "primary": addr != nil, "secondary": false}
			if addr != nil {
				report["preserved"] = addr.Port == local.Port
				select {
				case <-ctx.Done():
					return
				case <-time.After(900 * time.Millisecond):
				}
				again, _ := mux.GetXORMappedAddrContext(ctx, target, 900*time.Millisecond)
				report["stability"] = behavior(addr, again)
			}
			if ctx.Err() == nil {
				emit(report)
			}
		}()
	}
	if len(muxes) == 0 {
		cancel()
		return nil, nil
	}
	return &directSockets{ice.NewMultiUDPMuxDefault(muxes...), cancel, &leases}, func() []mapping {
		var out []mapping
		var leased mapping
		finish := func() []mapping {
			if leased.external != nil {
				for _, m := range out {
					if m.local == leased.local && m.external.IP.Equal(leased.external.IP) {
						if m.external.Port != leased.external.Port {
							out = append(out, leased)
						}
						break
					}
				}
			}
			return out
		}
		var settle <-chan time.Time
		deadline := time.After(1400 * time.Millisecond)
		// Don't cut off IPv4 gathering merely because an IPv6 address exists.
		// If no v4 socket exists the pending loop below returns immediately.
		for range pending {
			select {
			case item := <-results:
				m := item.mapping
				if item.gateway {
					leased = m
					continue
				}
				if m.external == nil {
					continue
				}
				duplicate := false
				for _, prev := range out {
					if behavior(prev.external, m.external) == "same" {
						duplicate = true
						break
					}
				}
				if !duplicate {
					out = append(out, m)
				}
				if settle == nil {
					wait := 100 * time.Millisecond
					if gateways > 0 {
						wait = 950 * time.Millisecond
					}
					settle = time.After(wait)
				}
			case <-settle:
				return finish()
			case <-deadline:
				return finish()
			case <-ctx.Done():
				return out
			}
		}
		return finish()
	}
}

// Pion exposes the host mux but not its srflx gatherer in SettingEngine.
// Advertise only aliases of actual gathered host sockets, including PAT.
func addMappings(sdp string, mapped []mapping) string {
	var extra strings.Builder
	for i, m := range mapped {
		base := fmt.Sprintf(" %s %d typ host", m.local.IP, m.local.Port)
		if m.external.IP.Equal(m.local.IP) && m.external.Port == m.local.Port {
			continue
		}
		if !strings.Contains(sdp, base) || m.external.Port <= 0 || m.external.Port > 65535 {
			continue
		}
		fmt.Fprintf(&extra, "a=candidate:%d 1 udp %d %s %d typ srflx raddr %s rport %d\r\n", 90000+i, 1694498815-i, m.external.IP, m.external.Port, m.local.IP, m.local.Port)
	}
	if extra.Len() == 0 {
		return sdp
	}
	before, after, found := strings.Cut(sdp, "a=end-of-candidates")
	if !found {
		return sdp + extra.String()
	}
	return before + extra.String() + "a=end-of-candidates" + after
}

// Pion reports typed TURN allocation errors via its logger. Keep only the
// resource code. Never forward the log text, endpoints or credentials.
type relayQuota struct{ code atomic.Int32 }
type quotaLogger struct {
	logging.LeveledLogger
	quota *relayQuota
}

func (q *relayQuota) NewLogger(scope string) logging.LeveledLogger {
	return quotaLogger{logging.NewDefaultLeveledLoggerForScope(scope, logging.LogLevelDisabled, io.Discard), q}
}
func (l quotaLogger) Warnf(_ string, args ...any) {
	for _, arg := range args {
		err, ok := arg.(error)
		var te *stun.TurnError
		if ok && errors.As(err, &te) {
			code := int32(te.ErrorCodeAttr.Code)
			if code == 486 || code == 508 {
				l.quota.code.Store(code)
			}
		}
	}
}
