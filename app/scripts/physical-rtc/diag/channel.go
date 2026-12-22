package diag

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"sync"
	"time"
)

// The paired broker provisions a fresh key. It remains trusted. This channel
// transports only bounded status records and confers no desktop permissions.
type ChannelReport struct {
	Path     string  `json:"path"`
	Acks     int     `json:"acks"`
	Switches int     `json:"switches"`
	MS       float64 `json:"ms"`
	PeerSent int     `json:"peerSent"`
}
type flight struct {
	path string
	at   time.Time
}
type channel struct {
	mu                   sync.Mutex
	box                  cipher.AEAD
	role                 byte
	write                map[string]func(string) error
	pending              map[uint64]flight
	avoid                map[string]time.Time
	sent, accepted, seen uint64
	latest               time.Time
	status               ChannelReport
}

const channelSize = 87 // marker, then raw base64 of nonce + 36 bytes + tag

func newChannel(key []byte, phone bool) *channel {
	k, err := hkdf.Key(sha256.New, key, nil, "DevLauncher paired status v1", 32)
	if err != nil {
		panic(err)
	}
	block, err := aes.NewCipher(k)
	if err != nil {
		panic(err)
	}
	box, err := cipher.NewGCMWithRandomNonce(block)
	if err != nil {
		panic(err)
	}
	return &channel{box: box, role: tcpRole(phone), write: map[string]func(string) error{}, pending: map[uint64]flight{}, avoid: map[string]time.Time{}}
}
func (c *channel) attach(path string, send func(string) error) func() {
	if c == nil {
		return func() {}
	}
	c.mu.Lock()
	c.write[path] = send
	c.mu.Unlock()
	return func() { c.mu.Lock(); delete(c.write, path); c.mu.Unlock() }
}
func (c *channel) seal(path string, kind byte, seq uint64, sent int) string {
	var raw [36]byte
	raw[0], raw[1] = c.role, kind
	binary.BigEndian.PutUint64(raw[2:], seq)
	binary.BigEndian.PutUint32(raw[10:], uint32(sent))
	return "@" + base64.RawStdEncoding.EncodeToString(c.box.Seal(nil, nil, raw[:], []byte(path)))
}
func (c *channel) receive(path, wire string, sent int, now time.Time) string {
	if c == nil || len(wire) != channelSize || wire[0] != '@' {
		return ""
	}
	raw, err := base64.RawStdEncoding.DecodeString(wire[1:])
	if err != nil {
		return ""
	}
	msg, err := c.box.Open(nil, nil, raw, []byte(path))
	if err != nil || len(msg) != 36 || msg[0] == c.role || (msg[0] != 'M' && msg[0] != 'P') {
		return ""
	}
	seq := binary.BigEndian.Uint64(msg[2:])
	c.mu.Lock()
	defer c.mu.Unlock()
	if msg[1] == 'Q' && seq > c.seen {
		c.seen = seq
		return c.seal(path, 'A', seq, sent)
	}
	f, ok := c.pending[seq]
	if msg[1] != 'A' || !ok || seq <= c.accepted || f.path != path || now.Sub(f.at) > time.Second || now.Before(f.at) {
		return ""
	}
	c.accepted = seq
	for id := range c.pending {
		if id <= seq {
			delete(c.pending, id)
		}
	}
	if c.status.Path != "" && c.status.Path != path {
		c.status.Switches++
	}
	c.latest = now
	c.status.Path = path
	c.status.MS = float64(now.Sub(f.at).Microseconds()) / 1000
	c.status.Acks++
	c.status.PeerSent = int(binary.BigEndian.Uint32(msg[10:]))
	return ""
}

// A route failing to carry status must yield even if small probes still work.
// Never hold the state lock across network writes.
func (c *channel) tick(now time.Time, r Report, alive map[string]bool) ChannelReport {
	c.mu.Lock()
	for id, f := range c.pending {
		if now.Sub(f.at) >= time.Second {
			delete(c.pending, id)
			c.avoid[f.path] = now.Add(2 * time.Second)
		}
	}
	status := c.status
	if now.Sub(c.latest) >= 1500*time.Millisecond {
		status.Path = ""
	}
	best := ""
	for _, path := range []string{"udp", "rtc", "tcp", "relay"} {
		if c.write[path] == nil || !alive[path] || now.Before(c.avoid[path]) {
			continue
		}
		if best == "" || r.Routes[path].MS < r.Routes[best].MS {
			best = path
		}
	}
	fn := c.write[best]
	if fn == nil {
		c.mu.Unlock()
		return status
	}
	c.sent++
	seq := c.sent
	c.pending[seq] = flight{best, now}
	c.mu.Unlock()
	if fn(c.seal(best, 'Q', seq, r.Sent)) != nil {
		c.mu.Lock()
		delete(c.pending, seq)
		c.avoid[best] = now.Add(2 * time.Second)
		c.mu.Unlock()
	}
	return status
}
