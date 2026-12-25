package main

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestSyncService(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	mux := http.NewServeMux()
	registerSync(mux, db)
	newKey := func() string {
		key, err := createSyncKey(db, "test")
		if err != nil {
			t.Fatal(err)
		}
		return key
	}
	key, other := newKey(), newKey()
	call := func(k, path, body string, status int) string {
		t.Helper()
		method := "GET"
		if body != "" {
			method = "POST"
		}
		r := httptest.NewRequest(method, "/api/sync/"+path, strings.NewReader(body))
		r.Header.Set("Authorization", "Bearer "+k)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		got := w.Body.String()
		if w.Code != status || !json.Valid(w.Body.Bytes()) || w.Header().Get("Cache-Control") != "no-store" {
			t.Fatalf("%s returned %d %s", path, w.Code, got)
		}
		return got
	}
	call("", "keys", "{}", 404)
	call("dlsk_invalid", "status", "", 401)
	call(other, "snapshots/latest", "", 404)
	call(key, "snapshots", strings.Repeat("x", syncLimit+1), 413)
	const base = `{"schemaVersion":1,"keyboardConfig":{"a":1},"quickmemoryData":{}`
	const token = `{"id":"a","name":"test","secret":"example"}`
	for _, bad := range []string{"{}", base + `,"projecttasksData":null}`, base + `,"totpTokens":{}}`, base + `,"totpTokens":[null]}`, base + `,"totpTokens":[` + token + "," + token + "]}"} {
		call(key, "snapshots", bad, 400)
	}
	for _, c := range []struct{ input, count, want string }{{"", "null", "null"}, {`,"totpTokens":[` + token + "]", "1", "[" + token + "]"}, {"", "1", "[" + token + "]"}, {`,"totpTokens":null`, "1", "[" + token + "]"}, {`,"totpTokens":[]`, "0", "[]"}, {"", "0", "[]"}} {
		receipt := call(key, "snapshots", base+c.input+"}", 201)
		status := call(key, "status", "", 200)
		for _, summary := range []string{receipt, status} {
			if strings.Contains(summary, "totpTokens") || strings.Contains(summary, "secret") || !strings.Contains(summary, `"totpCount":`+c.count) {
				t.Fatal(summary)
			}
		}
		got := call(key, "snapshots/latest", "", 200)
		if !strings.Contains(got, `"totpTokens":`+c.want) || !strings.Contains(got, `"projecttasksData":{}`) || !strings.Contains(got, `"keyboardConfig":{"a":1}`) {
			t.Fatal(got)
		}
	}
	if got := call(other, "status", "", 200); !strings.Contains(got, `"latestSnapshot":null`) {
		t.Fatal(got)
	}
	if _, err = db.Exec("DELETE FROM sync_keys WHERE key_hash=?", directoryHash(key)); err != nil {
		t.Fatal(err)
	}
	call(key, "status", "", 401)
	var n int
	if err = db.QueryRow("SELECT count(*) FROM sync_snapshots").Scan(&n); err != nil || n != 0 {
		t.Fatalf("cleanup %d %v", n, err)
	}
}
