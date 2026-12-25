package main

import (
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"
)

const syncLimit = 2 << 20

func initSync(db *sql.DB) error {
	_, err := db.Exec(`
 CREATE TABLE IF NOT EXISTS sync_keys(
 id TEXT PRIMARY KEY, label TEXT NOT NULL, key_hash BLOB NOT NULL UNIQUE,
 created_at TEXT NOT NULL, last_used_at TEXT);
 CREATE TABLE IF NOT EXISTS sync_snapshots(
 seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, sync_key_id TEXT NOT NULL,
 created_at TEXT NOT NULL, size_bytes INTEGER NOT NULL, metadata BLOB NOT NULL,
 keyboard BLOB NOT NULL, memory BLOB NOT NULL, tasks BLOB NOT NULL, tokens BLOB);
 CREATE INDEX IF NOT EXISTS sync_latest ON sync_snapshots(sync_key_id,seq DESC);
 CREATE TRIGGER IF NOT EXISTS sync_clear AFTER DELETE ON sync_keys BEGIN
 DELETE FROM sync_snapshots WHERE sync_key_id=OLD.id;
 END;`)
	return err
}

func syncID() string {
	var b [16]byte
	rand.Read(b[:])
	b[6] = b[6]&15 | 64
	b[8] = b[8]&63 | 128
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:])
}

// Only administrator-generated 256-bit random keys are accepted. Never store
// or return the original key after this one-time response.
func createSyncKey(db *sql.DB, label string) (string, error) {
	key := "dlsk_" + directoryRandom(32)
	name := []rune(strings.TrimSpace(label))
	_, err := db.Exec("INSERT INTO sync_keys(id,label,key_hash,created_at) VALUES(?,?,?,?)", syncID(), string(name[:min(120, len(name))]), directoryHash(key), time.Now().UTC().Format(time.RFC3339Nano))
	if err != nil {
		return "", err
	}
	return key, nil
}

type syncPayload struct {
	Keyboard json.RawMessage `json:"keyboardConfig"`
	Memory   json.RawMessage `json:"quickmemoryData"`
	Tasks    json.RawMessage `json:"projecttasksData"`
	Tokens   json.RawMessage `json:"totpTokens"`
}
type syncReceipt struct {
	ID      string  `json:"id"`
	Schema  int     `json:"schemaVersion"`
	Device  *string `json:"deviceName"`
	App     *string `json:"appVersion"`
	Hash    string  `json:"contentHash"`
	Created string  `json:"createdAt"`
	Count   *int    `json:"totpCount"`
}
type syncDownload struct {
	syncReceipt
	syncPayload
}

func decodeSync(data []byte) (syncDownload, error) {
	var v struct {
		syncPayload
		Schema int     `json:"schemaVersion"`
		Device *string `json:"deviceName"`
		App    *string `json:"appVersion"`
		Hash   string  `json:"contentHash"`
	}
	if !utf8.Valid(data) || json.Unmarshal(data, &v) != nil || v.Schema != 1 {
		return syncDownload{}, errors.New("expected a schemaVersion 1 object")
	}
	if v.Tasks == nil {
		v.Tasks = json.RawMessage("{}")
	}
	for name, raw := range map[string]json.RawMessage{"keyboardConfig": v.Keyboard, "quickmemoryData": v.Memory, "projecttasksData": v.Tasks} {
		if len(raw) == 0 || raw[0] != '{' {
			return syncDownload{}, fmt.Errorf("%s must be an object", name)
		}
	}
	var count *int
	if string(v.Tokens) == "null" {
		v.Tokens = nil
	}
	if v.Tokens != nil {
		var tokens []struct {
			ID     string  `json:"id"`
			Name   *string `json:"name"`
			Secret string  `json:"secret"`
		}
		if json.Unmarshal(v.Tokens, &tokens) != nil {
			return syncDownload{}, errors.New("invalid totpTokens")
		}
		seen := make(map[string]bool)
		for _, t := range tokens {
			if t.ID == "" || seen[t.ID] || t.Name == nil || strings.TrimSpace(t.Secret) == "" {
				return syncDownload{}, errors.New("invalid totpTokens entry")
			}
			seen[t.ID] = true
		}
		n := len(tokens)
		count = &n
	}
	if v.Hash == "" {
		v.Hash = hex.EncodeToString(directoryHash(string(data)))
	}
	truncate := func(p *string, n int) {
		if p != nil && utf8.RuneCountInString(*p) > n {
			*p = string([]rune(*p)[:n])
		}
	}
	truncate(v.Device, 160)
	truncate(v.App, 80)
	return syncDownload{syncReceipt{ID: syncID(), Schema: 1, Device: v.Device, App: v.App, Hash: v.Hash, Count: count}, v.syncPayload}, nil
}

