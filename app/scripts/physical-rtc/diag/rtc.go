package diag

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"regexp"
	"strings"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/transport/v5"
	"github.com/pion/transport/v5/stdnet"
	"github.com/pion/webrtc/v4"
)

var errRTC = errors.New("rtc: no verified IPv4 path")
var rtcServers = [...]net.UDPAddr{
	{IP: net.IPv4(192, 0, 2, 10), Port: 3478},
	{IP: net.IPv4(162, 159, 207, 0), Port: 3478},
}

func rtcPublic(ip net.IP) bool {
	v := ip.To4()
	return v != nil && ip.IsGlobalUnicast() && !ip.IsPrivate() && v[0] != 0 && v[0] < 224 &&
		!(v[0] == 100 && v[1]&192 == 64) && !(v[0] == 192 && (v[1] == 0 || v[1] == 88 && v[2] == 99)) &&
		!(v[0] == 198 && (v[1]&254 == 18 || v[1] == 51 && v[2] == 100)) &&
		!(v[0] == 203 && v[1] == 0 && v[2] == 113)
}

// Use only the platform-verified interface. Android may disallow enumeration.
// ICE uses a single, already bound mux. No fallback packet sockets.
type rtcNet struct {
	stdnet.Net
	it *transport.Interface
}

func (n *rtcNet) Interfaces() ([]*transport.Interface, error) {
	return []*transport.Interface{n.it}, nil
}
func (*rtcNet) ListenUDP(string, *net.UDPAddr) (transport.UDPConn, error) { return nil, errRTC }
func (*rtcNet) ListenPacket(string, string) (net.PacketConn, error)       { return nil, errRTC }
func (*rtcNet) DialUDP(string, *net.UDPAddr, *net.UDPAddr) (transport.UDPConn, error) {
	return nil, errRTC
}
func (*rtcNet) Dial(string, string) (net.Conn, error) { return nil, errRTC }

// Restrict even peer-reflexive checks to the paired endpoint's observed IP.
// Do not embed *net.UDPConn: optimized addrport calls must not skip filtering.
type rtcSocket struct {
	net.PacketConn
	peer net.IP
}

func (s rtcSocket) allowed(addr net.Addr) bool {
	u, ok := addr.(*net.UDPAddr)
	if !ok || u.Port < 1024 || u.Port > 65535 || u.Zone != "" {
		return false
	}
	if u.IP.Equal(s.peer) {
		return true
	}
	for _, a := range rtcServers {
		if u.Port == a.Port && u.IP.Equal(a.IP) {
			return true
		}
	}
	return false
}
func (s rtcSocket) WriteTo(p []byte, a net.Addr) (int, error) {
	if !s.allowed(a) {
		return 0, errRTC
	}
	return s.PacketConn.WriteTo(p, a)
}
func (s rtcSocket) ReadFrom(p []byte) (int, net.Addr, error) {
	for {
		n, a, e := s.PacketConn.ReadFrom(p)
		if e != nil || s.allowed(a) {
			return n, a, e
		}
	}
}

func RunRTC(ctx context.Context, b Bind, l Link) error {
	l.stage("rtc", "正在绑定物理网卡")
	if b.Control == nil || b.Interface == "" || b.IP.To4() == nil || !b.IP.IsGlobalUnicast() ||
		len(l.Key) != 32 || !rtcPublic(l.PeerIP) || l.Start.IsZero() {
		return errRTC
	}
	cfg := net.ListenConfig{Control: b.Control}
	s, err := cfg.ListenPacket(ctx, "udp4", net.JoinHostPort(b.IP.String(), "0"))
	if err != nil {
		return errRTC
	}
	defer s.Close()
	return rtcSession(ctx, b, l, s, rtcDiscover)
}

type rtcEndpoint struct {
	IP   string
	Port int
}

func rtcDiscover(ctx context.Context, m *ice.UniversalUDPMuxDefault) []rtcEndpoint {
	found := make(chan rtcEndpoint, len(rtcServers))
	for _, a := range rtcServers {
		go func() {
			x, e := m.GetXORMappedAddrContext(ctx, &a, 1700*time.Millisecond)
			if e == nil && x != nil && rtcPublic(x.IP) && x.Port >= 1024 && x.Port <= 65535 {
				found <- rtcEndpoint{x.IP.String(), x.Port}
			} else {
				found <- rtcEndpoint{}
			}
		}()
	}
	var result []rtcEndpoint
	for range rtcServers {
		x := <-found
		if x.Port != 0 && (len(result) == 0 || x != result[0]) {
			result = append(result, x)
		}
	}
	return result
}

