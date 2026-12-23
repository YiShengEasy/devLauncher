//go:build portalintegration

package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"encoding/pem"
	"net/http/httptest"
	"os/exec"
	"testing"
	"time"
)

// No production account, screen, device file, public tunnel or DNS is used.
func TestNodePortalPairing(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err = initDirectory(db); err != nil {
		t.Fatal(err)
	}
	code, err := bootstrap(db)
	if err != nil {
		t.Fatal(err)
	}
	owner, token, err := enroll(db, code, "Test")
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewTLSServer(&service{db: db})
	defer server.Close()
	cert := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})
	fixture, err := json.Marshal(map[string]any{
		"owner": owner, "token": token, "address": server.Listener.Addr().String(), "ca": string(cert),
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", "../app/codex-remote/tests/portal-integration.mjs")
	cmd.Stdin = bytes.NewReader(fixture)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("portal test: %v %s", err, out)
	}
}
