package main

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

type packet struct{ Kind, Data string }
type endpoint struct {
	extended bool
	*websocket.Conn
	lock sync.Mutex
	ip   net.IP
	role string
}

func (p *endpoint) send(k, v string) error {
	p.lock.Lock()
	defer p.lock.Unlock()
	p.SetWriteDeadline(time.Now().Add(3 * time.Second))
	return p.WriteJSON(packet{k, v})
}

type broker struct {
	mu                sync.Mutex
	host              *endpoint
	running           bool
	next              time.Time
	mac, code, phone  string
	expiry, lockUntil time.Time
	tries             int
}

func digest(v string) string { sum := sha256.Sum256([]byte(v)); return hex.EncodeToString(sum[:]) }
func match(v, h string) bool {
	return len(h) == 64 && subtle.ConstantTimeCompare([]byte(digest(v)), []byte(h)) == 1
}
func random() string { var v [32]byte; rand.Read(v[:]); return hex.EncodeToString(v[:]) }
func (b *broker) authorize(role, v string) (string, bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if role == "mac" {
		return "", len(v) == 64 && match(v, b.mac)
	}
	if role != "phone" {
		return "", false
	}
	if len(v) == 64 {
		return "", match(v, b.phone)
	}
	if len(v) != 8 || b.phone != "" || time.Now().After(b.expiry) || time.Now().Before(b.lockUntil) {
		return "", false
	}
	if !match(v, b.code) {
		b.tries++
		if b.tries >= 5 {
			b.lockUntil = time.Now().Add(2 * time.Minute)
			b.tries = 0
		}
		return "", false
	}
	token := random()
	if err := os.WriteFile("phone.tmp", []byte(digest(token)), 0600); err != nil {
		return "", false
	}
	if os.Rename("phone.tmp", "phone") != nil {
		return "", false
	}
	b.phone = digest(token)
	return token, true
}
func (b *broker) serve(w http.ResponseWriter, r *http.Request) {
	ip := net.ParseIP(r.Header.Get("X-DL-Observed-IP")).To4()
	role := r.Header.Get("X-DL-Role")
	auth := r.Header.Get("Authorization")
	if ip == nil || !ip.IsGlobalUnicast() || ip.IsPrivate() || !strings.HasPrefix(auth, "Bearer ") || r.Method != "GET" || !websocket.IsWebSocketUpgrade(r) || r.Header.Get("Origin") != "" {
		http.Error(w, "invalid", 400)
		return
	}
	v := strings.TrimPrefix(auth, "Bearer ")
	token, ok := b.authorize(role, v)
	if !ok {
		http.Error(w, "denied", 401)
		return
	}
	up := websocket.Upgrader{HandshakeTimeout: 4 * time.Second}
	c, err := up.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer c.Close()
	c.SetReadLimit(16384)
	p := &endpoint{Conn: c, ip: ip, role: role, extended: r.Header.Get("X-DL-Check") == "31"}
	if role == "mac" && r.Header.Get("X-DL-Mode") == "en0-check" {
		// Allow one authenticated Mac-only check without displacing the
		// desktop agent, using a dedicated short-lived control connection.
		var req packet
		p.SetReadDeadline(time.Now().Add(6 * time.Second))
		if p.ReadJSON(&req) == nil && req.Kind == "compare" && len(req.Data) <= 64 {
			comparison(p, req.Data)
			p.SetReadDeadline(time.Now().Add(2 * time.Second))
			p.ReadJSON(&req)
		}
		return
	}
	if role == "mac" {
		b.mu.Lock()
		if b.host != nil || b.running {
			b.mu.Unlock()
			return
		}
		b.host = p
		b.mu.Unlock()
		_ = p.send("wait", "")
		defer func() {
			b.mu.Lock()
			if b.host == p {
				b.host = nil
			}
			b.mu.Unlock()
		}()
		b.read(p, nil)
		return
	}
	if token != "" {
		if p.send("paired", token) != nil {
			return
		}
	}
	b.mu.Lock()
	m := b.host
	if m == nil || b.running || time.Now().Before(b.next) {
		b.mu.Unlock()
		p.send("offline", "")
		return
	}
	b.running = true
	b.next = time.Now().Add(30 * time.Second)
	b.mu.Unlock()
	defer func() { b.mu.Lock(); b.host = nil; b.running = false; b.mu.Unlock(); m.Close() }()
	key := random()
	suffix, timeout := testParameters(m, p)
	delay := 5600 * time.Millisecond
	if suffix != "" {
		delay = 7600 * time.Millisecond
	}
	start := time.Now().Add(delay).UnixMilli()
	deadline := time.AfterFunc(timeout, func() { m.Close(); p.Close() })
	defer deadline.Stop()
	// mac read loop forwards only during this exact pairing.
	links.Store(m, p)
	defer links.Delete(m)
	if m.send("begin", fmt.Sprintf("%s,%s,%d", ip, key, start)+suffix) != nil || p.send("begin", fmt.Sprintf("%s,%s,%d", m.ip, key, start)+suffix) != nil {
		return
	}
	b.read(p, m)
}

// Older apps require exactly three fields and have a 45 second deadline.
func testParameters(m, p *endpoint) (string, time.Duration) {
	if !m.extended || !p.extended {
		return "", 34 * time.Second
	}
	if m.ip.Equal(p.ip) {
		return ",60,same", 76 * time.Second
	}
	return ",60,different", 76 * time.Second
}

