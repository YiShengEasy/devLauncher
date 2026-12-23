package main

import (
	"database/sql"
	"encoding/json"
	"strings"
	"sync"
	"testing"
)

func directoryFixture(t *testing.T) (*sql.DB, Device, string) {
	t.Helper()
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	if err = initDirectory(db); err != nil {
		t.Fatal(err)
	}
	old, err := bootstrap(db)
	if err != nil {
		t.Fatal(err)
	}
	code, err := bootstrap(db)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := enroll(db, old, "wrong"); err == nil {
		t.Fatal("accepted rotated code")
	}
	owner, token, err := enroll(db, code, "Mac")
	if err != nil {
		t.Fatal(err)
	}
	if !owner.Owner || owner.Pending {
		t.Fatal("invalid owner")
	}
	if _, err = bootstrap(db); err == nil {
		t.Fatal("duplicate owner")
	}
	if got, err := authenticate(db, token); err != nil || got.ID != owner.ID {
		t.Fatal("auth", err)
	}
	return db, owner, token
}

func TestDirectoryApprovalAndRevocation(t *testing.T) {
	db, owner, token := directoryFixture(t)
	code, err := invite(db, owner)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := enroll(db, code, "bad\nname"); err == nil {
		t.Fatal("invalid name")
	}
	member, bearer, err := enroll(db, code, "Mac")
	if err != nil || !member.Pending {
		t.Fatal("not pending", err)
	}
	if _, err := authenticate(db, bearer); err == nil {
		t.Fatal("pending bearer usable")
	}
	if heartbeat(db, member) == nil || favorite(db, member, owner.ID, true) == nil || approve(db, member, member.ID) == nil {
		t.Fatal("pending permissions")
	}
	devices, err := listDevices(db, owner)
	if err != nil || len(devices) != 2 || !devices[1].Pending {
		t.Fatal("owner view", err)
	}
	data, err := json.Marshal(devices)
	if err != nil {
		t.Fatal(err)
	}
	for _, secret := range []string{owner.GroupID, token, bearer, code} {
		if strings.Contains(string(data), secret) {
			t.Fatal("secret exposed")
		}
	}
	if err := approve(db, owner, member.ID); err != nil {
		t.Fatal(err)
	}
	member, err = authenticate(db, bearer)
	if err != nil || member.Pending || member.ExpiresAt != owner.ExpiresAt || member.Online {
		t.Fatal("approved not yet connected", err)
	}
	if err := heartbeat(db, member); err != nil {
		t.Fatal(err)
	}
	if err := favorite(db, owner, member.ID, true); err != nil {
		t.Fatal(err)
	}
	devices, err = listDevices(db, owner)
	if err != nil || len(devices) != 2 || devices[0].ID != member.ID || !devices[0].Favorite || !devices[0].Online {
		t.Fatal("not sorted", err)
	}
	imposter := member
	imposter.Owner = true
	if _, err := invite(db, imposter); err == nil {
		t.Fatal("forged admin")
	}
	if revoke(db, member, owner.ID) == nil || revoke(db, owner, owner.ID) == nil {
		t.Fatal("removed owner")
	}
	if err := revoke(db, owner, member.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := authenticate(db, bearer); err == nil {
		t.Fatal("revoked bearer usable")
	}
	if _, err := listDevices(db, member); err == nil {
		t.Fatal("revoked member listed devices")
	}
	if heartbeat(db, member) == nil {
		t.Fatal("revoked heartbeat")
	}
	var count int
	if err := db.QueryRow("SELECT count(*) FROM favorites").Scan(&count); err != nil || count != 0 {
		t.Fatal("favorites not cleared")
	}
	if err := db.QueryRow("SELECT count(*) FROM directory_audit WHERE action='revoke'").Scan(&count); err != nil || count != 1 {
		t.Fatal("revocation not audited")
	}
}

func TestDirectoryExpiryAndSingleUse(t *testing.T) {
	db, owner, token := directoryFixture(t)
	code, err := invite(db, owner)
	if err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	successes := make(chan Device, 8)
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if d, _, err := enroll(db, code, "phone"); err == nil {
				successes <- d
			}
		}()
	}
	wg.Wait()
	if len(successes) != 1 {
		t.Fatal("unexpected enrollment count", len(successes))
	}
	member := <-successes
	if _, err := db.Exec("UPDATE devices SET expires_at=0 WHERE owner=0"); err != nil {
		t.Fatal(err)
	}
	if approve(db, owner, member.ID) == nil {
		t.Fatal("expired approval")
	}
	code, err = invite(db, owner)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("UPDATE invitations SET expires_at=0"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := enroll(db, code, "phone"); err == nil {
		t.Fatal("expired invite")
	}
	if _, err := db.Exec("UPDATE devices SET expires_at=0"); err != nil {
		t.Fatal(err)
	}
	if _, err := authenticate(db, token); err == nil {
		t.Fatal("expired bearer")
	}
	if _, err := bootstrap(db); err != nil {
		t.Fatal("cannot renew after expiry", err)
	}
}
