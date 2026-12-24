// Private stdin/stdout protocol with the local gateway. No control listener,
// command-line credentials, persisted signaling data or raw diagnostic output.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"net"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"
)

type msg map[string]any

var output = json.NewEncoder(os.Stdout)
var lock sync.Mutex

func emit(m msg) {
	lock.Lock()
	defer lock.Unlock()
	if output.Encode(m) != nil {
		os.Exit(1)
	}
}

type command struct {
	Gateway                                             string
	Candidate                                           string
	SDP                                                 string
	P2P, Split, Media, Text, Stats, Checks, Diagnostics bool
	URL, Username, Credential                           string
	Data                                                []byte
}

func attach(dc *webrtc.DataChannel, media bool) {
	// Pion may invoke the first message and OnOpen on separate goroutines.
	// Publish the open event before delivering even a zero-delay first ping.
	if media {
		dc.SetBufferedAmountLowThreshold(16 * 1024)
	}
	opened := sync.OnceFunc(func() { emit(msg{"event": "open", "media": media}) })
	dc.OnOpen(opened)
	dc.OnClose(func() { emit(msg{"event": "close"}) })
	dc.OnError(func(error) { emit(msg{"event": "close"}) })
	dc.OnBufferedAmountLow(func() { emit(msg{"event": "drain", "media": media, "buffer": dc.BufferedAmount()}) })
	dc.OnMessage(func(m webrtc.DataChannelMessage) {
		if media || len(m.Data) > 65536 {
			emit(msg{"event": "close"})
			return
		}
		opened()
		emit(msg{"event": "message", "text": m.IsString, "data": m.Data})
	})
}

// Selected-pair stats omit the outgoing request count and exclude
// unsuccessful checks. Collect candidate-pair counters during negotiation.
func checks(pc *webrtc.PeerConnection) {
	report := pc.GetStats()
	for _, row := range report {
		pair, ok := row.(webrtc.ICECandidatePairStats)
		if !ok {
			continue
		}
		local, _ := report[pair.LocalCandidateID].(webrtc.ICECandidateStats)
		remote, _ := report[pair.RemoteCandidateID].(webrtc.ICECandidateStats)
		emit(msg{"event": "checks", "local": local.CandidateType.String(), "remote": remote.CandidateType.String(),
			"ipv6": native6(net.ParseIP(local.IP)), "requests": pair.RequestsSent, "responses": pair.ResponsesReceived, "inbound": pair.RequestsReceived})
	}
}

func stats(pc *webrtc.PeerConnection) {
	iceTransport := pc.SCTP().Transport().ICETransport()
	pair, err := iceTransport.GetSelectedCandidatePair()
	s, ok := iceTransport.GetSelectedCandidatePairStats()
	if err != nil || pair == nil || !ok {
		return
	}
	emit(msg{"event": "stats", "local": pair.Local.Typ.String(), "remote": pair.Remote.Typ.String(),
		"ipv6": native6(net.ParseIP(pair.Local.Address)), "protocol": pair.Local.Protocol.String(), "iceMs": s.CurrentRoundTripTime * 1000,
		"txBytes": s.BytesSent, "rxBytes": s.BytesReceived, "responses": s.ResponsesReceived})
}

// The authenticated gateway creates the line from the verified TLS source.
func validLate(line string) bool {
	if len(line) > 180 || !strings.HasPrefix(line, "candidate:") || strings.ContainsAny(line, "\r\n") {
		return false
	}
	c, err := ice.UnmarshalCandidate(strings.TrimPrefix(line, "candidate:"))
	if err != nil || c.Component() != 1 || c.NetworkType() != ice.NetworkTypeUDP4 || c.Type() != ice.CandidateTypeServerReflexive || c.Port() < 1024 || c.Port() > 65535 {
		return false
	}
	ip := net.ParseIP(c.Address())
	return publicEndpoint(ip)
}

