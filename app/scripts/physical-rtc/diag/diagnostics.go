package diag

import (
	"encoding/json"
	"net"
	"time"
)

// Only classifications and counters cross the reporting boundary.
type Diagnostics struct {
	Network          string `json:"network,omitempty"`
	LAN              string `json:"lan,omitempty"`
	Gateway          string `json:"gateway,omitempty"`
	PublicIn         int    `json:"udpPublicIn"`
	LocalIn          int    `json:"udpLanIn"`
	PublicEcho       int    `json:"udpPublicEcho"`
	LocalEcho        int    `json:"udpLanEcho"`
	UnexpectedSource int    `json:"udpOtherSource,omitempty"`
	Mapping          string `json:"mappingCheck,omitempty"`
	TCPReason        string `json:"tcpReason,omitempty"`
	TCPMS            int64  `json:"tcpMs,omitempty"`
}

func validGateway(v string) bool {
	switch v {
	case "unavailable", "verified", "mismatch", "unknown", "nonpublic":
		return true
	}
	return false
}
func safePhone(d Diagnostics) Diagnostics {
	var out Diagnostics
	switch d.Network {
	case "wifi", "cellular":
		out.Network = d.Network
	}
	switch d.LAN {
	case "different", "offlink", "checking", "verified", "unverified", "unknown":
		out.LAN = d.LAN
	}
	switch d.Mapping {
	case "same", "changed", "drift", "unknown":
		out.Mapping = d.Mapping
	}
	switch d.TCPReason {
	case "connected", "refused", "reset", "timeout", "unreachable", "in_use", "no_address", "denied", "source_changed", "cancelled", "other":
		out.TCPReason = d.TCPReason
		out.TCPMS = min(100000, max(0, d.TCPMS))
	}
	out.PublicIn = min(4096, max(0, d.PublicIn))
	out.LocalIn = min(4096, max(0, d.LocalIn))
	out.PublicEcho = min(out.PublicIn, max(0, d.PublicEcho))
	out.LocalEcho = min(out.LocalIn, max(0, d.LocalEcho))
	out.UnexpectedSource = min(4096, max(0, d.UnexpectedSource))
	return out
}
func phoneReport(r Report, extended bool) []byte {
	wire := Report{Channel: r.Channel, Stages: r.Stages, Sent: r.Sent, In: r.In, Skew: r.Skew, Routes: r.Routes, Best: r.Best, Remaining: r.Remaining}
	if extended {
		wire.Diagnostics = safePhone(r.Diagnostics)
	}
	body, _ := json.Marshal(wire)
	if !extended {
		// A 3.0 broker rejects reports above 900 bytes.
		var old map[string]json.RawMessage
		if json.Unmarshal(body, &old) != nil {
			return nil
		}
		for _, k := range []string{"udpPublicIn", "udpPublicEcho", "udpLanIn", "udpLanEcho"} {
			delete(old, k)
		}
		body, _ = json.Marshal(old)
	}
	return body
}
func (m *metrics) configure(l *Link, b Bind) {
	m.report.LAN = "unknown"
	if l.extended {
		m.report.Gateway = "unknown"
		m.report.LAN = "different"
		if l.sameExit {
			m.report.LAN = "offlink"
			if (l.Phone && b.Network == "wifi" || !l.Phone && b.Network == "physical") && usableHost(b.IP, b.Prefix) {
				l.local = b.IP.To4()
				l.prefix = b.Prefix
			}
		}
	}
	l.detail = func(k, v string) {
		m.Lock()
		defer m.Unlock()
		switch k {
		case "lan":
			m.report.LAN = v
		case "gateway":
			m.report.Gateway = v
		case "mapping":
			m.report.Mapping = v
		}
	}
	l.observed = func(path string, echo bool) {
		m.Lock()
		defer m.Unlock()
		switch path {
		case "lan":
			m.report.LocalIn++
			if echo {
				m.report.LocalEcho++
				m.report.LAN = "verified"
			}
		case "udp":
			m.report.PublicIn++
			if echo {
				m.report.PublicEcho++
			}
		case "other":
			m.report.UnexpectedSource++
		}
	}
	l.tcpDetail = func(reason string, elapsed time.Duration) {
		m.Lock()
		m.report.TCPReason = reason
		m.report.TCPMS = elapsed.Milliseconds()
		m.Unlock()
	}
}

func usableHost(ip net.IP, prefix int) bool {
	v := ip.To4()
	if v == nil || !v.IsPrivate() || prefix < 8 || prefix > 30 {
		return false
	}
	mask := net.CIDRMask(prefix, 32)
	network, broadcast := true, true
	for i, b := range v {
		network = network && b & ^mask[i] == 0
		broadcast = broadcast && b|mask[i] == 255
	}
	return !network && !broadcast
}

// Both ends must have advertised on-link host addresses and the paired broker
// must have observed the same public exit. This is a candidate, never proof.
func (l Link) onLink(ip net.IP, prefix int) bool {
	if !l.extended || !l.sameExit || l.local.Equal(ip) {
		return false
	}
	for _, bits := range []int{prefix, l.prefix} {
		if !usableHost(ip, bits) || !usableHost(l.local, bits) {
			return false
		}
		mask := net.CIDRMask(bits, 32)
		if !ip.Mask(mask).Equal(l.local.Mask(mask)) {
			return false
		}
	}
	return true
}
