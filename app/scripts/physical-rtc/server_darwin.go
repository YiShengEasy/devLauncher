package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"os"
	"os/user"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
)

// Each process owns one peer. Pin the endpoints for the life of that peer.
type serverConfig struct {
	Version     int    `json:"version"`
	Remote      string `json:"remote"`
	Connect     string `json:"connect"`
	TurnHost    string `json:"turnHost"`
	PublicIP    string `json:"publicIP"`
	TurnEnabled *bool  `json:"turnEnabled,omitempty"`
}

var hostname = regexp.MustCompile(`^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`)

func (s *serverConfig) valid() bool {
	ip := net.ParseIP(s.PublicIP).To4()
	if s.Version != 1 || ip == nil || ip.String() != s.PublicIP || !ip.IsGlobalUnicast() || ip.IsPrivate() ||
		ip[0] == 0 || ip[0] >= 224 || ip[0] == 100 && ip[1]&0xc0 == 64 ||
		ip[0] == 192 && (ip[1] == 0 && ip[2] == 0 || ip[1] == 88 && ip[2] == 99) ||
		ip[0] == 198 && ip[1]&0xfe == 18 {
		return false
	}
	if s.Remote == s.Connect && strings.HasPrefix(s.Remote, "https://") {
		remote := strings.TrimPrefix(s.Remote, "https://")
		if strings.Contains(remote, ":") {
			host, port, err := net.SplitHostPort(remote)
			n, e := strconv.ParseUint(port, 10, 16)
			return err == nil && e == nil && n != 0 && n != 443 && strconv.FormatUint(n, 10) == port && remote == host+":"+port && host == s.TurnHost && (host == s.PublicIP || (len(host) <= 253 && hostname.MatchString(host) && strings.Trim(host[strings.LastIndexByte(host, '.')+1:], "0123456789-") != ""))
		}
	}
	if s.Remote == "https://"+s.PublicIP {
		return (s.Connect == s.Remote || s.Connect == s.Remote+":8443") && s.TurnHost == s.PublicIP
	}
	remote, ok := strings.CutPrefix(s.Remote, "https://")
	connect, secure := strings.CutPrefix(s.Connect, "https://")
	if !ok || !secure {
		return false
	}
	for _, host := range []string{remote, connect, s.TurnHost} {
		if len(host) > 253 || !hostname.MatchString(host) || strings.Trim(host[strings.LastIndexByte(host, '.')+1:], "0123456789-") == "" {
			return false
		}
	}
	return true
}

func loadServer() *serverConfig {
	home, err := os.UserHomeDir()
	if err != nil {
		// A desktop helper can be started with a cleared environment.
		current, e := user.Current()
		if e != nil {
			return nil
		}
		home = current.HomeDir
	}
	if !filepath.IsAbs(home) {
		return nil
	}
	path := filepath.Join(home, ".devlauncher", "server.json")
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() > 8192 || info.Mode().Perm()&0022 != 0 {
		return nil
	}
	meta, ok := info.Sys().(*syscall.Stat_t)
	if !ok || meta.Uid != uint32(os.Getuid()) {
		return nil
	}
	raw, err := io.ReadAll(io.LimitReader(f, 8193))
	if err != nil || len(raw) > 8192 {
		return nil
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	var cfg serverConfig
	if decoder.Decode(&cfg) != nil || decoder.Decode(new(any)) != io.EOF || !cfg.valid() {
		return nil
	}
	if profile, ok := os.LookupEnv("DEVLAUNCHER_SERVER_PROFILE"); ok {
		sum := sha256.Sum256([]byte(strings.Join([]string{"public-v1", cfg.Remote, cfg.Connect, cfg.TurnHost, cfg.PublicIP}, "\n")))
		if profile != hex.EncodeToString(sum[:]) {
			return nil
		}
	}
	return &cfg
}

func (s *serverConfig) uplink(connect bool) string {
	origin := s.Remote
	if connect {
		origin = s.Connect
	}
	if _, port, e := net.SplitHostPort(strings.TrimPrefix(origin, "https://")); e == nil {
		return net.JoinHostPort(s.PublicIP, port)
	}
	return s.PublicIP + ":443"
}

func (s *serverConfig) hasTurn() bool { return s != nil && (s.TurnEnabled == nil || *s.TurnEnabled) }

func (s *serverConfig) permits(q command) bool {
	// LAN offers from the local gateway contain no remote ICE candidates.
	// Only an authenticated public offer may supply a mapped or relay address.
	if !q.P2P {
		return q.URL == "" && !strings.Contains(strings.ToLower(q.SDP), "candidate:")
	}
	if s == nil {
		return false
	}
	if !s.hasTurn() {
		return q.URL == ""
	}
	return q.URL == "" ||
		q.URL == "turn:"+s.PublicIP+":3478?transport=udp" ||
		q.URL == "turn:"+s.PublicIP+":3478?transport=tcp" ||
		q.URL == "turns:"+s.TurnHost+":5349?transport=tcp"
}