func main() {
	cfg := loadServer()
	if len(os.Args) > 1 && os.Args[1] == "--uplink" {
		if len(os.Args) == 2 {
			uplink(cfg, false)
		} else if len(os.Args) == 3 && os.Args[2] == "connect" {
			uplink(cfg, true)
		}
		return
	}
	if len(os.Args) == 2 && os.Args[1] == "--gateway-id" {
		if cfg == nil {
			os.Exit(1)
		}
		n, err := hardware(cfg)
		if err != nil {
			os.Exit(1)
		}
		id := gatewayID(context.Background(), n.primary, n.source)
		if id == "" {
			os.Exit(1)
		}
		os.Stdout.WriteString(id)
		return
	}
	if len(os.Args) != 1 {
		return
	}
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(make([]byte, 32768), 256*1024)
	var q command
	if !in.Scan() || json.Unmarshal(in.Bytes(), &q) != nil {
		return
	}
	if !cfg.permits(q) {
		return
	}
	network, err := hardware(cfg)
	if err != nil {
		return
	}
	var engine webrtc.SettingEngine
	engine.SetNet(network)
	engine.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	engine.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	engine.SetInterfaceFilter(func(name string) bool {
		for _, it := range network.byIP {
			if it.Name == name {
				return true
			}
		}
		return false
	})
	engine.SetIPFilter(func(ip net.IP) bool { _, ok := network.byIP[ip.String()]; return ok })
	engine.SetSTUNGatherTimeout(1600 * time.Millisecond)
	engine.SetICETimeouts(4*time.Second, 12*time.Second, time.Second)
	engine.SetSCTPMaxMessageSize(65536)
	config := webrtc.Configuration{}
	var mappings func() []mapping
	var quota relayQuota
	if q.URL != "" {
		engine.LoggerFactory = &quota
		engine.SetIPFilter(func(ip net.IP) bool { return ip.Equal(network.source) })
		config.ICETransportPolicy = webrtc.ICETransportPolicyRelay
		config.ICEServers = []webrtc.ICEServer{{URLs: []string{q.URL}, Username: q.Username, Credential: q.Credential}}
	} else if q.P2P {
		// The first checks can precede delivery of our SDP to the browser.
		// Cover the phone's 4.5s handshake window without opening new ports.
		engine.SetICEMaxBindingRequests(22)
		engine.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4, webrtc.NetworkTypeUDP6})
		mux, mapped := network.directMux(q.Diagnostics, q.Gateway)
		if mux == nil {
			return
		}
		defer mux.Close()
		mappings = mapped
		engine.SetICEUDPMux(mux)
	}
	pc, err := webrtc.NewAPI(webrtc.WithSettingEngine(engine)).NewPeerConnection(config)
	if err != nil {
		return
	}
	// Wait for the TURN allocation close (Refresh with zero lifetime)
	// before the per-peer process exits. Node bounds shutdown separately.
	if q.URL != "" {
		defer pc.GracefulClose()
	} else {
		defer pc.Close()
	}
	var ctrl atomic.Pointer[webrtc.DataChannel]
	var frames *webrtc.DataChannel
	if q.Split {
		negotiated := true
		id := uint16(10)
		frames, err = pc.CreateDataChannel("dl-frames", &webrtc.DataChannelInit{Negotiated: &negotiated, ID: &id})
		if err != nil {
			return
		}
		attach(frames, true)
	}
	pc.OnDataChannel(func(dc *webrtc.DataChannel) {
		if dc.Label() != "devlauncher" || !dc.Ordered() || dc.MaxRetransmits() != nil || dc.MaxPacketLifeTime() != nil || !ctrl.CompareAndSwap(nil, dc) {
			emit(msg{"event": "close"})
			return
		}
		attach(dc, false)
	})
	pc.OnConnectionStateChange(func(s webrtc.PeerConnectionState) { emit(msg{"event": "state", "state": s.String()}) })
	if pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: q.SDP}) != nil {
		return
	}
	answer, err := pc.CreateAnswer(nil)
	if err != nil {
		return
	}
	complete := webrtc.GatheringCompletePromise(pc)
	first := make(chan struct{}, 1)
	pc.OnICECandidate(func(c *webrtc.ICECandidate) {
		if c != nil && (c.Typ == webrtc.ICECandidateTypeRelay || c.Typ == webrtc.ICECandidateTypeSrflx) {
			select {
			case first <- struct{}{}:
			default:
			}
		}
	})
	if pc.SetLocalDescription(answer) != nil {
		return
	}
	select {
	case <-complete:
	case <-first:
		select {
		case <-complete:
		case <-time.After(35 * time.Millisecond):
		}
	case <-time.After(1800 * time.Millisecond):
	}
	sdp := pc.LocalDescription().SDP
	if mappings != nil {
		sdp = addMappings(sdp, mappings())
	}
	emit(msg{"event": "answer", "sdp": sdp, "errorCode": quota.code.Load()})
	late := 0
	for in.Scan() {
		var m command
		if json.Unmarshal(in.Bytes(), &m) != nil {
			return
		}
		if m.Candidate != "" {
			if q.P2P && q.URL == "" && late < 2 && validLate(m.Candidate) {
				late++
				if err := pc.AddICECandidate(webrtc.ICECandidateInit{Candidate: m.Candidate}); err != nil {
					emit(msg{"event": "late-failed"})
				}
			}
			continue
		}
		if m.Checks {
			checks(pc)
			continue
		}
		if m.Stats {
			stats(pc)
			continue
		}
		dc := ctrl.Load()
		if m.Media {
			dc = frames
		}
		if dc == nil || len(m.Data) > 65536 || dc.BufferedAmount() > 16<<20 {
			return
		}
		if m.Text {
			err = dc.SendText(string(m.Data))
		} else {
			err = dc.Send(m.Data)
		}
		if err != nil {
			return
		}
		emit(msg{"event": "sent", "media": m.Media, "size": len(m.Data), "buffer": dc.BufferedAmount()})
	}
}
