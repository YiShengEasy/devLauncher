package diag

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"syscall"
	"time"

	"github.com/pion/stun/v4"
	"golang.org/x/sys/unix"
)

const tcpSTUN = "192.0.2.10:3478"

func tcpPublic(ip net.IP) bool {
	b := ip.To4()
	return b != nil && b[0] > 0 && b[0] < 224 && b.IsGlobalUnicast() && !b.IsPrivate() &&
		!(b[0] == 100 && b[1]&0xc0 == 64) &&
		!(b[0] == 192 && (b[1] == 0 || b[1] == 88 && b[2] == 99)) &&
		!(b[0] == 198 && (b[1]&0xfe == 18 || b[1] == 51 && b[2] == 100)) &&
		!(b[0] == 203 && b[1] == 0 && b[2] == 113)
}

// Dial errors can contain both endpoints. Export only fixed categories, even
// when the operating system wraps the cause in a net.OpError.
func tcpOpenReason(err error) string {
	var ne net.Error
	switch {
	case err == nil:
		return "connected"
	case errors.Is(err, context.Canceled):
		return "cancelled"
	case errors.Is(err, syscall.ECONNREFUSED):
		return "refused"
	case errors.Is(err, syscall.ECONNRESET):
		return "reset"
	case errors.Is(err, syscall.ENETUNREACH), errors.Is(err, syscall.EHOSTUNREACH),
		errors.Is(err, syscall.ENETDOWN), errors.Is(err, syscall.EHOSTDOWN):
		return "unreachable"
	case errors.Is(err, syscall.EADDRINUSE):
		return "in_use"
	case errors.Is(err, syscall.EADDRNOTAVAIL):
		return "no_address"
	case errors.Is(err, syscall.EPERM), errors.Is(err, syscall.EACCES):
		return "denied"
	case errors.Is(err, context.DeadlineExceeded), errors.Is(err, syscall.ETIMEDOUT),
		errors.As(err, &ne) && ne.Timeout():
		return "timeout"
	default:
		return "other"
	}
}

// The two outbound connections have different destinations. Keep the STUN
// socket open while connecting to the paired endpoint on the same local port.
func tcpDial(ctx context.Context, b Bind, port int, addr string, detail func(string, time.Duration)) (net.Conn, error) {
	d := net.Dialer{
		LocalAddr: &net.TCPAddr{IP: b.IP.To4(), Port: port},
		Timeout:   6 * time.Second,
		Control: func(network, address string, c syscall.RawConn) error {
			if err := b.Control(network, address, c); err != nil {
				return err
			}
			var optErr error
			err := c.Control(func(fd uintptr) {
				optErr = unix.SetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_REUSEADDR, 1)
				if optErr == nil {
					optErr = unix.SetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_REUSEPORT, 1)
				}
			})
			if err != nil {
				return err
			}
			return optErr
		},
	}
	started := time.Now()
	c, err := d.DialContext(ctx, "tcp4", addr)
	elapsed := time.Since(started)
	reason := tcpOpenReason(err)
	if err != nil {
		err = errors.New("tcp4 connect failed")
	} else {
		a := c.LocalAddr().(*net.TCPAddr)
		if !a.IP.Equal(b.IP) || a.Port < 1024 || port != 0 && port != a.Port {
			c.Close()
			c = nil
			reason = "source_changed"
			err = errors.New("tcp4 source changed")
		}
	}
	if detail != nil {
		detail(reason, elapsed)
	}
	return c, err
}

// A STUN message can span more than one TCP segment. Read exactly one
// response, matching the transaction of this particular outbound socket.
func tcpMapping(c net.Conn) (*net.TCPAddr, error) {
	request, err := stun.Build(stun.TransactionID, stun.BindingRequest)
	if err != nil {
		return nil, err
	}
	if _, err = c.Write(request.Raw); err != nil {
		return nil, err
	}
	var buf [2048]byte
	if _, err = io.ReadFull(c, buf[:20]); err != nil {
		return nil, err
	}
	n := int(binary.BigEndian.Uint16(buf[2:4]))
	if n%4 != 0 || n > len(buf)-20 {
		return nil, errors.New("invalid STUN length")
	}
	if _, err = io.ReadFull(c, buf[20:20+n]); err != nil {
		return nil, err
	}
	var m stun.Message
	var mapped stun.XORMappedAddress
	if stun.Decode(buf[:20+n], &m) != nil || m.Type != stun.BindingSuccess || m.TransactionID != request.TransactionID ||
		mapped.GetFrom(&m) != nil || !tcpPublic(mapped.IP) || mapped.Port < 1024 || mapped.Port > 65535 {
		return nil, errors.New("invalid TCP STUN mapping")
	}
	return &net.TCPAddr{IP: mapped.IP.To4(), Port: mapped.Port}, nil
}

func tcpRole(phone bool) byte {
	if phone {
		return 'P'
	}
	return 'M'
}

// The candidate and echo frames are different lengths and domain-separated.
func tcpFrame(key []byte, phone bool, kind byte, body []byte) []byte {
	frame := append([]byte{'D', 'T', tcpRole(phone), kind}, body...)
	h := hmac.New(sha256.New, key)
	h.Write(frame)
	return h.Sum(frame)
}

func tcpOffer(l Link, a *net.TCPAddr) string {
	body := binary.BigEndian.AppendUint16(append([]byte{}, a.IP.To4()...), uint16(a.Port))
	return base64.RawURLEncoding.EncodeToString(tcpFrame(l.Key, l.Phone, 'C', body))
}

