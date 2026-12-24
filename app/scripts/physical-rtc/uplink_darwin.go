package main

import (
	"io"
	"net"
	"os"
	"time"
)

// Raw transport for the two HTTPS origins on the configured server.
// TLS and all authentication remain in the caller. No caller-controlled targets.
func uplink(cfg *serverConfig, connect bool) {
	if cfg == nil {
		return
	}
	dst := cfg.uplink(connect)
	n, err := hardware(cfg)
	if err != nil {
		return
	}
	for ip, it := range n.byIP {
		if net.ParseIP(ip).To4() == nil {
			continue
		}
		dial := net.Dialer{LocalAddr: &net.TCPAddr{IP: net.ParseIP(ip)}, Control: bind(it.Index), Timeout: 1500 * time.Millisecond}
		conn, err := dial.Dial("tcp4", dst)
		if err != nil {
			continue
		}
		defer conn.Close()
		// The interface name is the only metadata on stderr. Stdout is TLS.
		_, _ = os.Stderr.WriteString(it.Name + "\n")
		go func() { _, _ = io.Copy(conn, os.Stdin); conn.Close() }()
		_, _ = io.Copy(os.Stdout, conn)
		return
	}
}
