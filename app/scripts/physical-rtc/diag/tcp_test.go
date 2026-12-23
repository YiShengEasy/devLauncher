package diag

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"os"
	"os/exec"
	"runtime"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/pion/stun/v4"
	"golang.org/x/sys/unix"
)

func TestTCPOpenReason(t *testing.T) {
	if got := tcpOpenReason(nil); got != "connected" {
		t.Fatalf("successful open classified as %q", got)
	}
	for _, tc := range []struct {
		cause error
		want  string
	}{
		{context.Canceled, "cancelled"},
		{context.DeadlineExceeded, "timeout"},
		{os.ErrDeadlineExceeded, "timeout"},
		{syscall.ETIMEDOUT, "timeout"},
		{syscall.ECONNREFUSED, "refused"},
		{syscall.ECONNRESET, "reset"},
		{syscall.ENETUNREACH, "unreachable"},
		{syscall.EHOSTUNREACH, "unreachable"},
		{syscall.ENETDOWN, "unreachable"},
		{syscall.EHOSTDOWN, "unreachable"},
		{syscall.EADDRINUSE, "in_use"},
		{syscall.EADDRNOTAVAIL, "no_address"},
		{syscall.EPERM, "denied"},
		{syscall.EACCES, "denied"},
		{errors.New("unclassified endpoint details"), "other"},
	} {
		err := &net.OpError{Op: "dial", Net: "tcp4",
			Addr: &net.TCPAddr{IP: net.IPv4(192, 0, 2, 1), Port: 51234},
			Err:  os.NewSyscallError("connect", tc.cause)}
		if got := tcpOpenReason(err); got != tc.want {
			t.Errorf("got %q, want %q", got, tc.want)
		}
	}
}

func TestTCPDialDetail(t *testing.T) {
	// Fail during socket setup before sending a SYN.
	b := Bind{IP: net.IPv4(127, 0, 0, 1), Control: func(_, _ string, _ syscall.RawConn) error {
		return os.NewSyscallError("bind", syscall.EADDRINUSE)
	}}
	calls := 0
	c, err := tcpDial(context.Background(), b, 51234, "127.0.0.1:51235", func(reason string, elapsed time.Duration) {
		calls++
		if reason != "in_use" || elapsed < 0 {
			t.Fatalf("invalid open detail %q %v", reason, elapsed)
		}
	})
	if c != nil || err == nil || err.Error() != "tcp4 connect failed" || calls != 1 {
		t.Fatal("expected one sanitized callback and a generic dial error")
	}
}

