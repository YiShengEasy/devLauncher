package main

import (
	"io"
	"net"
	"os"
	"time"
)

// Raw transport for the two HTTPS origins on the same fixed Aliyun host.
// TLS and all authentication remain in Node. No caller-controlled targets.
func uplink() {
	n, err := hardware()
	if err != nil {
		return
	}
	for ip, it := range n.byIP {
		if net.ParseIP(ip).To4() == nil {
			continue
		}
		dial := net.Dialer{LocalAddr: &net.TCPAddr{IP: net.ParseIP(ip)}, Control: bind(it.Index), Timeout: 1500 * time.Millisecond}
		conn, err := dial.Dial("tcp4", "192.0.2.10:443")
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
