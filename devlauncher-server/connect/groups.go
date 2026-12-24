package main

import (
	"database/sql"
	"strings"
	"time"
)

// Count unapproved applicants too, so the invitation flow cannot exceed the
// same per-group budget as the local pairing shortcut.
const groupMemberLimit = 64

// The unique owner row supplies the group's deadline, also after a transfer.
// Use alongside a devices d predicate. All access expires even before pruning.
const liveGroup = `EXISTS (SELECT 1 FROM directory_groups g
 JOIN devices o ON o.group_id=g.group_id AND o.owner=1
 WHERE g.group_id=d.group_id AND o.pending=0 AND o.expires_at>?)`

func migrateGroups(tx *sql.Tx, now int64) error {
	// Scope only audit records that can be attributed to a known device.
	// Historical rows whose subjects have disappeared remain operator-only.
	var n int
	if err := tx.QueryRow("SELECT count(*) FROM pragma_table_info('directory_audit') WHERE name='group_id'").Scan(&n); err != nil {
		return err
	}
	if n == 0 {
		if _, err := tx.Exec(`ALTER TABLE directory_audit ADD COLUMN group_id TEXT;
 UPDATE directory_audit SET group_id=(SELECT group_id FROM devices WHERE id=directory_audit.actor);`); err != nil {
			return err
		}
	}
	_, err := tx.Exec(`
 CREATE TABLE IF NOT EXISTS directory_groups(
 group_id TEXT PRIMARY KEY, legacy INTEGER NOT NULL DEFAULT 0,
 revision INTEGER NOT NULL DEFAULT 1, recovery_hash BLOB UNIQUE);
 CREATE TABLE IF NOT EXISTS temporary_members(id TEXT PRIMARY KEY);
 CREATE TRIGGER IF NOT EXISTS clear_temporary_member AFTER DELETE ON devices BEGIN
 DELETE FROM temporary_members WHERE id=old.id;
 END;
 CREATE TABLE IF NOT EXISTS group_renewals(
 group_id TEXT PRIMARY KEY, renewal_hash BLOB UNIQUE NOT NULL);
 CREATE TABLE IF NOT EXISTS group_join_codes(
 group_id TEXT PRIMARY KEY, code_hash BLOB UNIQUE NOT NULL,
 salt BLOB NOT NULL, password_hash BLOB NOT NULL);
 CREATE TABLE IF NOT EXISTS group_join_requests(
 id TEXT PRIMARY KEY, group_id TEXT NOT NULL);
 CREATE TRIGGER IF NOT EXISTS clear_join_requests AFTER DELETE ON devices BEGIN
 DELETE FROM group_join_requests WHERE id=old.id;
 END;
 CREATE TRIGGER IF NOT EXISTS clear_join_approved AFTER UPDATE OF pending ON devices WHEN new.pending=0 BEGIN
 DELETE FROM group_join_requests WHERE id=new.id;
 END;
 CREATE TRIGGER IF NOT EXISTS clear_join_credentials AFTER DELETE ON directory_groups BEGIN
 DELETE FROM group_join_codes WHERE group_id=old.group_id;
 DELETE FROM group_renewals WHERE group_id=old.group_id;
 END;
 CREATE TABLE IF NOT EXISTS group_bootstraps(
 group_id TEXT PRIMARY KEY, code_hash BLOB UNIQUE NOT NULL, expires_at INTEGER NOT NULL);
 CREATE UNIQUE INDEX IF NOT EXISTS directory_one_legacy ON directory_groups(legacy) WHERE legacy=1;
 CREATE UNIQUE INDEX IF NOT EXISTS directory_one_owner ON devices(group_id) WHERE owner=1;
 CREATE INDEX IF NOT EXISTS directory_members ON devices(group_id, expires_at);
 CREATE INDEX IF NOT EXISTS directory_audit_by_group ON directory_audit(group_id,at);
 INSERT INTO directory_groups(group_id,legacy)
 SELECT group_id, (SELECT count(*) FROM devices WHERE owner=1)=1
 FROM devices WHERE owner=1 ON CONFLICT(group_id) DO NOTHING;
 -- A phone stays a client even when its original relay host is removed.
 CREATE TABLE IF NOT EXISTS directory_clients(id TEXT PRIMARY KEY);
 INSERT OR IGNORE INTO directory_clients SELECT phone FROM relay_bindings;
 CREATE TRIGGER IF NOT EXISTS mark_directory_client AFTER INSERT ON relay_bindings BEGIN
 INSERT OR IGNORE INTO directory_clients VALUES(new.phone);
 END;
 CREATE TRIGGER IF NOT EXISTS clear_directory_client AFTER DELETE ON devices BEGIN
 DELETE FROM directory_clients WHERE id=old.id;
 END;`)
	if err != nil {
		return err
	}
	return directoryPrune(tx, now)
}