func saveSync(db *sql.DB, key string, v *syncDownload) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// Older clients omit tokens. An explicit [] must instead delete the list.
	if v.Tokens == nil {
		var tokens, meta []byte
		err = tx.QueryRow("SELECT tokens,metadata FROM sync_snapshots WHERE sync_key_id=? ORDER BY seq DESC LIMIT 1", key).Scan(&tokens, &meta)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if tokens != nil {
			var previous syncReceipt
			if err = json.Unmarshal(meta, &previous); err != nil {
				return err
			}
			v.Tokens, v.Count = tokens, previous.Count
		}
	}
	v.Created = time.Now().UTC().Format(time.RFC3339Nano)
	meta, err := json.Marshal(v.syncReceipt)
	if err != nil {
		return err
	}
	size := len(meta) + len(v.Keyboard) + len(v.Memory) + len(v.Tasks) + len(v.Tokens)
	// Recheck authorization atomically after reading the request body.
	result, err := tx.Exec(`INSERT INTO sync_snapshots(id,sync_key_id,created_at,size_bytes,metadata,keyboard,memory,tasks,tokens)
 SELECT ?,id,?,?,?,?,?,?,? FROM sync_keys WHERE id=?`, v.ID, v.Created, size, meta, []byte(v.Keyboard), []byte(v.Memory), []byte(v.Tasks), []byte(v.Tokens), key)
	if err != nil {
		return err
	}
	if n, err := result.RowsAffected(); err != nil {
		return err
	} else if n != 1 {
		return sql.ErrNoRows
	}
	return tx.Commit()
}

func registerSync(mux *http.ServeMux, db *sql.DB) {
	if err := initSync(db); err != nil {
		panic(err)
	}
	mux.HandleFunc("/api/sync/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		reply := func(code int, k string, v any) { w.WriteHeader(code); json.NewEncoder(w).Encode(map[string]any{k: v}) }
		internal := func() { reply(500, "error", "internal_server_error") }
		route := r.Method + " " + r.URL.Path
		switch route {
		case "GET /api/sync/status", "GET /api/sync/snapshots/latest", "POST /api/sync/snapshots":
		default:
			reply(404, "error", "not_found")
			return
		}
		parts := strings.Fields(r.Header.Get("Authorization"))
		if len(parts) != 2 || !strings.EqualFold(parts[0], "Bearer") || !strings.HasPrefix(parts[1], "dlsk_") {
			reply(401, "error", "invalid_sync_key")
			return
		}
		var key string
		err := db.QueryRowContext(r.Context(), "UPDATE sync_keys SET last_used_at=? WHERE key_hash=? RETURNING id", time.Now().UTC().Format(time.RFC3339Nano), directoryHash(parts[1])).Scan(&key)
		if errors.Is(err, sql.ErrNoRows) {
			reply(401, "error", "invalid_sync_key")
			return
		}
		if err != nil {
			internal()
			return
		}
		if r.Method == "POST" {
			raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, syncLimit))
			if err != nil {
				var tooLarge *http.MaxBytesError
				if errors.As(err, &tooLarge) {
					reply(413, "error", "request body too large")
				} else {
					reply(400, "error", "invalid json")
				}
				return
			}
			v, err := decodeSync(raw)
			if err != nil {
				w.WriteHeader(400)
				json.NewEncoder(w).Encode(map[string]string{"error": "invalid_snapshot", "message": err.Error()})
				return
			}
			if err = saveSync(db, key, &v); errors.Is(err, sql.ErrNoRows) {
				reply(401, "error", "invalid_sync_key")
				return
			} else if err != nil {
				internal()
				return
			}
			reply(201, "snapshot", v.syncReceipt)
			return
		}
		const latest = " FROM sync_snapshots WHERE sync_key_id=? ORDER BY seq DESC LIMIT 1"
		var meta []byte
		if route == "GET /api/sync/status" {
			err = db.QueryRowContext(r.Context(), "SELECT metadata"+latest, key).Scan(&meta)
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				internal()
				return
			}
			reply(200, "latestSnapshot", json.RawMessage(meta))
			return
		}
		var v syncDownload
		var keyboard, memory, tasks, tokens []byte
		err = db.QueryRowContext(r.Context(), "SELECT metadata,keyboard,memory,tasks,tokens"+latest, key).Scan(&meta, &keyboard, &memory, &tasks, &tokens)
		if errors.Is(err, sql.ErrNoRows) {
			reply(404, "error", "snapshot_not_found")
			return
		}
		if err != nil || json.Unmarshal(meta, &v.syncReceipt) != nil {
			internal()
			return
		}
		v.syncPayload = syncPayload{keyboard, memory, tasks, tokens}
		reply(200, "snapshot", v)
	})
}
