package main

import (
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"errors"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	_ "modernc.org/sqlite"
)

type Device struct {
	ID        string `json:"id"`
	GroupID   string `json:"-"`
	Name      string `json:"name"`
	Owner     bool   `json:"owner"`
	Pending   bool   `json:"pending"`
	ExpiresAt int64  `json:"expiresAt"`
	LastSeen  int64  `json:"lastSeen"`
	Online    bool   `json:"online"`
	Favorite  bool   `json:"favorite"`
}

const (
	directoryLifetime = 7 * 24 * time.Hour
	inviteLifetime    = 5 * time.Minute
)

var errDirectoryDenied = errors.New("directory access denied")

func initDirectory(db *sql.DB) error {
	db.SetMaxOpenConns(1)
	_, err := db.Exec(`
 PRAGMA busy_timeout=5000;
 CREATE TABLE IF NOT EXISTS devices(
 id TEXT PRIMARY KEY, group_id TEXT NOT NULL, name TEXT NOT NULL,
 owner INTEGER NOT NULL, pending INTEGER NOT NULL, token_hash BLOB UNIQUE NOT NULL,
 expires_at INTEGER NOT NULL, last_seen INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS relay_bindings(
 phone TEXT PRIMARY KEY, host TEXT NOT NULL);
 CREATE TRIGGER IF NOT EXISTS clear_relay_bindings AFTER DELETE ON devices BEGIN
 DELETE FROM relay_bindings WHERE phone=old.id OR host=old.id;
 END;
 CREATE TABLE IF NOT EXISTS invitations(
 group_id TEXT PRIMARY KEY, code_hash BLOB UNIQUE NOT NULL, owner INTEGER NOT NULL, expires_at INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS favorites(
 viewer TEXT NOT NULL, target TEXT NOT NULL, PRIMARY KEY(viewer,target));
 CREATE TABLE IF NOT EXISTS directory_audit(
 at INTEGER NOT NULL, action TEXT NOT NULL, actor TEXT NOT NULL, target TEXT NOT NULL);`)
	if err != nil {
		return err
	}
	return directoryWrite(db, migrateGroups)
}

func directoryRandom(size int) string {
	b := make([]byte, size)
	rand.Read(b)
	return base64.RawURLEncoding.EncodeToString(b)
}
func directoryHash(s string) []byte { h := sha256.Sum256([]byte(s)); return h[:] }

func directoryWrite(db *sql.DB, fn func(*sql.Tx, int64) error) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	now := time.Now().UnixMilli()
	if err = fn(tx, now); err != nil {
		return err
	}
	return tx.Commit()
}

func directoryAudit(tx *sql.Tx, now int64, group, action, actor, target string) error {
	if _, err := tx.Exec("DELETE FROM directory_audit WHERE at<=?", now-directoryLifetime.Milliseconds()); err != nil {
		return err
	}
	_, err := tx.Exec("INSERT INTO directory_audit(at,group_id,action,actor,target) VALUES(?,?,?,?,?)", now, group, action, actor, target)
	return err
}

func directoryPrune(tx *sql.Tx, now int64) error {
	for _, q := range []string{
		// Only opted-in owners can renew after expiry. Expired rows still fail all ordinary authentication.
		"DELETE FROM devices WHERE expires_at<=? AND (owner=0 OR group_id NOT IN (SELECT group_id FROM group_renewals))",
		"DELETE FROM invitations WHERE expires_at<=?",
		"DELETE FROM group_bootstraps WHERE expires_at<=?",
	} {
		if _, err := tx.Exec(q, now); err != nil {
			return err
		}
	}
	_, err := tx.Exec(`DELETE FROM directory_groups WHERE NOT EXISTS (
 SELECT 1 FROM devices WHERE group_id=directory_groups.group_id AND owner=1 AND pending=0);
 DELETE FROM devices WHERE group_id NOT IN (SELECT group_id FROM directory_groups);
 DELETE FROM invitations WHERE owner=0 AND group_id NOT IN (SELECT group_id FROM directory_groups);
 DELETE FROM favorites WHERE viewer NOT IN (SELECT id FROM devices) OR target NOT IN (SELECT id FROM devices)`)
	return err
}

func requireMember(tx *sql.Tx, d Device, admin bool, now int64) error {
	var one int
	return tx.QueryRow("SELECT 1 FROM devices d WHERE id=? AND group_id=? AND pending=0 AND expires_at>? AND owner>=? AND "+liveGroup, d.ID, d.GroupID, now, admin, now).Scan(&one)
}

