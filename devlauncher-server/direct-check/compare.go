package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"log"
	"net"
	"strconv"
	"strings"
	"time"
)

// Use only the two verified UDP ports. The TURN pool also contains
// them, so bind exclusively for the bounded check and never enable reuse.
// If already allocated, report unavailable instead of testing a filtered port.
func comparisonSocket(role string) (*net.UDPConn, error) {
	port := 49259
	if role == "phone" {
		port = 49258
	}
	return net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4zero, Port: port})
}

// Only the authenticated client can request a comparison. Reject an address
// mismatch before sending anything. No open echo listener or arbitrary payload.
func comparison(p *endpoint, data string) {
	fail := func(msg string) { _ = p.send("comparison", msg) }
	address, challenge, ok := strings.Cut(data, ",")
	host, port, err := net.SplitHostPort(address)
	n, numErr := strconv.Atoi(port)
	key, kerr := hex.DecodeString(challenge)
	if !ok || err != nil || numErr != nil || kerr != nil || len(key) != 16 || n < 1024 || n > 65535 || !p.ip.Equal(net.ParseIP(host)) {
		fail("mismatch")
		return
	}
	c, err := comparisonSocket(p.role)
	if err != nil {
		fail("failed")
		return
	}
	defer c.Close()
	local := c.LocalAddr().(*net.UDPAddr).Port
	// The first three writes must precede disclosing the temporary source port.
	// The second phase echoes only a proof for this exact one-time challenge.
	c.SetDeadline(time.Now().Add(2300 * time.Millisecond))
	// Only aggregate counts. Do not record endpoint addresses, ports or proofs.
	cold, received, verified, replies, changed := 0, 0, 0, 0, 0
	defer func() {
		log.Printf("comparison side=%s sent=%d received=%d verified=%d replies=%d remapped=%d", p.role, cold, received, verified, replies, changed)
	}()
	dest := &net.UDPAddr{IP: p.ip, Port: n}
	for i := 0; i < 3; i++ {
		if _, e := c.WriteToUDP(proof(key, "cold"), dest); e != nil {
			fail("failed")
			return
		}
		cold++
		if i < 2 {
			time.Sleep(90 * time.Millisecond)
		}
	}
	if p.send("comparison", strconv.Itoa(local)) != nil {
		return
	}
	var buffer [96]byte
	bindings := 0
	for replies < 3 || p.extended && bindings < 2 {
		size, src, e := c.ReadFromUDP(buffer[:])
		if e != nil {
			return
		}
		if !src.IP.Equal(p.ip) || src.Port < 1024 {
			continue
		}
		received++
		if p.extended && bindings < 2 {
			if resp := alternateBinding(buffer[:size], key, src); resp != nil {
				if _, e = c.WriteToUDP(resp, src); e != nil {
					return
				}
				bindings++
				if bindings == 2 {
					return
				}
				continue
			}
		}
		if replies >= 3 || !hmac.Equal(buffer[:size], proof(key, "request")) {
			continue
		}
		verified++
		label := "same"
		if src.Port != dest.Port {
			changed++
			label = "changed"
		}
		if _, e = c.WriteToUDP(proof(key, label), src); e != nil {
			return
		}
		replies++
	}
}
func proof(k []byte, label string) []byte {
	h := hmac.New(sha256.New, k)
	h.Write([]byte("DL-filter-v2/" + label))
	return h.Sum(nil)
}