var links sync.Map

func (b *broker) read(p, other *endpoint) {
	var f packet
	limit := 0
	burst := 0
	base := time.Now()
	for {
		p.SetReadDeadline(time.Now().Add(45 * time.Second))
		f = packet{}
		if p.ReadJSON(&f) != nil {
			return
		}
		if time.Since(base) > time.Second {
			burst = 0
			base = time.Now()
		}
		burst++
		if burst > 40 {
			return
		}
		dst := other
		if dst == nil {
			if d, ok := links.Load(p); ok {
				dst = d.(*endpoint)
			}
		}
		if f.Kind == "alive" {
			if p.send("alive", "") != nil {
				return
			}
			continue
		}
		if dst == nil {
			return
		}
		limit++
		extended := p.extended && dst.extended
		if limit > 900 || !extended && limit > 550 {
			return
		}
		switch f.Kind {
		case "clock":
			if p.send("clock", strconv.FormatInt(time.Now().UnixMilli(), 10)) != nil {
				return
			}
		case "compare":
			if (limit <= 24 || extended && limit <= 50) && len(f.Data) <= 64 {
				if _, used := filtered.LoadOrStore(p, true); !used {
					defer filtered.Delete(p)
					go comparison(p, f.Data)
				}
			}
		case "filter":
			// A single short alternate-source test, only to the TLS-observed
			// address. No arbitrary destination, arbitrary payload or UDP listener.
			if limit > 24 || len(f.Data) != 5+32 && len(f.Data) != 4+32 {
				continue
			}
			s := f.Data[:len(f.Data)-32]
			nonce := f.Data[len(s):]
			port, e := strconv.Atoi(s)
			_, err := hex.DecodeString(nonce)
			if err != nil || e != nil || port < 1024 || port > 65535 {
				continue
			}
			if _, used := filtered.LoadOrStore(p, true); !used {
				defer filtered.Delete(p)
				go alternate(p.ip, port, nonce)
			}
		case "rtc", "udp", "tcp", "relay", "report", "nat", "gateway":
			maxSize := 900
			switch f.Kind {
			case "rtc":
				maxSize = 12000
			case "report":
				if extended {
					maxSize = 2048
				}
			case "gateway":
				if !extended || p.role != "mac" {
					return
				}
				maxSize = 24
			}
			if len(f.Data) > maxSize {
				return
			}
			if dst.send(f.Kind, f.Data) != nil {
				return
			}
		default:
			return
		}
	}
}

var filtered sync.Map

func alternate(ip net.IP, port int, nonce string) {
	c, e := net.DialUDP("udp4", nil, &net.UDPAddr{IP: ip, Port: port})
	if e != nil {
		return
	}
	defer c.Close()
	c.SetDeadline(time.Now().Add(time.Second))
	for i := 0; i < 3; i++ {
		c.Write([]byte("DL-filter/" + nonce))
		time.Sleep(85 * time.Millisecond)
	}
}
func read(name string) string { data, _ := os.ReadFile(name); return strings.TrimSpace(string(data)) }
func routes(host string, b *broker) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/ready", func(w http.ResponseWriter, r *http.Request) {
		if b == nil {
			http.Error(w, "uninitialized", http.StatusServiceUnavailable)
			return
		}
		b.mu.Lock()
		defer b.mu.Unlock()
		fmt.Fprintf(w, "ok mac=%t active=%t paired=%t\n", b.host != nil, b.running, b.phone != "")
	})
	mux.HandleFunc("/v1/direct-check", b.serve)
	if slug := read("download"); isHex(slug, 32) {
		mux.HandleFunc("/v1/direct-check/"+slug+"/DirectCheck.apk", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != "GET" && r.Method != "HEAD" {
				w.WriteHeader(405)
				return
			}
			w.Header().Set("Content-Type", "application/vnd.android.package-archive")
			w.Header().Set("Cache-Control", "private, no-store")
			w.Header().Set("Content-Disposition", "attachment; filename=DirectCheck.apk")
			http.ServeFile(w, r, "DirectCheck.apk")
		})
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		if r.URL.Path != "/ready" {
			if !strings.EqualFold(r.Host, host) {
				http.Error(w, "invalid host", http.StatusForbidden)
				return
			}
			if b == nil {
				http.Error(w, "uninitialized", http.StatusServiceUnavailable)
				return
			}
		}
		mux.ServeHTTP(w, r)
	})
}

func main() {
	if len(os.Args) > 1 {
		if len(os.Args) != 2 || os.Args[1] != "init" {
			log.Fatal("usage: direct-check [init]")
		}
		if err := initialize(os.Stdout); err != nil {
			log.Fatal(err)
		}
		return
	}
	host := os.Getenv("REMOTE_HOST")
	if host == "" {
		host = os.Getenv("PUBLIC_IP")
	}
	if !validHost(host) {
		log.Fatal("REMOTE_HOST must be a DNS name or public IPv4 address without scheme, path or port")
	}
	b, err := loadBroker()
	if err != nil {
		log.Fatal(err)
	}
	if b == nil {
		log.Print("uninitialized: run direct-check init, then restart")
	}
	s := &http.Server{Addr: "0.0.0.0:17868", Handler: routes(host, b), ReadHeaderTimeout: 4 * time.Second, MaxHeaderBytes: 8192}
	log.Fatal(s.ListenAndServe())
}