func tcpTarget(l Link, s string) (*net.TCPAddr, error) {
	raw, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil || len(raw) != 42 || !hmac.Equal(raw, tcpFrame(l.Key, !l.Phone, 'C', raw[4:10])) {
		return nil, errors.New("invalid TCP offer")
	}
	a := &net.TCPAddr{IP: net.IP(raw[4:8]), Port: int(binary.BigEndian.Uint16(raw[8:10]))}
	if !tcpPublic(a.IP) || !l.PeerIP.Equal(a.IP) || a.Port < 1024 {
		return nil, errors.New("TCP offer outside paired endpoint")
	}
	return a, nil
}

// Exactly one authenticated connection. Both peers send fresh challenges
// and measure only locally timed echoes; a reflected request is not an echo.
func tcpEcho(ctx context.Context, c net.Conn, l Link) error {
	defer c.Close()
	stop := context.AfterFunc(ctx, func() { c.Close() })
	defer stop()
	tick := time.NewTicker(400 * time.Millisecond)
	defer tick.Stop()
	type frame [channelSize]byte
	out := make(chan string, 2)
	defer l.channel.attach("tcp", func(w string) error {
		select {
		case out <- w:
			return nil
		default:
			return errors.New("tcp congested")
		}
	})()
	in := make(chan frame)
	done := make(chan struct{})
	defer close(done)
	go func() {
		defer close(in)
		for {
			var f frame
			if _, err := io.ReadFull(c, f[:44]); err != nil {
				return
			}
			if f[0] == '@' {
				if _, err := io.ReadFull(c, f[44:]); err != nil {
					return
				}
			}
			select {
			case in <- f:
			case <-done:
				return
			}
		}
	}()
	pending := map[[8]byte]time.Time{}
	write := func(kind byte, nonce [8]byte) error {
		if err := c.SetWriteDeadline(time.Now().Add(2 * time.Second)); err != nil {
			return err
		}
		_, err := c.Write(tcpFrame(l.Key, l.Phone, kind, nonce[:]))
		return err
	}
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-tick.C:
			if len(pending) >= 6 {
				return errors.New("tcp echo timeout")
			}
			var nonce [8]byte
			if _, err := rand.Read(nonce[:]); err != nil {
				return err
			}
			pending[nonce] = time.Now()
			if err := write('Q', nonce); err != nil {
				return err
			}
		case w := <-out:
			if c.SetWriteDeadline(time.Now().Add(time.Second)) != nil {
				return io.ErrClosedPipe
			}
			if _, err := io.WriteString(c, w); err != nil {
				return err
			}
		case f, ok := <-in:
			if !ok {
				return io.EOF
			}
			if f[0] == '@' && l.channel != nil {
				if a := l.channel.receive("tcp", string(f[:]), l.sent(), time.Now()); a != "" {
					if c.SetWriteDeadline(time.Now().Add(time.Second)) != nil {
						return io.ErrClosedPipe
					}
					if _, err := io.WriteString(c, a); err != nil {
						return err
					}
				}
				continue
			}
			kind := f[3]
			if (kind != 'Q' && kind != 'A') || !hmac.Equal(f[:44], tcpFrame(l.Key, !l.Phone, kind, f[4:12])) {
				return errors.New("invalid tcp echo")
			}
			nonce := [8]byte(f[4:12])
			if kind == 'Q' {
				if err := write('A', nonce); err != nil {
					return err
				}
			} else if started, found := pending[nonce]; found {
				delete(pending, nonce)
				l.Sample("tcp", time.Since(started))
			}
		}
	}
}

func RunTCP(ctx context.Context, b Bind, l Link) error {
	if b.Control == nil || b.Interface == "" || b.IP.To4() == nil || !b.IP.IsGlobalUnicast() ||
		!tcpPublic(l.PeerIP) || len(l.Key) != 32 || l.Start.IsZero() {
		return errors.New("missing physical TCP session")
	}
	setup, cancel := context.WithDeadline(ctx, l.Start.Add(400*time.Millisecond))
	defer cancel()
	l.stage("tcp", "正在查询映射")
	st, err := tcpDial(setup, b, 0, tcpSTUN, nil)
	if err != nil {
		l.stage("tcp", "STUN 连接失败")
		return errors.New("TCP STUN unavailable")
	}
	defer st.Close()
	stop := context.AfterFunc(setup, func() { st.Close() })
	defer stop()
	mapped, err := tcpMapping(st)
	if err != nil {
		l.stage("tcp", "未取得映射")
		return errors.New("TCP STUN mapping unavailable")
	}
	port := st.LocalAddr().(*net.TCPAddr).Port
	if err = l.Send("tcp", tcpOffer(l, mapped)); err != nil {
		return err
	}
	l.stage("tcp", "等待对端映射")
	s, err := l.Receive(setup, "tcp")
	if err != nil {
		return err
	}
	peer, err := tcpTarget(l, s)
	if err != nil {
		l.stage("tcp", "对端映射不匹配")
		return err
	}
	select {
	case <-setup.Done():
		return setup.Err()
	case <-time.After(time.Until(l.Start)):
	}
	if !stop() {
		return setup.Err()
	}
	l.stage("tcp", "正在同时打开")
	c, err := tcpDial(ctx, b, port, peer.String(), l.tcpDetail)
	if err != nil {
		l.stage("tcp", "同时打开失败")
		return err
	}
	st.Close()
	l.stage("tcp", "等待有效回声")
	return tcpEcho(ctx, c, l)
}
