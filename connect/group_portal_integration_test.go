//go:build portalintegration

package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"encoding/pem"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"testing"
	"time"
)

// No application data, external services or production credentials.
func TestScopedNodePortals(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := initDirectory(db); err != nil {
		t.Fatal(err)
	}
	s := &service{db: db, groupLab: true}
	members := []reply{}
	for _, n := range []int{3, 2} {
		owner, token := testGroup(t, db)
		members = append(members, reply{"device": owner, "token": token})
		for i := 1; i < n; i++ {
			d, key := testApplicant(t, db, owner)
			if err := approve(db, owner, d.ID); err != nil {
				t.Fatal(err)
			}
			d, err = authenticate(db, key)
			if err != nil {
				t.Fatal(err)
			}
			members = append(members, reply{"device": d, "token": key})
		}
	}
	// The same temporary TLS listener serves the built viewer and its API.
	// No service worker, shell proxy or external application is required.
	mux := http.NewServeMux()
	mux.Handle("/desktop/", http.StripPrefix("/desktop/", http.FileServer(http.Dir("../app/codex-remote/dist/desktop"))))
	mux.Handle("/desktop/ws", s)
	mux.Handle("/", s)
	server := httptest.NewTLSServer(mux)
	defer server.Close()
	defer func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		for _, r := range s.routes.sessions {
			s.closeRoute(r)
		}
		for slot := range s.portals {
			slot.close()
		}
	}()
	data, err := json.Marshal(reply{"members": members, "address": server.Listener.Addr().String(),
		"ca": string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw}))})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "node", "../app/codex-remote/tests/group-portal-integration.mjs")
	cmd.Stdin = bytes.NewReader(data)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("group portals: %v %s", err, out)
	} else {
		t.Logf("%s", out)
	}
}
