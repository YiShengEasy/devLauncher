package main

import (
	"bufio"
	"context"
	"encoding/hex"
	"encoding/json"
	"github.com/pion/stun/v4"
	"io"
	"net"
	"os"
	"path/filepath"
	"syscall"
	"time"

	"example.invalid/devlauncher/physical-rtc/diag"
)

// The parent owns the authorization pipe. EOF also stops an orphaned check.
func directCheck() {
	input := bufio.NewReader(os.Stdin)
	line, err := input.ReadString('\n')
	if err != nil || len(line) != 65 {
		return
	}
	auth := line[:64]
	if _, err = hex.DecodeString(auth); err != nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { io.Copy(io.Discard, input); cancel() }()
	output := json.NewEncoder(os.Stdout)
	write := func(r diag.Report) {
		r.Token = ""
		if output.Encode(r) != nil {
			cancel()
		}
	}
	first := true
	for ctx.Err() == nil {
		n, e := hardware()
		pause := 4 * time.Second
		if e == nil && n.primary.Name != "" && n.source.To4() != nil {
			b := diag.Bind{Network: "physical", IP: n.source.To4(), Interface: n.primary.Name, Control: bind(n.primary.Index)}
			addrs, _ := n.primary.Addrs()
			for _, a := range addrs {
				if ip, sub, err := net.ParseCIDR(a.String()); err == nil && ip.Equal(n.source) {
					b.Prefix, _ = sub.Mask.Size()
					break
				}
			}
			if n.primary.Name == "en0" {
				b.Lease = func(ctx context.Context, local *net.UDPAddr, reply func(string, *net.UDPAddr)) {
					approved := diagnosticRouter()
					if approved == "" {
						reply("unknown", nil)
						return
					}
					gatewayLease(ctx, n.primary, local, approved, func(state string, mapped *stun.XORMappedAddress) {
						var addr *net.UDPAddr
						if mapped != nil {
							addr = &net.UDPAddr{IP: mapped.IP, Port: mapped.Port}
						}
						reply(state, addr)
					})
				}
			}
			if first {
				first = false
				write(diag.Report{Status: n.primary.Name + " 入站自检", Mac: diag.PhysicalCheck(ctx, b, auth)})
			}
			r := diag.Check(ctx, b, auth, false, write)
			if r.Error != "" {
				write(r)
			} else {
				pause = time.Second
			}
			if r.Unpair {
				return
			}
		} else {
			write(diag.Report{Error: "物理 IPv4 不可用"})
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(pause):
		}
	}
}

// Only the local Mac can opt in, for this hardware gateway and a bounded test
// window. Validate the actual DHCP/ARP identity again before each lease.
func diagnosticRouter() string {
	bin, err := os.Executable()
	if err != nil {
		return ""
	}
	file := filepath.Join(filepath.Dir(filepath.Dir(bin)), "direct-check.gateway")
	info, err := os.Lstat(file)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() != 64 {
		return ""
	}
	meta, ok := info.Sys().(*syscall.Stat_t)
	age := time.Since(info.ModTime())
	if !ok || meta.Uid != uint32(os.Getuid()) || age < 0 || age > 24*time.Hour {
		return ""
	}
	data, err := os.ReadFile(file)
	if err != nil || len(data) != 64 {
		return ""
	}
	if _, err = hex.DecodeString(string(data)); err != nil {
		return ""
	}
	return string(data)
}