// Only transfer authenticated SDP fields, never accept a raw candidate,
// hostname, arbitrary media section or a local address from the peer.
type rtcSignal struct {
	Offer                   bool
	Ufrag, Pwd, Fingerprint string
	Mapped                  []rtcEndpoint
	Tag                     string
}

func (v rtcSignal) tag(key []byte) string {
	v.Tag = ""
	raw, _ := json.Marshal(v)
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte("rtc-v1\x00"))
	mac.Write(raw)
	return hex.EncodeToString(mac.Sum(nil))
}

var rtcCredential = regexp.MustCompile("^[a-zA-Z0-9+/]{4,256}$")
var rtcFingerprint = regexp.MustCompile("^(?:[A-Fa-f0-9]{2}:){31}[A-Fa-f0-9]{2}$")

func rtcLocal(l Link, sdp string, mapped []rtcEndpoint) (string, error) {
	v := rtcSignal{Offer: l.Phone, Mapped: mapped}
	for _, line := range strings.Split(sdp, "\r\n") {
		if value, ok := strings.CutPrefix(line, "a=ice-ufrag:"); ok {
			v.Ufrag = value
		}
		if value, ok := strings.CutPrefix(line, "a=ice-pwd:"); ok {
			v.Pwd = value
		}
		if value, ok := strings.CutPrefix(line, "a=fingerprint:sha-256 "); ok {
			v.Fingerprint = value
		}
	}
	if v.Ufrag == "" || v.Pwd == "" || v.Fingerprint == "" || len(mapped) == 0 {
		return "", errRTC
	}
	v.Tag = v.tag(l.Key)
	raw, err := json.Marshal(v)
	return string(raw), err
}

type rtcDescription struct {
	webrtc.SessionDescription
	candidates []webrtc.ICECandidateInit
}

func rtcRemote(l Link, raw string) (rtcDescription, error) {
	var out rtcDescription
	var v rtcSignal
	if len(raw) > 1800 || json.Unmarshal([]byte(raw), &v) != nil || v.Offer == l.Phone ||
		!hmac.Equal([]byte(v.Tag), []byte(v.tag(l.Key))) || !rtcCredential.MatchString(v.Ufrag) ||
		!rtcCredential.MatchString(v.Pwd) || len(v.Pwd) < 22 || !rtcFingerprint.MatchString(v.Fingerprint) ||
		len(v.Mapped) < 1 || len(v.Mapped) > 2 {
		return out, errRTC
	}
	setup := "actpass"
	out.Type = webrtc.SDPTypeOffer
	if !v.Offer {
		setup = "active"
		out.Type = webrtc.SDPTypeAnswer
	}
	lines := []string{"v=0", "o=- 1 2 IN IP4 0.0.0.0", "s=-", "t=0 0", "a=group:BUNDLE 0",
		"m=application 9 UDP/DTLS/SCTP webrtc-datachannel", "c=IN IP4 0.0.0.0", "a=mid:0",
		"a=ice-ufrag:" + v.Ufrag, "a=ice-pwd:" + v.Pwd, "a=fingerprint:sha-256 " + v.Fingerprint,
		"a=setup:" + setup, "a=sctp-port:5000", "a=max-message-size:4096"}
	for i, x := range v.Mapped {
		if x.IP != l.PeerIP.String() || x.Port < 1024 || x.Port > 65535 {
			continue
		}
		out.candidates = append(out.candidates, webrtc.ICECandidateInit{Candidate: fmt.Sprintf("candidate:%d 1 udp %d %s %d typ srflx raddr 0.0.0.0 rport 0", i+1, 1694498815-i, l.PeerIP, x.Port)})
	}
	if len(out.candidates) == 0 {
		return out, errRTC
	}
	out.SDP = strings.Join(append(lines, "a=ice-options:trickle", ""), "\r\n")
	return out, nil
}

