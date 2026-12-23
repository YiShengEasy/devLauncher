package diag

import (
	"context"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"

	"net"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

type Route struct {
	N  int     `json:"n"`
	MS float64 `json:"ms"`
}

var routeNames = [...]string{"lan", "udp", "rtc", "tcp", "relay"}

type Report struct {
	Diagnostics
	Channel   *ChannelReport `json:"link,omitempty"`
	alive     map[string]bool
	Stages    map[string]string `json:"stages,omitempty"`
	Side      string            `json:"side,omitempty"`
	Status    string            `json:"status,omitempty"`
	Token     string            `json:"token,omitempty"`
	Error     string            `json:"error,omitempty"`
	Unpair    bool              `json:"unpair,omitempty"`
	Best      string            `json:"best"`
	Routes    map[string]Route  `json:"routes"`
	Phone     string            `json:"phone"`
	Mac       string            `json:"mac"`
	Remaining int               `json:"remaining"`
	Sent      int               `json:"sent"`
	In        int               `json:"in"`
	Skew      int64             `json:"startOffsetMs"`
}
type frame struct{ Kind, Data string }
type stream struct {
	*websocket.Conn
	mu sync.Mutex
	ch map[string]chan string
}

func (s *stream) send(k, v string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.SetWriteDeadline(time.Now().Add(3 * time.Second))
	return s.WriteJSON(frame{k, v})
}
func (s *stream) receive(ctx context.Context, k string) (string, error) {
	select {
	case v := <-s.ch[k]:
		return v, nil
	case <-ctx.Done():
		return "", ctx.Err()
	}
}
func (s *stream) read(cancel context.CancelFunc) {
	defer cancel()
	for {
		var f frame
		s.SetReadDeadline(time.Now().Add(40 * time.Second))
		if s.ReadJSON(&f) != nil {
			return
		}
		if f.Kind == "alive" {
			continue
		}
		if c := s.ch[f.Kind]; c != nil {
			select {
			case c <- f.Data:
			default:
				return
			}
		}
	}
}

type point struct {
	d time.Duration
	t time.Time
}
type metrics struct {
	sync.Mutex
	m      map[string][]point
	report Report
}

func (m *metrics) sample(k string, d time.Duration) {
	if d <= 0 || d > 3*time.Second {
		return
	}
	m.Lock()
	defer m.Unlock()
	m.m[k] = append(m.m[k], point{d, time.Now()})
}
func (m *metrics) result() Report {
	m.Lock()
	defer m.Unlock()
	r := m.report
	r.alive = map[string]bool{}
	r.Stages = map[string]string{}
	for k, v := range m.report.Stages {
		r.Stages[k] = v
	}
	r.Routes = map[string]Route{}
	r.Best = ""
	for _, k := range routeNames {
		a := m.m[k]
		var xs []time.Duration
		for _, v := range a {
			if time.Since(v.t) < 5*time.Second {
				xs = append(xs, v.d)
			}
		}
		sort.Slice(xs, func(i, j int) bool { return xs[i] < xs[j] })
		if len(xs) == 0 {
			continue
		}
		mid := xs[len(xs)/2]
		if len(xs)%2 == 0 {
			mid = (mid + xs[len(xs)/2-1]) / 2
		}
		ms := float64(mid.Microseconds()) / 1000
		r.Routes[k] = Route{len(xs), ms}
		if k != "relay" {
			r.Stages[k] = "已收到有效回声"
		}
		if len(xs) >= 3 && time.Since(a[len(a)-1].t) < 2*time.Second {
			r.alive[k] = true
			if r.Best == "" || ms < r.Routes[r.Best].MS {
				r.Best = k
			}
		}
	}
	return r
}
func relay(ctx context.Context, l Link, rx chan string) {
	send := func(v string) error { return l.Send("relay", v) }
	defer l.channel.attach("relay", send)()
	t := time.NewTicker(400 * time.Millisecond)
	defer t.Stop()
	pending := map[string]time.Time{}
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			id := id9()
			pending[id] = time.Now()
			if l.Send("relay", signed9(l.Key, role9(l.Phone)+"?"+id)) != nil {
				return
			}
		case v := <-rx:
			if len(v) == channelSize && l.channel != nil {
				if a := l.channel.receive("relay", v, l.sent(), time.Now()); a != "" {
					if send(a) != nil {
						return
					}
				}
				continue
			}
			if len(v) != 66 || !ok9(l.Key, v) || v[:1] != role9(!l.Phone) {
				continue
			}
			id := v[2:34]
			if v[1] == '?' {
				l.Send("relay", signed9(l.Key, role9(l.Phone)+"!"+id))
			} else if v[1] == '!' {
				if t, ok := pending[id]; ok {
					delete(pending, id)
					l.Sample("relay", time.Since(t))
				}
			}
		}
	}
}
func connect9(ctx context.Context, b Bind, auth string, phone bool, self bool) (*stream, bool, error) {
	d := net.Dialer{LocalAddr: &net.TCPAddr{IP: b.IP}, Control: b.Control, Timeout: 6 * time.Second}
	dialer := websocket.Dialer{HandshakeTimeout: 9 * time.Second, TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12, ServerName: "remote.example.invalid"}, NetDialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return d.DialContext(ctx, "tcp4", "192.0.2.10:443")
	}}
	h := http.Header{}
	h.Set("X-DL-Check", "31")
	h.Set("Authorization", "Bearer "+auth)
	if phone {
		h.Set("X-DL-Role", "phone")
	} else {
		h.Set("X-DL-Role", "mac")
		if self {
			h.Set("X-DL-Mode", "en0-check")
		}
	}
	c, res, err := dialer.DialContext(ctx, "wss://remote.example.invalid/v1/direct-check", h)
	if err != nil {
		return nil, res != nil && res.StatusCode == 401, err
	}
	c.SetReadLimit(16384)
	s := &stream{Conn: c, ch: map[string]chan string{}}
	for _, k := range []string{"begin", "wait", "paired", "offline", "clock", "nat", "udp", "relay", "rtc", "tcp", "report", "comparison", "gateway"} {
		s.ch[k] = make(chan string, 16)
	}
	return s, false, nil
}

