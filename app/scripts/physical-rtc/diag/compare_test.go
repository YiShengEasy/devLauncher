package diag

import (
	"context"
	"crypto/hmac"
	"net"
	"testing"
	"time"
)

func TestFilterComparison(t *testing.T) {
	for _, test := range []struct{ mode, want string }{{"cold", coldAccepted}, {"same", warmOnly}, {"changed", remapped}, {"bogus", noResponse}} {
		t.Run(test.mode, func(t *testing.T) {
			sock := func() *net.UDPConn {
				c, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
				if err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { c.Close() })
				return c
			}
			c, s := sock(), sock()
			key := make([]byte, 16)
			if test.mode == "cold" {
				s.WriteTo(filterProof(key, "cold"), c.LocalAddr())
			} else {
				s.WriteTo(filterProof([]byte("wrong key"), "cold"), c.LocalAddr())
				done := make(chan bool, 1)
				go func() {
					s.SetDeadline(time.Now().Add(2 * time.Second))
					var b [96]byte
					n, src, err := s.ReadFrom(b[:])
					if err != nil || !hmac.Equal(b[:n], filterProof(key, "request")) {
						done <- false
						return
					}
					_, err = s.WriteTo(filterProof(key, test.mode), src)
					done <- err == nil
				}()
				defer func() {
					if !<-done {
						t.Error("missing proof")
					}
				}()
			}
			if got := comparePackets(context.Background(), c, s.LocalAddr().(*net.UDPAddr), key); got != test.want {
				t.Fatal(got)
			}
		})
	}
}
func TestStageIsolation(t *testing.T) {
	m := metrics{report: Report{Stages: map[string]string{"udp": "正在查询映射", "rtc": "outside", "bad": "等待有效回声"}}}
	r := m.result()
	m.report.Stages["udp"] = "发送失败"
	got := safeStages(r.Stages)
	if len(got) != 1 || got["udp"] != "正在查询映射" {
		t.Fatal(got)
	}
}
