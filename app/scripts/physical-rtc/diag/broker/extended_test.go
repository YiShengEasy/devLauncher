package main

import (
	"github.com/pion/stun/v4"
	"net"
	"testing"
	"time"
)

func TestNegotiatedWindow(t *testing.T) {
	m := &endpoint{ip: net.ParseIP("192.0.2.10"), extended: true}
	p := &endpoint{ip: net.ParseIP("162.159.207.0")}
	if v, d := testParameters(m, p); v != "" || d != 34*time.Second {
		t.Fatal("legacy changed")
	}
	p.extended = true
	if v, d := testParameters(m, p); v != ",60,different" || d <= 70*time.Second {
		t.Fatal("cross-network")
	}
	p.ip = m.ip
	if v, _ := testParameters(m, p); v != ",60,same" {
		t.Fatal("same exit")
	}
}
func TestAuthenticatedBinding(t *testing.T) {
	key := make([]byte, 16)
	peer := &net.UDPAddr{IP: net.ParseIP("192.0.2.10"), Port: 4400}
	var id [12]byte
	copy(id[:], proof(key, "binding"))
	req := stun.MustBuild(stun.NewTransactionIDSetter(id), stun.BindingRequest)
	var m stun.Message
	var x stun.XORMappedAddress
	if stun.Decode(alternateBinding(req.Raw, key, peer), &m) != nil || m.TransactionID != id || m.Type != stun.BindingSuccess || x.GetFrom(&m) != nil || !peer.IP.Equal(x.IP) || peer.Port != x.Port {
		t.Fatal("unexpected mapping")
	}
	key[0]++
	if alternateBinding(req.Raw, key, peer) != nil || alternateBinding(nil, key, peer) != nil {
		t.Fatal("unpaired request")
	}
}
