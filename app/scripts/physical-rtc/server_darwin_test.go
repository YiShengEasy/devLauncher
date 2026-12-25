package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestServerConfig(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	if loadServer() != nil {
		t.Fatal("unexpected default")
	}
	path := filepath.Join(os.Getenv("HOME"), ".devlauncher", "server.json")
	if err := os.Mkdir(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	save := func(raw string) {
		if err := os.WriteFile(path, []byte(raw), 0600); err != nil {
			t.Fatal(err)
		}
	}
	cfg := serverConfig{1, "https://remote.example.org", "https://connect.example.org", "turn.example.org", "192.0.2.11", nil}
	for _, bad := range []serverConfig{
		{2, cfg.Remote, cfg.Connect, cfg.TurnHost, cfg.PublicIP, nil},
		{1, cfg.Remote, cfg.Connect, cfg.TurnHost, "127.0.0.1", nil},
		{1, cfg.Remote, cfg.Connect, cfg.TurnHost, "10.0.0.1", nil},
		{1, cfg.Remote, cfg.Connect, cfg.TurnHost, "::ffff:192.0.2.11", nil},
		{1, cfg.Remote + "/", cfg.Connect, cfg.TurnHost, cfg.PublicIP, nil},
		{1, cfg.Remote, "https://foo@connect.example.org", cfg.TurnHost, cfg.PublicIP, nil},
		{1, cfg.Remote, cfg.Connect, "turn.example.org:5349", cfg.PublicIP, nil},
		{1, "https://192.0.2.11", "https://192.0.2.11:443", "192.0.2.11", "192.0.2.11", nil},
	} {
		raw, _ := json.Marshal(bad)
		save(string(raw))
		if loadServer() != nil {
			t.Fatalf("accepted %+v", bad)
		}
	}
	raw, _ := json.Marshal(cfg)
	save(string(raw) + "{}")
	if loadServer() != nil {
		t.Fatal("accepted trailing data")
	}
	save(string(raw))
	got := loadServer()
	if got == nil || *got != cfg || got.uplink(true) != "192.0.2.11:443" {
		t.Fatal("domain configuration")
	}
	t.Run("profile", func(t *testing.T) {
		t.Setenv("DEVLAUNCHER_SERVER_PROFILE", "8a2added6be525bc325785f342913e4ce659af5d0cf91305cf573429181a9d51")
		if loadServer() == nil {
			t.Fatal("expected matching profile")
		}
		t.Setenv("DEVLAUNCHER_SERVER_PROFILE", "different")
		if loadServer() != nil {
			t.Fatal("accepted changed profile")
		}
	})
	if os.Chmod(path, 0666) != nil || loadServer() != nil {
		t.Fatal("writable config accepted")
	}
	if os.Chmod(path, 0600) != nil {
		t.Fatal("chmod")
	}
	cfg.Remote = "https://" + cfg.PublicIP
	cfg.Connect = cfg.Remote + ":8443"
	cfg.TurnHost = cfg.PublicIP
	raw, _ = json.Marshal(cfg)
	save(string(raw))
	got = loadServer()
	if got == nil || *got != cfg || got.uplink(true) != "192.0.2.11:8443" || got.uplink(false) != "192.0.2.11:443" {
		t.Fatal("ip configuration")
	}
	for _, host := range []string{"office.example.org", cfg.PublicIP} {
		enabled := false
		cfg.Remote = "https://" + host
		cfg.Connect = cfg.Remote
		cfg.TurnHost = host
		cfg.TurnEnabled = &enabled
		raw, _ = json.Marshal(cfg)
		save(string(raw))
		got = loadServer()
		if got == nil || got.uplink(true) != "192.0.2.11:443" || got.hasTurn() || !got.permits(command{P2P: true}) || got.permits(command{P2P: true, URL: "turn:192.0.2.11:3478?transport=udp"}) {
			t.Fatal("standard mode")
		}
	}
	for _, host := range []string{"office.example.org", "192.0.2.11"} {
		cfg.TurnHost = host
		for _, port := range []string{"0", "443", "65536", "17443", "9000/", "08080"} {
			cfg.Remote = "https://" + host + ":" + port
			cfg.Connect = cfg.Remote
			if cfg.valid() != (port == "17443") {
				t.Fatal("validation", cfg.Remote)
			}
			if cfg.valid() && (cfg.uplink(false) != "192.0.2.11:17443" || cfg.uplink(true) != cfg.uplink(false)) {
				t.Fatal("wrong uplink")
			}
		}
	}
	if os.Rename(path, path+".real") != nil || os.Symlink(path+".real", path) != nil || loadServer() != nil {
		t.Fatal("symlink accepted")
	}
}

func TestEndpointScope(t *testing.T) {
	var missing *serverConfig
	if !missing.permits(command{SDP: "v=0\r\n"}) || missing.permits(command{P2P: true}) || missing.permits(command{URL: "turn:invalid"}) ||
		missing.permits(command{SDP: "a=candidate:2 1 udp 123 192.0.2.11 55000 typ host"}) {
		t.Fatal("unconfigured public endpoint")
	}
	n := &physicalNet{}
	if mux, _ := n.directMux(false, ""); mux != nil {
		t.Fatal("unconfigured STUN")
	}
	if _, err := n.ResolveTCPAddr("tcp4", "192.0.2.11:3478"); err == nil {
		t.Fatal("unconfigured TURN")
	}
	cfg := &serverConfig{1, "https://remote.example.org", "https://connect.example.org", "turn.example.org", "192.0.2.11", nil}
	n.server = cfg
	for _, url := range []string{"", "turn:192.0.2.11:3478?transport=udp", "turn:192.0.2.11:3478?transport=tcp", "turns:turn.example.org:5349?transport=tcp"} {
		if !cfg.permits(command{P2P: true, URL: url}) {
			t.Fatal("rejected endpoint", url)
		}
	}
	if cfg.permits(command{P2P: true, URL: "turn:192.0.2.12:3478?transport=udp"}) {
		t.Fatal("accepted unknown endpoint")
	}
	if dst, err := n.ResolveTCPAddr("tcp4", "turn.example.org:5349"); err != nil || dst.String() != "192.0.2.11:5349" {
		t.Fatal("wrong TLS destination")
	}
}