func rtcSession(ctx context.Context, b Bind, l Link, s net.PacketConn, discover func(context.Context, *ice.UniversalUDPMuxDefault) []rtcEndpoint) error {
	it := transport.NewInterface(net.Interface{Name: b.Interface, Flags: net.FlagUp})
	it.AddAddress(&net.IPNet{IP: b.IP, Mask: net.CIDRMask(32, 32)})
	n := &rtcNet{it: it}
	mux := ice.NewUniversalUDPMuxDefault(ice.UniversalUDPMuxParams{Net: n, UDPConn: rtcSocket{s, l.PeerIP}})
	defer mux.Close()
	var se webrtc.SettingEngine
	se.SetNet(n)
	se.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	se.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	se.SetICEUDPMux(mux)
	se.SetIncludeLoopbackCandidate(b.IP.IsLoopback())
	se.SetICEMaxBindingRequests(24)
	se.SetSCTPMaxMessageSize(4096)
	if err := se.SetAnsweringDTLSRole(webrtc.DTLSRoleClient); err != nil {
		return errRTC
	}
	pc, err := webrtc.NewAPI(webrtc.WithSettingEngine(se)).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		return errRTC
	}
	defer pc.Close()
	yes, no, id, retries := true, false, uint16(2), uint16(0)
	dc, err := pc.CreateDataChannel("diagnostic", &webrtc.DataChannelInit{Negotiated: &yes, ID: &id, Ordered: &no, MaxRetransmits: &retries})
	if err != nil {
		return errRTC
	}
	in := make(chan string, 8)
	dc.OnMessage(func(m webrtc.DataChannelMessage) {
		if len(m.Data) == 17 || len(m.Data) == channelSize {
			select {
			case in <- string(m.Data):
			default:
			}
		}
	})
	// Never leave the other side waiting for the whole sampling period if
	// either device cannot gather usable public IPv4 candidates.
	setup, cancel := context.WithDeadline(ctx, l.Start.Add(2*time.Second))
	defer cancel()
	l.stage("rtc", "正在查询映射")
	mapped := discover(setup, mux)
	if len(mapped) == 0 {
		l.stage("rtc", "未取得映射")
		return errRTC
	}
	var candidates []webrtc.ICECandidateInit
	receive := func() error {
		l.stage("rtc", "等待对端协商")
		raw, e := l.Receive(setup, "rtc")
		if e != nil {
			return e
		}
		l.stage("rtc", "校验对端候选")
		sd, e := rtcRemote(l, raw)
		if e != nil {
			return e
		}
		candidates = sd.candidates
		return pc.SetRemoteDescription(sd.SessionDescription)
	}
	if !l.Phone && receive() != nil {
		return errRTC
	}
	l.stage("rtc", "准备本端协商")
	var sd webrtc.SessionDescription
	if l.Phone {
		sd, err = pc.CreateOffer(nil)
	} else {
		sd, err = pc.CreateAnswer(nil)
	}
	if err != nil {
		return errRTC
	}
	done := webrtc.GatheringCompletePromise(pc)
	if pc.SetLocalDescription(sd) != nil {
		return errRTC
	}
	select {
	case <-setup.Done():
		return setup.Err()
	case <-done:
	}
	raw, err := rtcLocal(l, pc.LocalDescription().SDP, mapped)
	if err != nil || l.Send("rtc", raw) != nil {
		return errRTC
	}
	if l.Phone && receive() != nil {
		return errRTC
	}
	cancel()
	// Install credentials before the coordinated check window, then release
	// the verified candidates on both peers at the agreed monotonic start.
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(time.Until(l.Start)):
	}
	l.stage("rtc", "添加候选地址")
	for _, c := range candidates {
		if pc.AddICECandidate(c) != nil {
			return errRTC
		}
	}
	defer l.channel.attach("rtc", func(w string) error { return dc.Send([]byte(w)) })()
	l.stage("rtc", "等待 ICE 连通")
	t := time.NewTicker(400 * time.Millisecond)
	defer t.Stop()
	pending := map[string]time.Time{}
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-t.C:
			if dc.ReadyState() != webrtc.DataChannelStateOpen {
				switch pc.ICEConnectionState() {
				case webrtc.ICEConnectionStateConnected, webrtc.ICEConnectionStateCompleted:
					l.stage("rtc", "等待数据通道")
				case webrtc.ICEConnectionStateFailed, webrtc.ICEConnectionStateDisconnected:
					l.stage("rtc", "ICE 未连通")
				}
				continue
			}
			l.stage("rtc", "等待有效回声")
			for k, sent := range pending {
				if time.Since(sent) > 3*time.Second {
					delete(pending, k)
				}
			}
			var challenge [16]byte
			if _, err := rand.Read(challenge[:]); err != nil {
				return errRTC
			}
			nonce := string(challenge[:])
			pending[nonce] = time.Now()
			if dc.Send([]byte("q"+nonce)) != nil {
				return errRTC
			}
		case msg := <-in:
			if len(msg) == channelSize {
				if l.channel != nil {
					if reply := l.channel.receive("rtc", msg, l.sent(), time.Now()); reply != "" {
						if dc.Send([]byte(reply)) != nil {
							return errRTC
						}
					}
				}
				continue
			}
			if msg[0] == 'q' {
				if dc.Send([]byte("r"+msg[1:])) != nil {
					return errRTC
				}
			} else if sent, ok := pending[msg[1:]]; ok && msg[0] == 'r' {
				delete(pending, msg[1:])
				if d := time.Since(sent); d > 0 && d < 3*time.Second {
					l.Sample("rtc", d)
				}
			}
		}
	}
}
