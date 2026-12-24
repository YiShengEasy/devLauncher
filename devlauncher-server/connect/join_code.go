package main

import (
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base32"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// Keep password work outside both the signaling mutex and SQLite transactions.
// Bound concurrent derivations and keep this limit independent of QR enrollment.
type joinGate struct {
	sync.Mutex
	attempts []time.Time
	active   int
}

func (g *joinGate) enter(enrolling bool) bool {
	g.Lock()
	defer g.Unlock()
	now := time.Now()
	for len(g.attempts) > 0 && now.Sub(g.attempts[0]) >= time.Minute {
		g.attempts = g.attempts[1:]
	}
	if g.active >= 2 || (enrolling && len(g.attempts) >= 10) {
		return false
	}
	if enrolling {
		g.attempts = append(g.attempts, now)
	}
	g.active++
	return true
}

func (g *joinGate) leave() {
	g.Lock()
	defer g.Unlock()
	g.active--
}

func joinPassword(password string, salt []byte) ([]byte, error) {
	n := utf8.RuneCountInString(password)
	if n < 8 || n > 128 || strings.TrimSpace(password) == "" {
		return nil, errDirectoryDenied
	}
	return pbkdf2.Key(sha256.New, password, salt, 600000, 32)
}

func (s *service) handleJoinCode(path, auth string, q request, valid bool) (int, any) {
	if !valid {
		return 400, nil
	}
	if path == "/v1/join-code/enroll" {
		if !s.joinGate.enter(true) {
			return 429, nil
		}
		defer s.joinGate.leave()
		d, key, err := joinByCode(s.db, q)
		if err != nil {
			return 403, nil
		}
		return 201, reply{"device": d, "token": key}
	}
	token, ok := strings.CutPrefix(auth, "Bearer ")
	if !ok || len(token) != 43 {
		return 401, nil
	}
	if path == "/v1/renew" {
		end, err := renewGroup(s.db, token, q.RenewalToken)
		if err != nil {
			return 403, nil
		}
		return 200, reply{"expiresAt": end}
	}
	owner, err := authenticate(s.db, token)
	if err != nil {
		return 401, nil
	}
	if !owner.Owner {
		return 403, nil
	}
	switch path {
	case "/v1/join-code/status":
		var enabled bool
		if err := s.db.QueryRow("SELECT EXISTS(SELECT 1 FROM group_join_codes WHERE group_id=?)", owner.GroupID).Scan(&enabled); err != nil {
			return 503, nil
		}
		return 200, reply{"enabled": enabled}
	case "/v1/join-code/set", "/v1/join-code/password", "/v1/join-code/disable":
		if !s.joinGate.enter(false) {
			return 429, nil
		}
		defer s.joinGate.leave()
		out, err := configureJoin(s.db, owner, strings.TrimPrefix(path, "/v1/join-code/"), q.Password)
		if err != nil {
			return 403, nil
		}
		if out != nil {
			return 201, out
		}
		return 204, nil
	default:
		return 404, nil
	}
}

func configureJoin(db *sql.DB, owner Device, action, password string) (reply, error) {
	var salt, hash []byte
	if action != "disable" {
		salt = make([]byte, 16)
		rand.Read(salt)
		var err error
		hash, err = joinPassword(password, salt)
		if err != nil {
			return nil, err
		}
	}
	var result reply
	err := directoryWrite(db, func(tx *sql.Tx, now int64) error {
		if err := requireMember(tx, owner, true, now); err != nil {
			return err
		}
		// Invalidate pending requests made with the old code only. Previously
		// approved members and normal one-time invitations remain unchanged.
		if _, err := tx.Exec("DELETE FROM devices WHERE group_id=? AND pending=1 AND id IN (SELECT id FROM group_join_requests WHERE group_id=?)", owner.GroupID, owner.GroupID); err != nil {
			return err
		}
		switch action {
		case "disable":
			if _, err := tx.Exec("DELETE FROM group_join_codes WHERE group_id=?", owner.GroupID); err != nil {
				return err
			}
		case "password":
			if err := directoryChanged(tx.Exec("UPDATE group_join_codes SET salt=?,password_hash=? WHERE group_id=?", salt, hash, owner.GroupID)); err != nil {
				return err
			}
		case "set":
			var buf [8]byte
			rand.Read(buf[:])
			code := base32.StdEncoding.EncodeToString(buf[:])[:12]
			renewal := directoryRandom(32)
			if _, err := tx.Exec(`INSERT INTO group_join_codes VALUES(?,?,?,?) ON CONFLICT(group_id) DO UPDATE SET
 code_hash=excluded.code_hash,salt=excluded.salt,password_hash=excluded.password_hash`, owner.GroupID, directoryHash(code), salt, hash); err != nil {
				return err
			}
			if _, err := tx.Exec(`INSERT INTO group_renewals VALUES(?,?) ON CONFLICT(group_id) DO UPDATE SET renewal_hash=excluded.renewal_hash`, owner.GroupID, directoryHash(renewal)); err != nil {
				return err
			}
			end, err := extendGroup(tx, owner.GroupID, now)
			if err != nil {
				return err
			}
			result = reply{"enabled": true, "code": code[:4] + "-" + code[4:8] + "-" + code[8:], "renewalToken": renewal, "expiresAt": end}
		default:
			return errDirectoryDenied
		}
		return directoryAudit(tx, now, owner.GroupID, "join-code-"+action, owner.ID, "")
	})
	return result, err
}

func extendGroup(tx *sql.Tx, group string, now int64) (int64, error) {
	end := now + directoryLifetime.Milliseconds()
	_, err := tx.Exec("UPDATE devices SET expires_at=? WHERE group_id=? AND pending=0 AND id NOT IN (SELECT id FROM temporary_members) AND (owner=1 OR expires_at>?)", end, group, now)
	return end, err
}

func renewGroup(db *sql.DB, token, renewal string) (int64, error) {
	if len(renewal) != 43 {
		return 0, errDirectoryDenied
	}
	var end int64
	err := directoryWrite(db, func(tx *sql.Tx, now int64) error {
		var group, id string
		if err := tx.QueryRow(`SELECT d.group_id,d.id FROM devices d JOIN group_renewals r ON r.group_id=d.group_id
 WHERE d.owner=1 AND d.pending=0 AND d.token_hash=? AND r.renewal_hash=?`, directoryHash(token), directoryHash(renewal)).Scan(&group, &id); err != nil {
			return err
		}
		var err error
		end, err = extendGroup(tx, group, now)
		if err != nil {
			return err
		}
		return directoryAudit(tx, now, group, "renew", id, "")
	})
	return end, err
}

func requireDirectoryHost(tx *sql.Tx, group, host string, now int64) error {
	if err := requireMember(tx, Device{ID: host, GroupID: group}, false, now); err != nil {
		return err
	}
	var one int
	return tx.QueryRow("SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM directory_clients WHERE id=?)", host).Scan(&one)
}

func joinByCode(db *sql.DB, q request) (Device, string, error) {
	name := strings.TrimSpace(q.Name)
	code := strings.ReplaceAll(strings.ToUpper(strings.TrimSpace(q.Code)), "-", "")
	if invalidDeviceName(name) || len(code) != 12 {
		return Device{}, "", errDirectoryDenied
	}
	digest := directoryHash(code)
	salt := make([]byte, 16)
	hash := make([]byte, 32)
	lookup := db.QueryRow("SELECT salt,password_hash FROM group_join_codes WHERE code_hash=?", digest).Scan(&salt, &hash)
	// Do the same derivation for nonexistent codes as for wrong passwords.
	candidate, err := joinPassword(q.Password, salt)
	if err != nil || subtle.ConstantTimeCompare(candidate, hash) != 1 || lookup != nil {
		return Device{}, "", errDirectoryDenied
	}
	d := Device{ID: directoryRandom(16), Name: name, Pending: true}
	token := directoryRandom(32)
	err = directoryWrite(db, func(tx *sql.Tx, now int64) error {
		var end int64
		// Recheck the exact credential generation in case the owner rotated it.
		if err := tx.QueryRow(`SELECT c.group_id,o.expires_at FROM group_join_codes c JOIN devices o ON o.group_id=c.group_id
 WHERE c.code_hash=? AND c.salt=? AND c.password_hash=? AND o.owner=1 AND o.pending=0 AND o.expires_at>?`, digest, salt, hash, now).Scan(&d.GroupID, &end); err != nil {
			return err
		}
		if q.ID != "" {
			if err := requireDirectoryHost(tx, d.GroupID, q.ID, now); err != nil {
				return err
			}
		}
		d.ExpiresAt = min(end, now+inviteLifetime.Milliseconds())
		if err := insertDevice(tx, d, token, q.ID); err != nil {
			return err
		}
		if q.standalonePhone {
			if _, err := tx.Exec("INSERT OR IGNORE INTO directory_clients(id) VALUES(?)", d.ID); err != nil {
				return err
			}
		}
		if q.Temporary {
			if _, err := tx.Exec("INSERT INTO temporary_members VALUES(?)", d.ID); err != nil {
				return err
			}
		}
		if _, err := tx.Exec("INSERT INTO group_join_requests VALUES(?,?)", d.ID, d.GroupID); err != nil {
			return err
		}
		return directoryAudit(tx, now, d.GroupID, "join-request", d.ID, "")
	})
	if err != nil {
		return Device{}, "", err
	}
	return d, token, nil
}
