package diag

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"github.com/pion/stun/v4"
	"net"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

func id9() string { var n [16]byte; rand.Read(n[:]); return hex.EncodeToString(n[:]) }
func role9(p bool) string {
	if p {
		return "p"
	}
	return "m"
}
func signed9(key []byte, v string) string {
	h := hmac.New(sha256.New, key)
	h.Write([]byte(v))
	return v + hex.EncodeToString(h.Sum(nil)[:16])
}
func ok9(key []byte, v string) bool {
	return len(v) > 32 && hmac.Equal([]byte(v), []byte(signed9(key, v[:len(v)-32])))
}
func wait9(ctx context.Context, t time.Time) bool {
	select {
	case <-ctx.Done():
		return false
	case <-time.After(time.Until(t)):
		return true
	}
}
func mapping9(ctx context.Context, c net.PacketConn, l Link) ([]string, string) {
	servers := []string{"192.0.2.10:3478", "162.159.207.0:3478"}
	tx := []*stun.Message{stun.MustBuild(stun.TransactionID, stun.BindingRequest), stun.MustBuild(stun.TransactionID, stun.BindingRequest)}
	var a [2]*net.UDPAddr
	var extra *net.UDPAddr
	l.alternate = func(p *net.UDPAddr) { extra = p }
	start := time.Now()
	var buf [1300]byte
gather:
	for _, delay := range []int{300, 800, 1600, 2350} {
		for i, server := range servers {
			if a[i] == nil {
				addr, _ := net.ResolveUDPAddr("udp4", server)
				c.WriteTo(tx[i].Raw, addr)
			}
		}
		until := start.Add(time.Duration(delay) * time.Millisecond)
		c.SetReadDeadline(until)
		for ctx.Err() == nil && time.Now().Before(until) {
			n, src, e := c.ReadFrom(buf[:])
			if e != nil {
				break
			}
			for i, s := range servers {
				if src.String() != s || a[i] != nil {
					continue
				}
				var m stun.Message
				var x stun.XORMappedAddress
				if stun.Decode(buf[:n], &m) != nil || m.TransactionID != tx[i].TransactionID || m.Type != stun.BindingSuccess || x.GetFrom(&m) != nil || !rtcPublic(x.IP) || x.Port < 1024 {
					continue
				}
				a[i] = &net.UDPAddr{IP: x.IP.To4(), Port: x.Port}
				if a[0] != nil && a[1] != nil {
					break gather
				}
			}
		}
	}
	s := "无 STUN 响应"
	addrs := []string{}
	for _, x := range a {
		if x != nil && (len(addrs) == 0 || addrs[0] != x.String()) {
			addrs = append(addrs, x.String())
		}
	}
	switch {
	case a[0] == nil && a[1] != nil:
		s = "仅 Cloudflare 返回映射"
	case a[1] == nil && a[0] != nil:
		s = "仅阿里云返回映射"
	case a[0] != nil && a[1] != nil:
		if !a[0].IP.Equal(a[1].IP) {
			s = "目标变化时公网 IP 不同"
		} else if a[0].Port != a[1].Port {
			s = "目标变化时端口不同"
		} else {
			s = "两目标映射一致"
		}
	}
	s += " · " + compareFilter(ctx, c, l, a[0])
	if extra != nil {
		for _, existing := range addrs {
			if existing == extra.String() {
				return addrs, s
			}
		}
		addrs = append(addrs, extra.String())
	}
	return addrs, s
}
func peers9(v string, l Link) []*net.UDPAddr {
	if !ok9(l.Key, v) || !strings.HasPrefix(v, role9(!l.Phone)+"[") {
		return nil
	}
	var xs []string
	if json.Unmarshal([]byte(v[1:len(v)-32]), &xs) != nil || len(xs) > 4 || !l.extended && len(xs) > 2 {
		return nil
	}
	var r []*net.UDPAddr
	public, local := 0, false
	for _, x := range xs {
		address, bits, private := strings.Cut(x, "/")
		if private {
			x = address
		}
		h, p, e := net.SplitHostPort(x)
		if e != nil {
			continue
		}
		port, err := strconv.Atoi(p)
		if err != nil || port < 1024 || port > 65535 {
			continue
		}
		if private {
			ip := net.ParseIP(h)
			prefix, e := strconv.Atoi(bits)
			if !local && e == nil && l.onLink(ip, prefix) {
				local = true
				r = append(r, &net.UDPAddr{IP: ip.To4(), Port: port})
			}
		} else if public < 3 && net.ParseIP(h).Equal(l.PeerIP) && rtcPublic(l.PeerIP) {
			public++
			r = append(r, &net.UDPAddr{IP: l.PeerIP, Port: port})
		}
	}
	return r
}
func runUDP(ctx context.Context, b Bind, l Link, nat func(string), stats func(int, int)) error {
	l.stage("udp", "正在绑定物理网卡")
	lc := net.ListenConfig{Control: b.Control}
	c, e := lc.ListenPacket(ctx, "udp4", (&net.UDPAddr{IP: b.IP}).String())
	if e != nil {
		return e
	}
	defer c.Close()
	stop := context.AfterFunc(ctx, func() { c.Close() })
	defer stop()
	l.stage("udp", "正在查询映射")
	addr := c.LocalAddr().(*net.UDPAddr)
	lease, closeLease := startLease(ctx, b, l, addr)
	defer closeLease()
	found, s := mapping9(ctx, c, l)
	if lease != nil {
		lease.report(found, l)
	}
	if l.local != nil {
		found = append(found, addr.String()+"/"+strconv.Itoa(l.prefix))
	}
	nat(s)
	l.Send("nat", s)
	data, _ := json.Marshal(found)
	if e = l.Send("udp", signed9(l.Key, role9(l.Phone)+string(data))); e != nil {
		return e
	}
	l.stage("udp", "等待对端映射")
	v, e := l.Receive(ctx, "udp")
	if e != nil {
		return e
	}
	peers := peers9(v, l)
	for _, p := range peers {
		if !p.IP.Equal(l.PeerIP) && l.detail != nil {
			l.detail("lan", "checking")
		}
	}
	if len(peers) == 0 {
		if len(found) == 0 {
			l.stage("udp", "未取得映射")
		} else {
			l.stage("udp", "对端映射不匹配")
		}
		return errors.New("no matching address")
	}
	if !wait9(ctx, l.Start) {
		return ctx.Err()
	}
	l.stage("udp", "等待对端数据包")
	return echoes9(ctx, l, c, peers, stats)
}
func echoes9(ctx context.Context, l Link, c net.PacketConn, peers []*net.UDPAddr, stats func(int, int)) error {
	var next time.Time
	sent, in := 0, 0
	// A matching private response cannot acknowledge a public probe, or vice versa.
	type target struct {
		name      string
		peers     []*net.UDPAddr
		confirmed atomic.Pointer[net.UDPAddr]
		pending   map[string]time.Time
	}
	pub := &target{name: "udp", pending: make(map[string]time.Time)}
	lan := &target{name: "lan", pending: make(map[string]time.Time)}
	var local *net.UDPAddr
	for _, a := range peers {
		if a.IP.Equal(l.PeerIP) {
			pub.peers = append(pub.peers, a)
		} else {
			local = a
			lan.peers = []*net.UDPAddr{a}
		}
	}
	paths := []*target{pub, lan}
	for _, p := range paths {
		if len(p.peers) == 0 {
			continue
		}
		defer l.channel.attach(p.name, func(w string) error {
			dst := p.confirmed.Load()
			if dst == nil {
				return errors.New("unconfirmed peer")
			}
			_, err := c.WriteTo([]byte(w), dst)
			return err
		})()
	}
	var buf [256]byte
	for ctx.Err() == nil {
		if time.Now().After(next) {
			wrote := false
			for _, p := range paths {
				if len(p.peers) == 0 {
					continue
				}
				id := id9()
				now := time.Now()
				for k, t := range p.pending {
					if now.Sub(t) > 3*time.Second {
						delete(p.pending, k)
					}
				}
				p.pending[id] = now
				msg := []byte(signed9(l.Key, role9(l.Phone)+"?"+id))
				ok := false
				for _, a := range p.peers {
					if _, err := c.WriteTo(msg, a); err == nil {
						ok = true
					}
				}
				if !ok {
					l.stage(p.name, "发送失败")
				} else {
					wrote = true
				}
			}
			if wrote {
				sent++
				stats(sent, in)
			}
			next = time.Now().Add(400 * time.Millisecond)
		}
		c.SetReadDeadline(next)
		n, src, e := c.ReadFrom(buf[:])
		if e != nil {
			if t, ok := e.(net.Error); ok && t.Timeout() {
				continue
			}
			return e
		}
		a := src.(*net.UDPAddr)
		if a.Port < 1024 {
			continue
		}
		var p *target
		if a.IP.Equal(l.PeerIP) {
			p = pub
		} else if local != nil && a.IP.Equal(local.IP) && a.Port == local.Port {
			p = lan
		}
		if n == channelSize && p != nil && l.channel != nil {
			if reply := l.channel.receive(p.name, string(buf[:n]), l.sent(), time.Now()); reply != "" {
				c.WriteTo([]byte(reply), a)
			}
			continue
		}
		if n != 66 {
			continue
		}
		v := string(buf[:n])
		if v[:1] != role9(!l.Phone) || !ok9(l.Key, v) {
			continue
		}
		if p == nil {
			// Count only authenticated datagrams. Never reflect to another IP.
			if l.observed != nil {
				l.observed("other", false)
			}
			continue
		}
		id := v[2:34]
		if v[1] == '?' {
			in++
			if l.observed != nil {
				l.observed(p.name, false)
			}
			if p.confirmed.Load() == nil {
				l.stage(p.name, "收到请求，等待回声")
			}
			stats(sent, in)
			c.WriteTo([]byte(signed9(l.Key, role9(l.Phone)+"!"+id)), a)
			// Learn the paired source port, without dropping the other routes.
			if p == pub {
				known := false
				for _, peer := range p.peers {
					if peer.Port == a.Port {
						known = true
					}
				}
				if !known {
					p.peers = append(p.peers[:min(3, len(p.peers))], a)
				}
			}
		} else if v[1] == '!' {
			if t, ok := p.pending[id]; ok && time.Since(t) <= 3*time.Second {
				delete(p.pending, id)
				p.confirmed.Store(a)
				if l.observed != nil {
					l.observed(p.name, true)
				}
				l.Sample(p.name, time.Since(t))
			}
		}
	}
	return ctx.Err()
}
