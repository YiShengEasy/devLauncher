package diag

import (
	"context"
	"net"
	"testing"
	"time"
)

func assertLink(t *testing.T, c *channel, path string) {
	t.Helper()
	c.tick(time.Now(), Report{}, map[string]bool{path: true})
	for i := 0; i < 100; i++ {
		time.Sleep(10 * time.Millisecond)
		r := c.tick(time.Now(), Report{}, nil)
		if r.Path == path && r.PeerSent == 42 && r.Acks == 1 {
			return
		}
	}
	t.Fatal("no confirmed channel on", path)
}

func TestChannelFailover(t *testing.T) {
	key := make([]byte, 32)
	a, b := newChannel(key, true), newChannel(key, false)
	now := time.Now()
	drop := false
	for _, p := range []string{"udp", "relay"} {
		a.attach(p, func(w string) error {
			if p == "udp" && drop {
				return nil
			}
			if b.receive("tcp", w, 42, now) != "" || a.receive(p, w, 42, now) != "" {
				t.Fatal("misrouted or reflected")
			}
			reply := b.receive(p, w, 42, now)
			if reply == "" || b.receive(p, w, 42, now) != "" {
				t.Fatal("sequence")
			}
			a.receive(p, reply, 0, now.Add(time.Millisecond))
			a.receive(p, reply, 0, now.Add(time.Millisecond))
			return nil
		})
	}
	alive := map[string]bool{"relay": true}
	r := Report{Routes: map[string]Route{"udp": {5, 12}, "relay": {5, 32}}}
	step := func() { a.tick(now, r, alive); now = now.Add(500 * time.Millisecond) }
	step()
	alive["udp"] = true
	step()
	if a.status.Path != "udp" || a.status.Acks != 2 {
		t.Fatal(a.status)
	}
	drop = true
	step()
	step()
	step()
	if a.status.Path != "relay" {
		t.Fatal(a.status)
	}
	drop = false
	for range 6 {
		step()
	}
	if a.status.Path != "udp" || a.status.Switches != 3 {
		t.Fatal(a.status)
	}
	if a.tick(now.Add(3*time.Second), r, nil).Path != "" {
		t.Fatal("stale")
	}
}

func TestPairedTransport(t *testing.T) {
	for _, path := range []string{"relay", "udp", "tcp"} {
		t.Run(path, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			key := make([]byte, 32)
			ch := [2]*channel{newChannel(key, true), newChannel(key, false)}
			q := [2]chan string{make(chan string, 8), make(chan string, 8)}
			var sockets [2]net.PacketConn
			var tcp [2]net.Conn
			if path == "udp" {
				for i := range 2 {
					s, e := net.ListenPacket("udp4", "127.0.0.1:0")
					if e != nil {
						t.Fatal(e)
					}
					sockets[i] = s
					defer s.Close()
				}
			}
			if path == "tcp" {
				tcp[0], tcp[1] = net.Pipe()
			}
			samples := make(chan int, 20)
			for i := range 2 {
				l := Link{Phone: i == 0, Key: key, channel: ch[i], PeerIP: net.IPv4(127, 0, 0, 1), sent: func() int { return 42 }, Sample: func(string, time.Duration) {
					select {
					case samples <- i:
					default:
					}
				}, Send: func(_, v string) error { q[1-i] <- v; return nil }}
				switch path {
				case "relay":
					go relay(ctx, l, q[i])
				case "udp":
					go echoes9(ctx, l, sockets[i], []*net.UDPAddr{sockets[1-i].LocalAddr().(*net.UDPAddr)}, func(int, int) {})
				case "tcp":
					go tcpEcho(ctx, tcp[i], l)
				}
			}
			var ready [2]bool
			for !ready[0] || !ready[1] {
				select {
				case i := <-samples:
					ready[i] = true
				case <-ctx.Done():
					t.Fatal("initial echo timeout")
				}
			}
			assertLink(t, ch[0], path)
			assertLink(t, ch[1], path)
		})
	}
}