func bootstrap(db *sql.DB) (string, error)            { return directoryInvite(db, nil) }
func invite(db *sql.DB, owner Device) (string, error) { return directoryInvite(db, &owner) }
func directoryInvite(db *sql.DB, owner *Device) (string, error) {
	code := directoryRandom(16)
	err := directoryWrite(db, func(tx *sql.Tx, now int64) error {
		if err := directoryPrune(tx, now); err != nil {
			return err
		}
		var group, actor string
		if owner == nil {
			var count int
			if err := tx.QueryRow("SELECT count(*) FROM devices").Scan(&count); err != nil {
				return err
			}
			if count != 0 {
				return errDirectoryDenied
			}
			if _, err := tx.Exec("DELETE FROM invitations WHERE owner=1"); err != nil {
				return err
			}
			group = directoryRandom(16)
		} else {
			if err := requireMember(tx, *owner, true, now); err != nil {
				return err
			}
			group, actor = owner.GroupID, owner.ID
		}
		if _, err := tx.Exec("INSERT OR REPLACE INTO invitations VALUES(?,?,?,?)", group, directoryHash(code), owner == nil, now+inviteLifetime.Milliseconds()); err != nil {
			return err
		}
		return directoryAudit(tx, now, group, "invite", actor, "")
	})
	if err != nil {
		return "", err
	}
	return code, nil
}

func enroll(db *sql.DB, code, name string) (Device, string, error) {
	return enrollHosted(db, code, name, "")
}
func invalidDeviceName(name string) bool {
	return name == "" || !utf8.ValidString(name) || utf8.RuneCountInString(name) > 64 || strings.IndexFunc(name, func(r rune) bool { return unicode.IsControl(r) || unicode.Is(unicode.Cf, r) }) >= 0
}

// The group owner confirms an existing local pairing. This does not touch
// outstanding invitations or allow the caller to choose another host.
func linkPhone(db *sql.DB, owner Device, name string) (Device, string, error) {
	name = strings.TrimSpace(name)
	if invalidDeviceName(name) {
		return Device{}, "", errDirectoryDenied
	}
	token := directoryRandom(32)
	d := Device{ID: directoryRandom(16), Name: name, GroupID: owner.GroupID}
	err := directoryWrite(db, func(tx *sql.Tx, now int64) error {
		if err := tx.QueryRow("SELECT expires_at FROM devices WHERE id=? AND group_id=? AND owner=1 AND pending=0 AND expires_at>?", owner.ID, owner.GroupID, now).Scan(&d.ExpiresAt); err != nil {
			return err
		}
		if err := insertDevice(tx, d, token, owner.ID); err != nil {
			return err
		}
		return directoryAudit(tx, now, owner.GroupID, "link", owner.ID, d.ID)
	})
	if err != nil {
		return Device{}, "", err
	}
	return d, token, nil
}

func insertDevice(tx *sql.Tx, d Device, token, hostID string) error {
	if !d.Owner {
		var count int
		if err := tx.QueryRow("SELECT count(*) FROM devices WHERE group_id=? AND expires_at>?", d.GroupID, time.Now().UnixMilli()).Scan(&count); err != nil {
			return err
		}
		if count >= groupMemberLimit {
			return errDirectoryDenied
		}
	}
	if _, err := tx.Exec("INSERT INTO devices VALUES(?,?,?,?,?,?,?,?)", d.ID, d.GroupID, d.Name, d.Owner, d.Pending, directoryHash(token), d.ExpiresAt, d.LastSeen); err != nil {
		return err
	}
	if hostID != "" {
		if _, err := tx.Exec("INSERT INTO relay_bindings(phone,host) VALUES(?,?)", d.ID, hostID); err != nil {
			return err
		}
	}
	return nil
}

func enrollHosted(db *sql.DB, code, name, hostID string) (Device, string, error) {
	return redeemInvitation(db, code, name, hostID, legacyEnrollment)
}

type invitationKind int

const (
	legacyEnrollment invitationKind = iota // v1 owner or member
	memberEnrollment
	groupCreation
)

