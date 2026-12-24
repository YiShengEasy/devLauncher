package main

import (
	"fmt"
	"net/netip"
	"regexp"
	"strings"
)

// Set once at startup, before any handlers run. Only tests supply fixture defaults.
var hosts endpoints

type endpoints struct {
	connect, remote, turn string
	public, proxy         netip.Addr
}

var dnsLabel = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)

func readHosts(getenv func(string) string) (endpoints, error) {
	ip, err := netip.ParseAddr(getenv("PUBLIC_IP"))
	if err != nil || !ip.Is4() || !ip.IsGlobalUnicast() || ip.IsPrivate() {
		return endpoints{}, fmt.Errorf("PUBLIC_IP must be a public IPv4 address")
	}
	cfg := endpoints{
		connect: strings.ToLower(getenv("CONNECT_HOST")),
		remote:  strings.ToLower(getenv("REMOTE_HOST")),
		turn:    strings.ToLower(getenv("TURN_HOST")),
		public:  ip,
	}
	// Use port 8443 only for the API in IP mode. Never silently replace a
	// partially configured DNS deployment or accept a different IP by accident.
	address := ip.String()
	if cfg.connect == "" && cfg.remote == "" && cfg.turn == "" {
		cfg.connect, cfg.remote, cfg.turn = address+":8443", address, address
	}
	if cfg.connect != address+":8443" || cfg.remote != address || cfg.turn != address {
		for _, v := range []struct{ key, name string }{
			{"CONNECT_HOST", cfg.connect},
			{"REMOTE_HOST", cfg.remote},
			{"TURN_HOST", cfg.turn},
		} {
			if !validDNSName(v.name) {
				return endpoints{}, fmt.Errorf("%s must be a DNS hostname or part of a matching PUBLIC_IP configuration", v.key)
			}
		}
		if cfg.connect == cfg.remote {
			return endpoints{}, fmt.Errorf("CONNECT_HOST and REMOTE_HOST must use separate origins")
		}
	}
	if raw := getenv("TRUSTED_PROXY_IP"); raw != "" {
		cfg.proxy, err = netip.ParseAddr(raw)
		if err != nil || !(cfg.proxy.IsPrivate() || cfg.proxy.IsLoopback()) {
			return endpoints{}, fmt.Errorf("TRUSTED_PROXY_IP must be a single private or loopback address")
		}
	}
	return cfg, nil
}

func validDNSName(name string) bool {
	labels := strings.Split(name, ".")
	if len(name) > 253 || len(labels) < 2 || !strings.ContainsAny(labels[len(labels)-1], "abcdefghijklmnopqrstuvwxyz") {
		return false
	}
	for _, label := range labels {
		if !dnsLabel.MatchString(label) {
			return false
		}
	}
	return true
}

func (h endpoints) trustsProxy(host string) bool {
	addr, err := netip.ParseAddr(host)
	return err == nil && (addr.IsLoopback() || addr.Unmap() == h.proxy)
}

func (h endpoints) turnURLs() []string {
	return []string{
		"turn:" + h.public.String() + ":3478?transport=udp",
		"turn:" + h.public.String() + ":3478?transport=tcp",
		"turns:" + h.turn + ":5349?transport=tcp",
	}
}
