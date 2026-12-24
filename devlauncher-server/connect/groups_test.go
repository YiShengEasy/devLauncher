package main

import (
	"database/sql"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

func testGroup(t *testing.T, db *sql.DB) (Device, string) {
	t.Helper()
	code, err := bootstrapGroup(db)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err = enroll(db, code, "Mac"); err == nil {
		t.Fatal("v2 bootstrap accepted by v1")
	}
	owner, bearer, err := enrollGroup(db, code, "Mac")
	if err != nil || !owner.Owner || owner.Pending || legacyPortalOwner(db, owner) {
		t.Fatal("incorrect new owner", err)
	}
	if _, _, err := enrollGroup(db, code, "Mac"); err == nil {
		t.Fatal("replayed group bootstrap")
	}
	return owner, bearer
}

func testApplicant(t *testing.T, db *sql.DB, owner Device) (Device, string) {
	t.Helper()
	code, err := invite(db, owner)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := enrollGroup(db, code, "Mac"); err == nil {
		t.Fatal("member code created owner")
	}
	applicant, bearer, err := enroll(db, code, "Mac")
	if err != nil || !applicant.Pending {
		t.Fatal("pending member", err)
	}
	return applicant, bearer
}

func checkRevision(t *testing.T, db *sql.DB, group string, want int64) {
	t.Helper()
	if got, err := groupRevision(db, group); err != nil || got != want {
		t.Fatalf("revision got %d want %d: %v", got, want, err)
	}
}

func TestGroupsSameNamesAndScopedLifecycle(t *testing.T) {
	db, a, ta := directoryFixture(t)
	b, tb := testGroup(t, db)
	if !legacyPortalOwner(db, a) || a.GroupID == b.GroupID {
		t.Fatal("mixed group identities")
	}
	x, tx := testApplicant(t, db, a)
	y, ty := testApplicant(t, db, b)
	if approve(db, a, y.ID) == nil || approve(db, b, x.ID) == nil || revoke(db, a, y.ID) == nil {
		t.Fatal("cross-group administration")
	}
	if err := approve(db, a, x.ID); err != nil {
		t.Fatal(err)
	}
	if err := approve(db, b, y.ID); err != nil {
		t.Fatal(err)
	}
	if favorite(db, x, y.ID, true) == nil || favorite(db, a, b.ID, false) == nil {
		t.Fatal("cross-group favorite")
	}
	if err := favorite(db, y, b.ID, true); err != nil {
		t.Fatal(err)
	}
	if err := heartbeat(db, x); err != nil {
		t.Fatal(err)
	}
	for _, viewer := range []Device{a, b, x, y} {
		devices, err := listDevices(db, viewer)
		if err != nil || len(devices) != 2 {
			t.Fatal("wrong directory length", err)
		}
		for _, d := range devices {
			if d.GroupID != viewer.GroupID || d.Name != "Mac" || d.Favorite != (viewer.ID == y.ID && d.ID == b.ID) {
				t.Fatal("leaked directory or favorite")
			}
		}
	}
	code, err := invite(db, b)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := enrollHosted(db, code, "Phone", x.ID); err == nil {
		t.Fatal("cross-group relay host")
	}
	if err := revoke(db, a, x.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := authenticate(db, tx); err == nil {
		t.Fatal("revoked member still authenticated")
	}
	checkRevision(t, db, a.GroupID, 2)
	checkRevision(t, db, b.GroupID, 1)
	if _, err := leave(db, ta); err != nil {
		t.Fatal(err)
	}
	if _, err := groupRevision(db, a.GroupID); err == nil {
		t.Fatal("departed group still active")
	}
	if _, err := authenticate(db, tb); err != nil {
		t.Fatal("other owner affected", err)
	}
	if _, _, err := enrollHosted(db, code, "Phone", y.ID); err != nil {
		t.Fatal("other invitation affected", err)
	}
	if _, err := leave(db, ty); err != nil {
		t.Fatal(err)
	}
	checkRevision(t, db, b.GroupID, 2)
	if _, err := bootstrap(db); err == nil {
		t.Fatal("v1 bootstrap bypassed live v2 group")
	}
}

func TestGroupsTransferAndRecover(t *testing.T) {
	db, a, ta := directoryFixture(t)
	b, tb := testGroup(t, db)
	x, tx := testApplicant(t, db, a)
	phone, tp, err := linkPhone(db, a, "Phone")
	if err != nil {
		t.Fatal(err)
	}
	if isDirectoryHost(db, phone) || isDirectoryHost(db, x) {
		t.Fatal("phone or pending member can register as host")
	}
	for _, d := range []Device{a, x, b, phone} {
		if transferGroup(db, a, d.ID) == nil {
			t.Fatal("invalid ownership transfer")
		}
	}
	if err := approve(db, a, x.ID); err != nil {
		t.Fatal(err)
	}
	if !isDirectoryHost(db, x) {
		t.Fatal("approved computer blocked")
	}
	if _, err := issueRecovery(db, x); err == nil {
		t.Fatal("non-owner recovery")
	}
	stale, err := issueRecovery(db, a)
	if err != nil {
		t.Fatal(err)
	}
	pending, _ := testApplicant(t, db, a)
	inviteCode, err := invite(db, a)
	if err != nil {
		t.Fatal(err)
	}
	if err := transferGroup(db, a, x.ID); err != nil {
		t.Fatal(err)
	}
	checkRevision(t, db, a.GroupID, 2)
	if _, _, err := enroll(db, inviteCode, "Mac"); err == nil {
		t.Fatal("stale invitation")
	}
	if _, _, err := recoverGroup(db, stale, "Mac"); err == nil {
		t.Fatal("stale recovery key")
	}
	if _, err := invite(db, a); err == nil {
		t.Fatal("old owner retained powers")
	}
	if legacyPortalOwner(db, a) || legacyPortalOwner(db, x) {
		t.Fatal("legacy portal followed transfer")
	}
	x, err = authenticate(db, tx)
	if err != nil || !x.Owner || x.ExpiresAt != a.ExpiresAt {
		t.Fatal("new owner invalid", err)
	}
	if err := approve(db, x, pending.ID); err == nil {
		t.Fatal("inherited pending approval")
	}
	if err := favorite(db, x, a.ID, true); err != nil {
		t.Fatal(err)
	}
	old, err := issueRecovery(db, x)
	if err != nil {
		t.Fatal(err)
	}
	code, err := issueRecovery(db, x)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := recoverGroup(db, old, "Mac"); err == nil {
		t.Fatal("rotated key usable")
	}
	if _, err := authenticate(db, code); err == nil {
		t.Fatal("recovery token used as bearer")
	}
	if _, _, err := recoverGroup(db, code, ""); err == nil {
		t.Fatal("invalid name accepted")
	}
	restored, credential, err := recoverGroup(db, code, "Replacement")
	if err != nil || !restored.Owner || restored.GroupID != a.GroupID || restored.ExpiresAt != a.ExpiresAt || restored.ID == x.ID {
		t.Fatal("recovery changed group or expiry", err)
	}
	if _, _, err := recoverGroup(db, code, "Another"); err == nil {
		t.Fatal("replayed recovery")
	}
	for _, token := range []string{ta, tx, tp} {
		if _, err := authenticate(db, token); err == nil {
			t.Fatal("old grant survived recovery")
		}
	}
	for _, token := range []string{credential, tb} {
		if _, err := authenticate(db, token); err != nil {
			t.Fatal(err)
		}
	}
	checkRevision(t, db, b.GroupID, 1)
	checkRevision(t, db, a.GroupID, 3)
	if rows, err := listDevices(db, restored); err != nil || len(rows) != 1 {
		t.Fatal("stale group members", err)
	}
	for _, table := range []string{"favorites", "relay_bindings", "directory_clients"} {
		var n int
		if err := db.QueryRow("SELECT count(*) FROM " + table).Scan(&n); err != nil || n != 0 {
			t.Fatal("stale dependencies", table, err)
		}
	}
}

func TestGroupsConcurrentCreateAndExpiry(t *testing.T) {
	db, _, _ := directoryFixture(t)
	codes := make([]string, 2)
	for i := range codes {
		code, err := bootstrapGroup(db)
		if err != nil {
			t.Fatal(err)
		}
		codes[i] = code
	}
	var wg sync.WaitGroup
	winners := make(chan Device, 16)
	for _, code := range codes {
		for range 8 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if d, _, err := enrollGroup(db, code, "Mac"); err == nil {
					winners <- d
				}
			}()
		}
	}
	wg.Wait()
	if len(winners) != 2 {
		t.Fatal("unexpected successful redemptions", len(winners))
	}
	a, b := <-winners, <-winners
	if a.GroupID == b.GroupID {
		t.Fatal("reused group ID")
	}
	d, token := testApplicant(t, db, a)
	if err := approve(db, a, d.ID); err != nil {
		t.Fatal(err)
	}
	key, err := issueRecovery(db, a)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("UPDATE devices SET expires_at=0 WHERE id=?", a.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := authenticate(db, token); err == nil {
		t.Fatal("expired group authenticated")
	}
	if heartbeat(db, d) == nil || isDirectoryHost(db, d) {
		t.Fatal("stale host")
	}
	if _, _, err := recoverGroup(db, key, "Mac"); err == nil {
		t.Fatal("expired group renewed")
	}
	checkRevision(t, db, b.GroupID, 1)
	code, err := bootstrapGroup(db)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("UPDATE group_bootstraps SET expires_at=0"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := enrollGroup(db, code, "Mac"); err == nil {
		t.Fatal("expired creation code accepted")
	}
}

func TestGroupsRestoreLegacySnapshot(t *testing.T) {
	// Construct the legacy layout by hand to avoid testing migration with the new schema.
	legacy, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer legacy.Close()
	path := filepath.Join(t.TempDir(), "restored.db")
	token := directoryRandom(32)
	end := time.Now().Add(time.Hour).UnixMilli()
	_, err = legacy.Exec(`
 CREATE TABLE devices(id TEXT PRIMARY KEY,group_id TEXT NOT NULL,name TEXT NOT NULL,owner INTEGER NOT NULL,pending INTEGER NOT NULL,token_hash BLOB UNIQUE NOT NULL,expires_at INTEGER NOT NULL,last_seen INTEGER NOT NULL);
 CREATE TABLE directory_audit(at INTEGER NOT NULL,action TEXT NOT NULL,actor TEXT NOT NULL,target TEXT NOT NULL);
 INSERT INTO devices VALUES('legacy-host','legacy-group','Mac',1,0,?,?,0);`, directoryHash(token), end)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := legacy.Exec("INSERT INTO directory_audit VALUES(?, 'enroll', 'legacy-host','')", time.Now().UnixMilli()); err != nil {
		t.Fatal(err)
	}
	if _, err := legacy.Exec("VACUUM INTO ?", path); err != nil {
		t.Fatal(err)
	}
	var other Device
	for i := 0; i < 2; i++ {
		db, err := sql.Open("sqlite", path)
		if err != nil {
			t.Fatal(err)
		}
		if err := initDirectory(db); err != nil {
			t.Fatal(err)
		}
		owner, err := authenticate(db, token)
		if err != nil || owner.ID != "legacy-host" || owner.GroupID != "legacy-group" || owner.ExpiresAt != end || !legacyPortalOwner(db, owner) {
			t.Fatal("lost old identity", err)
		}
		if i == 0 {
			other, _ = testGroup(t, db)
		}
		if legacyPortalOwner(db, other) {
			t.Fatal("new group allowed on legacy portal")
		}
		checkRevision(t, db, other.GroupID, 1)
		var n int
		if err := db.QueryRow("SELECT count(*) FROM directory_audit WHERE group_id IS NULL").Scan(&n); err != nil || n != 0 {
			t.Fatal("missing audit scope", err)
		}
		if err := db.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestGroupsBootstrapOrderAndPurpose(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := initDirectory(db); err != nil {
		t.Fatal(err)
	}
	newCode, err := bootstrapGroup(db)
	if err != nil {
		t.Fatal(err)
	}
	oldCode, err := bootstrap(db)
	if err != nil {
		t.Fatal(err)
	}
	for _, code := range []string{oldCode, newCode} {
		if _, _, err := enrollMember(db, code, "Mac", ""); err == nil {
			t.Fatal("bootstrap accepted for member enrollment")
		}
	}
	if _, _, err := enrollGroup(db, oldCode, "Mac"); err == nil {
		t.Fatal("legacy bootstrap accepted for group creation")
	}
	owner, token, err := enrollGroup(db, newCode, "Mac")
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := enroll(db, oldCode, "Mac"); err == nil {
		t.Fatal("legacy bootstrap bypassed occupied directory")
	}
	if err := initDirectory(db); err != nil {
		t.Fatal(err)
	}
	if legacyPortalOwner(db, owner) {
		t.Fatal("restart converted only group to legacy")
	}
	inviteCode, err := invite(db, owner)
	if err != nil {
		t.Fatal(err)
	}
	member, bearer, err := enrollMember(db, inviteCode, "Mac", "")
	if err != nil || !member.Pending {
		t.Fatal("join failed", err)
	}
	next, err := invite(db, owner)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := leave(db, bearer); err != nil {
		t.Fatal(err)
	}
	checkRevision(t, db, owner.GroupID, 1)
	if _, _, err := enrollMember(db, next, "Mac", ""); err != nil {
		t.Fatal("pending self-withdrawal disrupted invitation", err)
	}
	if _, err := leave(db, token); err != nil {
		t.Fatal(err)
	}
	if _, _, err := enroll(db, oldCode, "Mac"); err == nil {
		t.Fatal("legacy bootstrap revived after last group dissolved")
	}
	fresh, err := bootstrap(db)
	if err != nil {
		t.Fatal(err)
	}
	legacy, _, err := enroll(db, fresh, "Mac")
	if err != nil || !legacyPortalOwner(db, legacy) {
		t.Fatal("fresh empty-directory bootstrap failed", err)
	}
}

func TestGroupsCapacityIsLocal(t *testing.T) {
	db, a, _ := directoryFixture(t)
	b, _ := testGroup(t, db)
	for i := 1; i < groupMemberLimit; i++ {
		if _, _, err := linkPhone(db, a, "Phone"); err != nil {
			t.Fatal(err)
		}
	}
	if _, _, err := linkPhone(db, a, "Phone"); err == nil {
		t.Fatal("local pairing over capacity")
	}
	code, err := invite(db, a)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := enrollMember(db, code, "Mac", ""); err == nil {
		t.Fatal("pending enrollment over capacity")
	}
	if _, _, err := linkPhone(db, b, "Phone"); err != nil {
		t.Fatal("other group blocked", err)
	}
}