func redeemInvitation(db *sql.DB, code, name, hostID string, kind invitationKind) (Device, string, error) {
	name = strings.TrimSpace(name)
	if len(code) != 22 || invalidDeviceName(name) {
		return Device{}, "", errDirectoryDenied
	}
	token := directoryRandom(32)
	d := Device{ID: directoryRandom(16), Name: name}
	err := directoryWrite(db, func(tx *sql.Tx, now int64) error {
		if kind == groupCreation {
			d.Owner = true
			if err := tx.QueryRow("DELETE FROM group_bootstraps WHERE code_hash=? AND expires_at>? RETURNING group_id", directoryHash(code), now).Scan(&d.GroupID); err != nil {
				return err
			}
		} else if err := tx.QueryRow("DELETE FROM invitations WHERE code_hash=? AND expires_at>? RETURNING group_id,owner", directoryHash(code), now).Scan(&d.GroupID, &d.Owner); err != nil {
			return err
		}
		if d.Owner && kind == memberEnrollment {
			return errDirectoryDenied
		}
		if hostID != "" {
			if d.Owner {
				return errDirectoryDenied
			}
			if err := requireDirectoryHost(tx, d.GroupID, hostID, now); err != nil {
				return err
			}
		}
		d.Pending = !d.Owner
		d.ExpiresAt = now + directoryLifetime.Milliseconds()
		if d.Pending {
			var end int64
			if err := tx.QueryRow("SELECT expires_at FROM devices WHERE group_id=? AND owner=1 AND expires_at>?", d.GroupID, now).Scan(&end); err != nil {
				return err
			}
			d.ExpiresAt = min(end, now+inviteLifetime.Milliseconds())
		} else {
			if err := directoryPrune(tx, now); err != nil {
				return err
			}
			if kind == legacyEnrollment {
				// A v2 group may have been created after the v1 bootstrap was issued.
				var n int
				if err := tx.QueryRow("SELECT count(*) FROM devices").Scan(&n); err != nil {
					return err
				}
				if n != 0 {
					return errDirectoryDenied
				}
			} else {
				// A previously empty directory is no longer empty. Do not let
				// an unused v1 bootstrap come back to life after the last exit.
				if _, err := tx.Exec("DELETE FROM invitations WHERE owner=1"); err != nil {
					return err
				}
			}
			if _, err := tx.Exec("INSERT INTO directory_groups(group_id,legacy) VALUES(?,?)", d.GroupID, kind == legacyEnrollment); err != nil {
				return err
			}
			d.LastSeen = now
			d.Online = true
		}
		if err := insertDevice(tx, d, token, hostID); err != nil {
			return err
		}
		return directoryAudit(tx, now, d.GroupID, "enroll", d.ID, "")
	})
	if err != nil {
		return Device{}, "", err
	}
	return d, token, nil
}

const deviceFields = "d.id,d.group_id,d.name,d.owner,d.pending,d.expires_at,d.last_seen"

func scanDevice(row interface{ Scan(...any) error }, now int64) (Device, error) {
	var d Device
	err := row.Scan(&d.ID, &d.GroupID, &d.Name, &d.Owner, &d.Pending, &d.ExpiresAt, &d.LastSeen, &d.Favorite)
	d.Online = !d.Pending && d.LastSeen > now-60000 && d.LastSeen <= now
	return d, err
}

func authenticate(db *sql.DB, token string) (Device, error) {
	if len(token) != 43 {
		return Device{}, errDirectoryDenied
	}
	now := time.Now().UnixMilli()
	return scanDevice(db.QueryRow("SELECT "+deviceFields+",0 FROM devices d WHERE token_hash=? AND pending=0 AND expires_at>? AND "+liveGroup, directoryHash(token), now, now), now)
}

func listDevices(db *sql.DB, me Device) ([]Device, error) {
	devices := []Device{}
	err := directoryWrite(db, func(tx *sql.Tx, now int64) error {
		if err := requireMember(tx, me, false, now); err != nil {
			return err
		}
		rows, err := tx.Query("SELECT "+deviceFields+`, f.viewer IS NOT NULL AS starred
 FROM devices d JOIN devices m ON m.id=? AND m.group_id=d.group_id
 LEFT JOIN favorites f ON f.viewer=m.id AND f.target=d.id
 WHERE d.expires_at>? AND (m.owner OR NOT d.pending) ORDER BY starred DESC, d.last_seen DESC,d.id`, me.ID, now)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			d, err := scanDevice(rows, now)
			if err != nil {
				return err
			}
			devices = append(devices, d)
		}
		return rows.Err()
	})
	return devices, err
}