func legacyPortalOwner(db *sql.DB, d Device) bool {
	var one int
	return db.QueryRow(`SELECT 1 FROM devices d JOIN directory_groups g ON d.group_id=g.group_id
 WHERE d.id=? AND d.group_id=? AND d.owner=1 AND d.pending=0 AND d.expires_at>? AND g.legacy=1`,
		d.ID, d.GroupID, time.Now().UnixMilli()).Scan(&one) == nil
}

func isDirectoryHost(db *sql.DB, d Device) bool {
	var one int
	now := time.Now().UnixMilli()
	return db.QueryRow(`SELECT 1 FROM devices d WHERE d.id=? AND d.group_id=? AND d.pending=0
 AND d.expires_at>? AND d.id NOT IN (SELECT id FROM directory_clients) AND `+liveGroup,
		d.ID, d.GroupID, now, now).Scan(&one) == nil
}

// Only an operator may issue a new-group code. It cannot rotate a legacy
// bootstrap or be consumed by the join endpoint.
func bootstrapGroup(db *sql.DB) (string, error) {
	code, group := directoryRandom(16), directoryRandom(16)
	err := directoryWrite(db, func(tx *sql.Tx, now int64) error {
		if err := directoryPrune(tx, now); err != nil {
			return err
		}
		if _, err := tx.Exec("INSERT INTO group_bootstraps VALUES(?,?,?)", group, directoryHash(code), now+inviteLifetime.Milliseconds()); err != nil {
			return err
		}
		return directoryAudit(tx, now, group, "bootstrap", "", "")
	})
	if err != nil {
		return "", err
	}
	return code, nil
}

func enrollGroup(db *sql.DB, code, name string) (Device, string, error) {
	return redeemInvitation(db, code, name, "", groupCreation)
}

func enrollMember(db *sql.DB, code, name, hostID string) (Device, string, error) {
	return redeemInvitation(db, code, name, hostID, memberEnrollment)
}

// The revision fences old grants after removals. Routine joins, favourites
// and heartbeats don't invalidate existing sessions.
func groupRevision(db *sql.DB, groupID string) (int64, error) {
	var revision int64
	err := db.QueryRow(`SELECT g.revision FROM directory_groups g JOIN devices o ON g.group_id=o.group_id
 WHERE g.group_id=? AND o.owner=1 AND o.pending=0 AND o.expires_at>?`, groupID, time.Now().UnixMilli()).Scan(&revision)
	return revision, err
}

func invalidateGroupAccess(tx *sql.Tx, group string) error {
	if _, err := tx.Exec("DELETE FROM invitations WHERE group_id=?", group); err != nil {
		return err
	}
	return directoryChanged(tx.Exec("UPDATE directory_groups SET revision=revision+1 WHERE group_id=?", group))
}

