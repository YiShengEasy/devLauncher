package main

import (
	"fmt"
	"github.com/pion/stun/v4"
	"net"
	"os"
	"strings"
	"testing"
	"time"
)

func TestAdvertiseOnlyGatheredSockets(t *testing.T) {
	sdp := "a=candidate:1 1 udp 100 10.0.0.1 50001 typ host\r\na=end-of-candidates\r\n"
	m := mapping{&net.UDPAddr{IP: net.ParseIP("10.0.0.1"), Port: 50002}, &stun.XORMappedAddress{IP: net.ParseIP("192.0.2.1"), Port: 61234}}
	if addMappings(sdp, []mapping{m}) != sdp {
		t.Fatal("unmatched base")
	}
	m.local.Port = 50001
	if !strings.Contains(addMappings(sdp, []mapping{m}), "192.0.2.1 61234 typ srflx raddr 10.0.0.1 rport 50001\r\na=end-of-candidates") {
		t.Fatal("missing mapping")
	}
}
func TestTurnQuota(t *testing.T) {
	var q relayQuota
	log := q.NewLogger("ice")
	for _, code := range []int{401, 486, 508} {
		var err error = &stun.TurnError{ErrorCodeAttr: stun.ErrorCodeAttribute{Code: stun.ErrorCode(code)}}
		log.Warnf("%s", fmt.Errorf("allocate: %w", err))
		if code == 401 {
			code = 0
		}
		if int(q.code.Load()) != code {
			t.Fatal("wrong allocation outcome")
		}
	}
}

func TestMappingBehavior(t *testing.T) {
	a := &stun.XORMappedAddress{IP: net.IPv4(192, 0, 2, 1), Port: 45678}
	b := *a
	if behavior(a, nil) != "unknown" || behavior(a, &b) != "same" {
		t.Fatal("missing or duplicate")
	}
	b.Port++
	if behavior(a, &b) != "different-port" {
		t.Fatal("port")
	}
	b.IP = net.IPv4(192, 0, 2, 2)
	if behavior(a, &b) != "different-ip" {
		t.Fatal("ip")
	}
}

func TestLiveMapping(t *testing.T) {
	if os.Getenv("DL_STUN_CHECK") != "1" {
		t.Skip("optional hardware-bound STUN check")
	}
	n, err := hardware(loadServer())
	if err != nil {
		t.Fatal(err)
	}
	mux, collect := n.directMux(true, "")
	if mux == nil {
		t.Fatal("no physical mux")
	}
	defer mux.Close()
	result := collect()
	t.Log("distinct mappings in initial answer", len(result))
	time.Sleep(3400 * time.Millisecond)
	if len(result) == 0 {
		t.Fatal("no reflexive address")
	}
}
