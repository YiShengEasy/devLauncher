package main

import (
	"fmt"
	"net"
	"net/http"
	"os"
	"strconv"

	"github.com/skip2/go-qrcode"
)

func proxyMode() bool { return os.Getenv("DL_PROXY") == "1" }

// Keep the TLS name and the browser authority separate. TURN uses the name
// alone, while discovery, WebSockets and Origin checks use the authority.
func publicAuthority(name string) (string, error) {
	port := os.Getenv("DL_PUBLIC_PORT")
	if port == "" || port == "443" {
		return name, nil
	}
	n, err := strconv.ParseUint(port, 10, 16)
	if err != nil || n == 0 || strconv.FormatUint(n, 10) != port {
		return "", fmt.Errorf("invalid DL_PUBLIC_PORT")
	}
	return net.JoinHostPort(name, port), nil
}

func forwardedHTTPS(r *http.Request) bool {
	if !proxyMode() || len(r.Header.Values("X-Forwarded-Proto")) != 1 || r.Header.Get("X-Forwarded-Proto") != "https" {
		return false
	}
	peer, _, err := net.SplitHostPort(r.RemoteAddr)
	ip := net.ParseIP(peer)
	return err == nil && (ip.IsPrivate() || ip.IsLoopback())
}

func secureRequest(r *http.Request) bool {
	if proxyMode() {
		return forwardedHTTPS(r)
	}
	return r.TLS != nil
}

func serverQR(origin string) http.HandlerFunc {
	// Only the public URL is encoded. Never put an invite, session or key here.
	png, err := qrcode.Encode(origin, qrcode.Medium, 384)
	return func(w http.ResponseWriter, r *http.Request) {
		if err != nil {
			w.WriteHeader(500)
			return
		}
		w.Header().Set("Content-Type", "image/png")
		w.Write(png)
	}
}