// Retire the old owner's outstanding invitations, approvals and recovery key.
// An ownership change never redirects the old single-host web entry.
func resetAdministration(tx *sql.Tx, group string) error {
	if err := invalidateGroupAccess(tx, group); err != nil {
		return err
	}
	if _, err := tx.Exec("DELETE FROM devices WHERE group_id=? AND pending=1", group); err != nil {
		return err
	}
	if _, err := tx.Exec("DELETE FROM group_join_codes WHERE group_id=?", group); err != nil {
		return err
	}
	if _, err := tx.Exec("DELETE FROM group_renewals WHERE group_id=?", group); err != nil {
		return err
	}
	return directoryChanged(tx.Exec("UPDATE directory_groups SET recovery_hash=NULL,legacy=0 WHERE group_id=?", group))
}

func transferGroup(db *sql.DB, owner Device, targetID string) error {
	return directoryWrite(db, func(tx *sql.Tx, now int64) error {
		if err := requireMember(tx, owner, true, now); err != nil {
			return err
		}
		if targetID == owner.ID {
			return errDirectoryDenied
		}
		if err := directoryChanged(tx.Exec("UPDATE devices SET owner=0 WHERE group_id=? AND id=? AND owner=1", owner.GroupID, owner.ID)); err != nil {
			return err
		}
		if err := directoryChanged(tx.Exec(`UPDATE devices SET owner=1
 WHERE group_id=? AND id=? AND owner=0 AND pending=0 AND expires_at>?
 AND expires_at=(SELECT expires_at FROM devices WHERE id=?)
 AND id NOT IN (SELECT id FROM temporary_members) AND id NOT IN (SELECT id FROM directory_clients)`, owner.GroupID, targetID, now, owner.ID)); err != nil {
			return err
		}
		if err := resetAdministration(tx, owner.GroupID); err != nil {
			return err
		}
		return directoryAudit(tx, now, owner.GroupID, "transfer", owner.ID, targetID)
	})
}

// The caller shows this value once for offline storage. Rotation and expiry
// invalidate it independently of a device's bearer token.
func issueRecovery(db *sql.DB, owner Device) (string, error) {
	code := directoryRandom(32)
	err := directoryWrite(db, func(tx *sql.Tx, now int64) error {
		if err := requireMember(tx, owner, true, now); err != nil {
			return err
		}
		if err := directoryChanged(tx.Exec("UPDATE directory_groups SET recovery_hash=? WHERE group_id=?", directoryHash(code), owner.GroupID)); err != nil {
			return err
		}
		return directoryAudit(tx, now, owner.GroupID, "issue-recovery", owner.ID, "")
	})
	if err != nil {
		return "", err
	}
	return code, nil
}

// A lost owner might also have approved other devices. Preserve only the
// group identity and deadline; everyone needs fresh approval.
func recoverGroup(db *sql.DB, code, name string) (Device, string, error) {
	name = strings.TrimSpace(name)
	if len(code) != 43 || invalidDeviceName(name) {
		return Device{}, "", errDirectoryDenied
	}
	token := directoryRandom(32)
	d := Device{ID: directoryRandom(16), Name: name, Owner: true, Online: true}
	err := directoryWrite(db, func(tx *sql.Tx, now int64) error {
		if err := tx.QueryRow(`SELECT g.group_id,o.expires_at FROM directory_groups g
 JOIN devices o ON g.group_id=o.group_id AND o.owner=1
 WHERE g.recovery_hash=? AND o.pending=0 AND o.expires_at>?`, directoryHash(code), now).Scan(&d.GroupID, &d.ExpiresAt); err != nil {
			return err
		}
		if err := resetAdministration(tx, d.GroupID); err != nil {
			return err
		}
		if _, err := tx.Exec("DELETE FROM devices WHERE group_id=?", d.GroupID); err != nil {
			return err
		}
		d.LastSeen = now
		if err := insertDevice(tx, d, token, ""); err != nil {
			return err
		}
		if err := directoryPrune(tx, now); err != nil {
			return err
		}
		return directoryAudit(tx, now, d.GroupID, "recover", d.ID, "")
	})
	if err != nil {
		return Device{}, "", err
	}
	return d, token, nil
}
