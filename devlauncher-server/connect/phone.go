package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"time"
)

// The group credential is never forwarded to either the default Mac or
// a scoped computer. Portal forwarding only allows the pairing cookie.
const phoneCookie = "__Host-dl-phone-group"

type phoneAction struct {
	Operation, Code, Name, Password, ID, Purpose string
	Temporary                                    bool
}

func phoneGrant(w http.ResponseWriter, token string, temporary bool) {
	c := &http.Cookie{Name: phoneCookie, Value: token, Path: "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteStrictMode}
	if token == "" {
		c.MaxAge = -1
	} else if !temporary {
		c.MaxAge = int(directoryLifetime.Seconds())
	}
	http.SetCookie(w, c)
}

func (s *service) phoneGroup(w http.ResponseWriter, r *http.Request) {
	var q phoneAction
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
	dec.DisallowUnknownFields()
	cookies := r.CookiesNamed(phoneCookie)
	if r.Method != "POST" || r.URL.RawQuery != "" || r.URL.RawPath != "" || r.URL.IsAbs() ||
		len(r.Header.Values("Origin")) != 1 || r.Header.Get("Origin") != "https://"+hosts.remote ||
		r.Header.Get("Content-Type") != "application/json" || len(r.Header.Values("Authorization")) != 0 ||
		r.Header.Get("Upgrade") != "" || len(cookies) > 1 ||
		dec.Decode(&q) != nil || dec.Decode(new(any)) != io.EOF {
		w.WriteHeader(403)
		return
	}
	token := ""
	if len(cookies) == 1 {
		token = cookies[0].Value
	}
	code, data := s.phoneOperation(w, q, token)
	if code == 429 {
		w.Header().Set("Retry-After", "60")
	}
	w.WriteHeader(code)
	if data != nil {
		json.NewEncoder(w).Encode(data)
	}
}

// Only standalone client credentials are eligible. An owner, host or a
// managed phone cannot be used here, including through sign-out.
func (s *service) phoneIdentity(token string, now int64) (Device, bool, error) {
	if len(token) != 43 {
		return Device{}, false, sql.ErrNoRows
	}
	var d Device
	var temporary bool
	err := s.db.QueryRow(`SELECT d.id,d.group_id,d.name,d.pending,d.expires_at,d.last_seen,
        EXISTS(SELECT 1 FROM temporary_members t WHERE t.id=d.id)
        FROM devices d JOIN directory_clients c ON d.id=c.id
        WHERE d.token_hash=? AND d.owner=0 AND d.expires_at>? AND NOT EXISTS
        (SELECT 1 FROM relay_bindings b WHERE b.phone=d.id) AND `+liveGroup,
		directoryHash(token), now, now).Scan(&d.ID, &d.GroupID, &d.Name, &d.Pending, &d.ExpiresAt, &d.LastSeen, &temporary)
	return d, temporary, err
}

func (s *service) phoneOperation(w http.ResponseWriter, q phoneAction, token string) (int, any) {
	if q.Operation == "join" {
		// Do not replace a pending or approved phone when another tab joins.
		_, _, err := s.phoneIdentity(token, time.Now().UnixMilli())
		if err == nil {
			return 409, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return 503, nil
		}
		if !s.joinGate.enter(true) {
			return 429, nil
		}
		defer s.joinGate.leave()
		d, key, err := joinByCode(s.db, request{Code: q.Code, Password: q.Password, Name: q.Name, Temporary: q.Temporary, standalonePhone: true})
		if err != nil {
			return 403, nil
		}
		phoneGrant(w, key, q.Temporary)
		return 201, reply{"id": d.ID, "pending": true, "temporary": q.Temporary, "expiresAt": d.ExpiresAt}
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	me, temporary, err := s.phoneIdentity(token, now.UnixMilli())
	if errors.Is(err, sql.ErrNoRows) {
		return 401, nil
	}
	if err != nil {
		return 503, nil
	}
	if q.Operation == "leave" {
		if q.ID != me.ID {
			return 403, nil
		}
		if _, err := leave(s.db, token); err != nil {
			return 503, nil
		}
		s.disconnect(me.GroupID, me.ID)
		phoneGrant(w, "", true)
		return 204, nil
	}
	if me.Pending {
		if q.Operation != "status" {
			return 403, nil
		}
		return 200, reply{"id": me.ID, "pending": true, "temporary": temporary, "expiresAt": me.ExpiresAt}
	}
	if q.Operation == "status" || q.Operation == "heartbeat" {
		if me.LastSeen <= now.Add(-15*time.Second).UnixMilli() {
			if err := heartbeat(s.db, me); err != nil {
				return 503, nil
			}
			if !temporary {
				phoneGrant(w, token, false)
			}
		}
		if q.Operation == "heartbeat" {
			return 204, nil
		}
		devices, err := listDevices(s.db, me)
		if err != nil {
			return 503, nil
		}
		computers := devices[:0]
		for _, device := range devices {
			if isDirectoryHost(s.db, device) {
				computers = append(computers, device)
			}
		}
		routes := s.desktopList(me, now.UnixMilli())
		return 200, reply{"id": me.ID, "temporary": temporary, "devices": computers, "targets": routes["targets"], "officeTargets": routes["officeTargets"], "outgoing": routes["outgoing"]}
	}
	if len(q.ID) != 22 {
		return 400, nil
	}
	switch q.Operation {
	case "request":
		return s.routeActionChecked(me, "/v2/sessions", request{ID: q.ID, Purpose: q.Purpose, standalonePhone: true}, now)
	case "handoff", "close":
		row := s.routes.sessions[q.ID]
		if row == nil || row.group != me.GroupID || row.Source != me.ID {
			return 403, nil
		}
		return s.routeActionChecked(me, "/v2/sessions/"+q.Operation, request{ID: q.ID}, now)
	}
	return 403, nil
}