func TestTCPMappingEn0(t *testing.T) {
	if runtime.GOOS != "darwin" || os.Getenv("DL_TCP_STUN_TEST") != "en0" {
		t.Skip("optional en0 TCP Binding check")
	}
	info, err := exec.Command("/usr/sbin/ioreg", "-r", "-c", "IOEthernetInterface", "-l").Output()
	if err != nil || !bytes.Contains(info, []byte(`"BSD Name" = "en0"`)) {
		t.Fatal("en0 must be physical")
	}
	it, err := net.InterfaceByName("en0")
	if err != nil || it.Flags&net.FlagUp == 0 || it.Flags&(net.FlagPointToPoint|net.FlagLoopback) != 0 {
		t.Fatal("en0 unavailable")
	}
	ips, err := it.Addrs()
	if err != nil {
		t.Fatal(err)
	}
	b := Bind{Interface: "en0", Control: func(_, _ string, c syscall.RawConn) error {
		const ipBoundIF = 25 // Darwin IP_BOUND_IF.
		var optErr error
		err := c.Control(func(fd uintptr) {
			optErr = unix.SetsockoptInt(int(fd), unix.IPPROTO_IP, ipBoundIF, it.Index)
			if optErr == nil {
				actual, e := unix.GetsockoptInt(int(fd), unix.IPPROTO_IP, ipBoundIF)
				if e != nil || actual != it.Index {
					optErr = syscall.EINVAL
				}
			}
		})
		if err != nil {
			return err
		}
		return optErr
	}}
	for _, a := range ips {
		if ip, _, err := net.ParseCIDR(a.String()); err == nil && ip.To4() != nil && ip.IsGlobalUnicast() {
			b.IP = ip.To4()
			break
		}
	}
	if b.IP == nil {
		t.Fatal("no IPv4 on en0")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	c, err := tcpDial(ctx, b, 0, tcpSTUN, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	deadline, _ := ctx.Deadline()
	c.SetDeadline(deadline)
	mapped, err := tcpMapping(c)
	if err != nil {
		t.Fatal("TCP STUN binding unavailable")
	}
	port := c.LocalAddr().(*net.TCPAddr).Port
	t.Log("TCP STUN mapped on en0, preserved port:", mapped.Port == port)
	if os.Getenv("DL_TCP_REUSE_TEST") != "en0" {
		return
	}
	// Compare the exact same source binding with a known working TLS service
	// on our broker, while the first STUN connection is still active.
	probe, err := tcpDial(ctx, b, port, "192.0.2.10:443", func(why string, elapsed time.Duration) {
		t.Log("concurrent TCP source reuse:", why, elapsed.Milliseconds(), "ms")
	})
	if err != nil {
		t.Fatal("TCP source reuse failed")
	}
	defer probe.Close()
	secure := tls.Client(probe, &tls.Config{ServerName: "remote.example.invalid", MinVersion: tls.VersionTLS12})
	if secure.HandshakeContext(ctx) != nil {
		t.Fatal("TLS service verification failed")
	}
	if probe.LocalAddr().(*net.TCPAddr).Port != port {
		t.Fatal("port changed")
	}
	t.Log("same en0 port verified with TLS service")
}

func TestTCPMappingFraming(t *testing.T) {
	for _, wrong := range []bool{false, true} {
		a, b := net.Pipe()
		a.SetDeadline(time.Now().Add(2 * time.Second))
		go func() {
			defer b.Close()
			var req [20]byte
			if _, err := io.ReadFull(b, req[:]); err != nil {
				return
			}
			tx := [12]byte(req[8:])
			if wrong {
				tx[2] ^= 1
			}
			answer := stun.MustBuild(stun.NewTransactionIDSetter(tx), stun.BindingSuccess, &stun.XORMappedAddress{IP: net.IPv4(192, 0, 2, 10), Port: 51234})
			for _, part := range [][]byte{answer.Raw[:3], answer.Raw[3:23], answer.Raw[23:]} {
				if _, err := b.Write(part); err != nil {
					return
				}
			}
		}()
		res, err := tcpMapping(a)
		a.Close()
		if wrong && err == nil {
			t.Fatal("wrong transaction accepted")
		}
		if !wrong && (err != nil || res.String() != "192.0.2.10:51234") {
			t.Fatal("valid split frame rejected")
		}
	}
}

func TestTCPTarget(t *testing.T) {
	key := bytes.Repeat([]byte{42}, 32)
	peer := Link{Phone: true, Key: key}
	local := Link{Key: key, PeerIP: net.IPv4(192, 0, 2, 10)}
	a := &net.TCPAddr{IP: local.PeerIP, Port: 51234}
	ok := tcpOffer(peer, a)
	if got, err := tcpTarget(local, ok); err != nil || got.String() != a.String() {
		t.Fatal("valid offer rejected")
	}
	for _, invalid := range []string{ok[1:], tcpOffer(local, a), tcpOffer(Link{Key: make([]byte, 32), Phone: true}, a),
		tcpOffer(peer, &net.TCPAddr{IP: local.PeerIP, Port: 443}),
		tcpOffer(peer, &net.TCPAddr{IP: net.IPv4(223, 6, 255, 129), Port: 51234})} {
		if _, err := tcpTarget(local, invalid); err == nil {
			t.Fatal("invalid offer accepted")
		}
	}
	for _, addr := range []string{"127.0.0.1", "10.1.2.3", "100.64.1.1", "169.254.0.10", "2001:db8::1", "239.0.0.1", "192.0.2.1"} {
		if tcpPublic(net.ParseIP(addr)) {
			t.Fatal("accepted non-public IPv4")
		}
	}
}

func TestTCPEcho(t *testing.T) {
	for _, wrong := range []bool{false, true} {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		a, b := net.Pipe()
		var wg sync.WaitGroup
		var counts [2]int
		var mu sync.Mutex
		for i, c := range []net.Conn{a, b} {
			wg.Add(1)
			go func() {
				defer wg.Done()
				key := make([]byte, 32)
				if wrong {
					key[0] = byte(i)
				}
				tcpEcho(ctx, c, Link{Phone: i == 1, Key: key, Sample: func(p string, d time.Duration) {
					mu.Lock()
					defer mu.Unlock()
					if p != "tcp" || d <= 0 {
						t.Error("invalid sample")
					}
					counts[i]++
					if counts[0] >= 3 && counts[1] >= 3 {
						cancel()
					}
				}})
			}()
		}
		wg.Wait()
		cancel()
		if wrong && counts != [2]int{} || !wrong && (counts[0] < 3 || counts[1] < 3) {
			t.Fatalf("wrong=%v samples=%v", wrong, counts)
		}
	}
}
