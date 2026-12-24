//go:build turnintegration

package main

import (
	"bytes"
	"encoding/json"
	"os"
	"testing"
)

// Only for a controlled SSH pipe into the WebRTC smoke test. No production
// directory access. Uses a fresh in-memory group, approved for this test only.
func TestLocalRelayPipe(t *testing.T) {
	out, err := os.Stdout.Stat()
	if err != nil || out.Mode()&os.ModeNamedPipe == 0 {
		t.Fatal("requires a pipe")
	}
	db, owner, token := directoryFixture(t)
	key, err := os.ReadFile("/run/devlauncher-connect/turn_secret")
	if err != nil {
		t.Fatal(err)
	}
	s := service{db: db, secret: bytes.TrimSpace(key)}
	code, err := invite(db, owner)
	if err != nil {
		t.Fatal(err)
	}
	phone, bearer, err := enrollHosted(db, code, "test", owner.ID)
	if err != nil || approve(db, owner, phone.ID) != nil || heartbeat(db, phone) != nil {
		t.Fatal("fixture")
	}
	status, result := s.handle("/v1/relay", "Bearer "+token, request{PeerToken: bearer, ID: phone.ID, Purpose: "data"}, true)
	if status != 200 {
		t.Fatal(status)
	}
	if err := json.NewEncoder(os.Stdout).Encode(result); err != nil {
		t.Fatal(err)
	}
}