func directoryChanged(r sql.Result, err error) error {
	if err != nil {
		return err
	}
	n, err := r.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return errDirectoryDenied
	}
	return nil
}
func heartbeat(db *sql.DB, me Device) error {
	now := time.Now().UnixMilli()
	return directoryChanged(db.Exec(`UPDATE devices AS d SET last_seen=?,
 expires_at=CASE WHEN d.id IN (SELECT id FROM temporary_members)
 THEN min(?+120000,(SELECT expires_at FROM devices o WHERE o.group_id=d.group_id AND o.owner=1))
 ELSE d.expires_at END WHERE id=? AND group_id=? AND expires_at>? AND pending=0 AND `+liveGroup, now, now, me.ID, me.GroupID, now, now))
}

func approve(db *sql.DB, owner Device, id string) error {
	return directoryWrite(db, func(tx *sql.Tx, now int64) error {
		if err := requireMember(tx, owner, true, now); err != nil {
			return err
		}
		if err := directoryChanged(tx.Exec(`UPDATE devices SET pending=0,expires_at=min((SELECT expires_at FROM devices WHERE id=?),CASE WHEN id IN (SELECT id FROM temporary_members) THEN ?+120000 ELSE 9223372036854775807 END)
 WHERE id=? AND group_id=? AND pending=1 AND expires_at>?`, owner.ID, now, id, owner.GroupID, now)); err != nil {
			return err
		}
		return directoryAudit(tx, now, owner.GroupID, "approve", owner.ID, id)
	})
}

func revoke(db *sql.DB, owner Device, id string) error {
	return directoryWrite(db, func(tx *sql.Tx, now int64) error {
		if err := requireMember(tx, owner, true, now); err != nil {
			return err
		}
		if err := directoryChanged(tx.Exec("DELETE FROM devices WHERE id=? AND group_id=? AND owner=0", id, owner.GroupID)); err != nil {
			return err
		}
		if _, err := tx.Exec("DELETE FROM favorites WHERE viewer=? OR target=?", id, id); err != nil {
			return err
		}
		if err := invalidateGroupAccess(tx, owner.GroupID); err != nil {
			return err
		}
		return directoryAudit(tx, now, owner.GroupID, "revoke", owner.ID, id)
	})
}

func favorite(db *sql.DB, me Device, id string, on bool) error {
	return directoryWrite(db, func(tx *sql.Tx, now int64) error {
		if err := requireMember(tx, me, false, now); err != nil {
			return err
		}
		if !on {
			if err := requireMember(tx, Device{ID: id, GroupID: me.GroupID}, false, now); err != nil {
				return err
			}
			_, err := tx.Exec("DELETE FROM favorites WHERE viewer=? AND target=?", me.ID, id)
			return err
		}
		return directoryChanged(tx.Exec(`INSERT OR REPLACE INTO favorites SELECT ?,id FROM devices
 WHERE id=? AND id<>? AND group_id=? AND pending=0 AND expires_at>?`, me.ID, id, me.ID, me.GroupID, now))
	})
}

// An authenticated device can withdraw even while its enrollment is pending.
// Withdrawing the owner invalidates every dependent grant in the same transaction.
func leave(db *sql.DB, token string) (Device, error) {
	var d Device
	err := directoryWrite(db, func(tx *sql.Tx, now int64) error {
		if err := tx.QueryRow("SELECT id,group_id,owner,pending FROM devices WHERE token_hash=? AND expires_at>?", directoryHash(token), now).Scan(&d.ID, &d.GroupID, &d.Owner, &d.Pending); err != nil {
			return err
		}
		if d.Owner {
			if err := directoryChanged(tx.Exec("DELETE FROM directory_groups WHERE group_id=?", d.GroupID)); err != nil {
				return err
			}
		} else if !d.Pending {
			if err := invalidateGroupAccess(tx, d.GroupID); err != nil {
				return err
			}
		}
		if _, err := tx.Exec("DELETE FROM devices WHERE id=? OR (group_id=? AND ?)", d.ID, d.GroupID, d.Owner); err != nil {
			return err
		}
		if err := directoryPrune(tx, now); err != nil {
			return err
		}
		return directoryAudit(tx, now, d.GroupID, "leave", d.ID, "")
	})
	return d, err
}
