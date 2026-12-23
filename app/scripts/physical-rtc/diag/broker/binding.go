package main

import (
	"crypto/hmac"
	"net"

	"github.com/pion/stun/v4"
)

// Only answer an empty binding request using the exact one-time transaction
// agreed over TLS. The caller also checks the paired source IP and limits replies.
func alternateBinding(buf, key []byte, src *net.UDPAddr) []byte {
	var req stun.Message
	if len(buf) != 20 || stun.Decode(buf, &req) != nil || req.Type != stun.BindingRequest ||
		!hmac.Equal(req.TransactionID[:], proof(key, "binding")[:12]) {
		return nil
	}
	res, err := stun.Build(stun.NewTransactionIDSetter(req.TransactionID), stun.BindingSuccess,
		&stun.XORMappedAddress{IP: src.IP, Port: src.Port})
	if err != nil {
		return nil
	}
	return res.Raw
}