// Only log predefined labels, never arbitrary remote text.
func safeStages(src map[string]string) map[string]string {
	out := map[string]string{}
	for _, k := range []string{"udp", "lan", "rtc", "tcp"} {
		switch v := src[k]; v {
		case "ICE 未连通",
			"STUN 连接失败",
			"准备本端协商",
			"发送失败",
			"同时打开失败",
			"对端映射不匹配",
			"已收到有效回声",
			"收到请求，等待回声",
			"未取得映射",
			"校验对端候选",
			"正在同时打开",
			"正在查询映射",
			"正在绑定物理网卡",
			"添加候选地址",
			"等待 ICE 连通",
			"等待对端协商",
			"等待对端数据包",
			"等待对端映射",
			"等待数据通道",
			"等待有效回声":
			out[k] = v
		}
	}
	return out
}

func safeNAT(v string) string {
	for _, p := range []string{"无 STUN 响应", "仅 Cloudflare 返回映射", "仅阿里云返回映射", "目标变化时公网 IP 不同", "目标变化时端口不同", "两目标映射一致"} {
		for _, s := range []string{" · 收到异端口回包", " · 入站过滤未判定", " · " + noControl, " · " + differentEgress, " · " + noResponse, " · " + warmOnly, " · " + remapped, " · " + coldAccepted} {
			if p+s == v {
				return v
			}
		}
	}
	return "未判定"
}
func Check(parent context.Context, b Bind, auth string, phone bool, emit func(Report)) Report {
	r := Report{Status: "正在连接阿里云诊断服务"}
	r.Network = b.Network
	emit(r)
	if b.Control == nil || b.IP.To4() == nil || !b.IP.IsGlobalUnicast() || b.Interface == "" {
		r.Error = "物理 IPv4 不可用"
		return r
	}
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	s, denied, e := connect9(ctx, b, auth, phone, false)
	if e != nil {
		r.Error = "无法连接诊断服务"
		if denied {
			r.Error = "诊断授权无效或配对码已过期"
			r.Unpair = true
		}
		return r
	}
	defer s.Close()
	go s.read(cancel)
	heartbeat := time.NewTicker(15 * time.Second)
	defer heartbeat.Stop()
	var init string
	for init == "" {
		select {
		case <-ctx.Done():
			r.Error = "连接已关闭"
			return r
		case <-heartbeat.C:
			if s.send("alive", "") != nil {
				r.Error = "诊断连接已中断"
				return r
			}
		case <-s.ch["wait"]:
			r.Status = b.Interface + " 已就绪，等待手机"
			emit(r)
		case token := <-s.ch["paired"]:
			r.Token = token
			r.Status = "设备已配对"
			emit(r)
		case <-s.ch["offline"]:
			r.Error = "Mac 未就绪或上轮尚未释放，请稍后重试"
			return r
		case init = <-s.ch["begin"]:
		}
	}
	a := strings.Split(init, ",")
	extended := len(a) == 5 && a[3] == "60" && (a[4] == "same" || a[4] == "different")
	if len(a) != 3 && !extended {
		r.Error = "无效会话"
		return r
	}
	ip := net.ParseIP(a[0])
	key, err := hex.DecodeString(a[1])
	ts, te := strconv.ParseInt(a[2], 10, 64)
	if !rtcPublic(ip) || err != nil || len(key) != 32 || te != nil {
		r.Error = "对端没有可用的公网 IPv4"
		return r
	}
	r.Status = "正在校准时钟并核对物理线路"
	emit(r)
	min := time.Duration(1 << 62)
	maxWindow := int64(6500)
	if extended {
		maxWindow = 8500
	}
	var start time.Time
	for i := 0; i < 3; i++ {
		t := time.Now()
		if s.send("clock", "") != nil {
			break
		}
		select {
		case text := <-s.ch["clock"]:
			n, e := strconv.ParseInt(text, 10, 64)
			d := time.Since(t)
			if e == nil && d < min && ts-n < maxWindow && ts-n > 0 {
				min = d
				start = t.Add(d/2 + time.Duration(ts-n)*time.Millisecond)
			}
		case <-time.After(time.Second):
			r.Error = "时钟同步超时"
			return r
		case <-ctx.Done():
			r.Error = "会话结束"
			return r
		}
	}
	if time.Until(start) < 2700*time.Millisecond {
		r.Error = "同步窗口不足，请重测"
		return r
	}
	return run9(ctx, s, b, Link{extended: extended, sameExit: extended && a[4] == "same", Send: s.send, Receive: s.receive, PeerIP: ip, Key: key, Phone: phone, Start: start}, r, emit)
}
func run9(ctx context.Context, s *stream, b Bind, l Link, r Report, emit func(Report)) Report {
	duration := 20 * time.Second
	if l.extended {
		duration = 60 * time.Second
	}
	end := l.Start.Add(duration)
	live, done := context.WithDeadline(ctx, end.Add(300*time.Millisecond))
	defer done()
	m := &metrics{m: map[string][]point{}, report: r}
	m.configure(&l, b)
	l.Sample = m.sample
	l.channel = newChannel(l.Key, l.Phone)
	peerSupportsChannel := l.Phone
	l.sent = func() int { m.Lock(); defer m.Unlock(); return m.report.Sent }
	m.report.Stages = map[string]string{}
	l.Stage = func(k, v string) { m.Lock(); m.report.Stages[k] = v; m.Unlock() }
	var wg sync.WaitGroup
	defer func() { done(); wg.Wait() }()
	startTask := func(fn func()) { wg.Add(1); go func() { defer wg.Done(); fn() }() }
	startTask(func() { relay(live, l, s.ch["relay"]) })
	startTask(func() { RunTCP(live, b, l) })
	startTask(func() { RunRTC(live, b, l) })
	startTask(func() {
		runUDP(live, b, l, func(v string) {
			m.Lock()
			defer m.Unlock()
			if l.Phone {
				m.report.Phone = v
			} else {
				m.report.Mac = v
			}
		}, func(n, in int) {
			m.Lock()
			defer m.Unlock()
			if n == 1 && m.report.Sent == 0 {
				m.report.Skew = time.Since(l.Start).Milliseconds()
			}
			m.report.Sent = n
			m.report.In = in
		})
	})
	gotFinal := false
	handleReport := func(raw string) {
		if !l.Phone {
			var phone Report
			if json.Unmarshal([]byte(raw), &phone) == nil {
				safe := Report{Side: "phone", Stages: safeStages(phone.Stages), Sent: phone.Sent, In: phone.In, Skew: phone.Skew, Remaining: phone.Remaining, Routes: map[string]Route{}}
				for _, k := range routeNames {
					if v, ok := phone.Routes[k]; ok {
						safe.Routes[k] = v
						if k == phone.Best {
							safe.Best = k
						}
					}
				}
				if ch := phone.Channel; ch != nil {
					switch ch.Path {
					case "", "lan", "udp", "rtc", "tcp", "relay":
						safe.Channel = ch
						peerSupportsChannel = true
					}
				}
				safe.Diagnostics = safePhone(phone.Diagnostics)
				emit(safe)
				if safe.Remaining == 0 {
					gotFinal = true
				}
			}
		}
	}
	finishPhone := func() {
		if l.Phone || gotFinal {
			return
		}
		timer := time.NewTimer(time.Second)
		defer timer.Stop()
		for !gotFinal {
			select {
			case raw := <-s.ch["report"]:
				handleReport(raw)
			case <-ctx.Done():
				for len(s.ch["report"]) > 0 {
					handleReport(<-s.ch["report"])
				}
				return
			case <-timer.C:
				return
			}
		}
	}
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			if time.Until(end) > time.Second {
				r.Error = "测量中断，请确认网络和 Mac 在线状态"
			} else if !l.Phone {
				finishPhone()
				r.Remaining = 0
				r.Status = "测试完成"
				if r.LAN == "checking" {
					r.LAN = "unverified"
				}
				emit(r)
			}
			return r
		case raw := <-s.ch["report"]:
			handleReport(raw)
		case v := <-s.ch["gateway"]:
			if l.Phone && l.extended && validGateway(v) {
				m.Lock()
				m.report.Gateway = v
				m.Unlock()
			}
		case v := <-s.ch["nat"]:
			m.Lock()
			if l.Phone {
				m.report.Mac = safeNAT(v)
			} else {
				m.report.Phone = safeNAT(v)
			}
			m.Unlock()
		case <-ticker.C:
			r = m.result()
			if peerSupportsChannel {
				status := l.channel.tick(time.Now(), r, r.alive)
				r.Channel = &status
			}
			r.Remaining = int(time.Until(end).Seconds() + 0.99)
			r.Status = "同步测试中，按最近 5 秒往返中位数选路"
			if time.Now().Before(l.Start) {
				r.Status = "正在交换实测映射，准备同步发送"
			}
			if !time.Now().Before(end) {
				r.Remaining = 0
				r.Status = "测试完成"
				if r.LAN == "checking" {
					r.LAN = "unverified"
				}
			}
			emit(r)
			if l.Phone && (r.Remaining%2 == 0 || r.Remaining == 1) {
				body := phoneReport(r, l.extended)
				s.send("report", string(body))
			}
			if !time.Now().Before(end) {
				finishPhone()
				return r
			}
		}
	}
}
