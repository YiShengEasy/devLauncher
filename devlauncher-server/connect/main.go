package main

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"
)

type service struct {
	portals       map[*portalSlot]bool
	groupLab      bool
	desktopRoutes bool
	routes        portalRoutes
	db            *sql.DB
	mu            sync.Mutex // serialize authorization, signal delivery and revocation
	queue         signals
	secret        []byte
	failures      []time.Time
	joinGate      joinGate
	lastAlert     time.Time
	relayLimit    relayBudget
	pauseFile     string
}
type request struct {
	Temporary       bool
	standalonePhone bool
	Code            string
	Password        string
	RenewalToken    string
	Name            string
	ID              string
	On              bool
	Signal          Signal
	Generation      string
	PeerToken       string
	Purpose         string
}
type reply map[string]any

func (s *service) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Host == hosts.remote && (hosts.connect != hosts.remote || portalRequest(r.URL.Path)) {
		s.servePortal(w, r)
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Type", "application/json")
	if r.Host != hosts.connect || r.URL.RawQuery != "" || r.URL.RawPath != "" || len(r.Header.Values("Origin")) > 1 || len(r.Header.Values("Authorization")) > 1 || (r.Header.Get("Origin") != "" && r.Header.Get("Origin") != "https://"+hosts.connect) {
		w.WriteHeader(403)
		return
	}
	if r.Method == "GET" && r.URL.Path == "/healthz" {
		var one int
		if s.db.QueryRow("SELECT count(*) FROM devices").Scan(&one) != nil {
			w.WriteHeader(503)
			return
		}
		io.WriteString(w, `{"status":"ok"}`)
		return
	}
	v2 := s.v2Endpoint(r.URL.Path)
	if v2 && r.Method == "GET" && r.URL.Path == "/v2/devices" && r.ContentLength == 0 {
		code, out := s.handle(r.URL.Path, r.Header.Get("Authorization"), request{}, true)
		w.WriteHeader(code)
		if out != nil {
			json.NewEncoder(w).Encode(out)
		}
		return
	}
	if r.Method != "POST" || (!strings.HasPrefix(r.URL.Path, "/v1/") && !v2) {
		w.WriteHeader(404)
		return
	}
	if strings.TrimSpace(strings.SplitN(r.Header.Get("Content-Type"), ";", 2)[0]) != "application/json" {
		w.WriteHeader(415)
		return
	}
	var q request
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 65536))
	dec.DisallowUnknownFields()
	valid := dec.Decode(&q) == nil && dec.Decode(new(any)) == io.EOF
	code, out := s.handle(r.URL.Path, r.Header.Get("Authorization"), q, valid)
	if code == 429 {
		w.Header().Set("Retry-After", "60")
	}
	w.WriteHeader(code)
	if out != nil {
		json.NewEncoder(w).Encode(out)
	}
}
func (s *service) handle(path, auth string, q request, valid bool) (int, any) {
	if strings.HasPrefix(path, "/v1/join-code/") || path == "/v1/renew" {
		return s.handleJoinCode(path, auth, q, valid)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	if strings.HasPrefix(path, "/v2/") {
		if !s.v2Endpoint(path) {
			return 404, nil
		}
		switch path {
		case "/v2/devices":
			path = "/v1/devices"
		case "/v2/invites":
			path = "/v1/invite"
		case "/v2/members/approve":
			path = "/v1/approve"
		case "/v2/members/revoke":
			path = "/v1/revoke"
		case "/v2/members/leave":
			path = "/v1/leave"
		case "/v2/heartbeat":
			path = "/v1/heartbeat"
		case "/v2/favorite":
			path = "/v1/favorite"
		}
	}
	if path == "/v1/enroll" || path == "/v2/enroll" || path == "/v2/groups" || path == "/v2/groups/recover" {
		for len(s.failures) > 0 && now.Sub(s.failures[0]) >= time.Minute {
			s.failures = s.failures[1:]
		}
		if len(s.failures) >= 10 {
			return 429, nil
		}
		if valid {
			var d Device
			var t string
			var err error
			switch path {
			case "/v2/enroll":
				d, t, err = enrollMember(s.db, q.Code, q.Name, q.ID)
			case "/v2/groups":
				d, t, err = enrollGroup(s.db, q.Code, q.Name)
			case "/v2/groups/recover":
				d, t, err = recoverGroup(s.db, q.Code, q.Name)
				if err == nil {
					s.disconnect(d.GroupID, "")
				}
			default:
				d, t, err = enrollHosted(s.db, q.Code, q.Name, q.ID)
			}
			if err == nil {
				return 201, reply{"device": d, "token": t}
			}
		}
		s.failures = append(s.failures, now)
		if len(s.failures) == 10 && now.Sub(s.lastAlert) >= time.Minute {
			log.Print("enrollment throttled")
			s.lastAlert = now
		}
		return 403, nil
	}
	token, ok := strings.CutPrefix(auth, "Bearer ")
	if !ok {
		return 401, nil
	}
	if path == "/v1/leave" && valid && len(token) == 43 {
		d, e := leave(s.db, token)
		if e != nil {
			return 401, nil
		}
		if d.Owner {
			s.disconnect(d.GroupID, "")
		} else {
			s.disconnect(d.GroupID, d.ID)
		}
		return 204, nil
	}
	me, err := authenticate(s.db, token)
	if err != nil {
		return 401, nil
	}
	if !valid {
		return 400, nil
	}
	switch path {
	case "/v2/groups/transfer":
		err = transferGroup(s.db, me, q.ID)
		if err == nil {
			s.disconnect(me.GroupID, "")
		}
	case "/v2/groups/recovery":
		code, e := issueRecovery(s.db, me)
		if e != nil {
			return 403, nil
		}
		return 201, reply{"code": code}
	case "/v1/devices":
		list, e := listDevices(s.db, me)
		if e != nil {
			return 503, nil
		}
		return 200, list
	case "/v1/heartbeat":
		err = heartbeat(s.db, me)
		if err == nil && s.turnReady() {
			return 200, reply{"turnAvailable": true}
		}
	case "/v1/relay":
		return s.relay(me, q, now)
	case "/v1/link":
		if !me.Owner || q.ID != "" || q.Code != "" {
			return 403, nil
		}
		d, t, e := linkPhone(s.db, me, q.Name)
		if e != nil {
			return 403, nil
		}
		return 201, reply{"device": d, "token": t}
	case "/v1/invite":
		code, e := invite(s.db, me)
		if e != nil {
			return 403, nil
		}
		return 201, reply{"code": code, "ttl": 300}
	case "/v1/approve":
		err = approve(s.db, me, q.ID)
	case "/v1/revoke":
		err = revoke(s.db, me, q.ID)
		if err == nil {
			s.disconnect(me.GroupID, q.ID)
		}
	case "/v1/favorite":
		err = favorite(s.db, me, q.ID, q.On)
	case "/v1/send":
		peer, e := scanDevice(s.db.QueryRow("SELECT "+deviceFields+",0 FROM devices d WHERE id=? AND group_id=? AND pending=0", q.Signal.To, me.GroupID), now.UnixMilli())
		if e != nil {
			return 403, nil
		}
		err = s.queue.send(me, peer, q.Signal)
	case "/v1/poll":
		return 200, reply{"signals": s.queue.poll(me)}
	case "/v1/turn":
		return s.turn(me, q.Signal.Session, now)
	default:
		if s.v2Endpoint(path) {
			return s.routeAction(me, path, q, now)
		}
		return 404, nil
	}
	if err != nil {
		return 403, nil
	}
	return 204, nil
}

// Check the database itself before migrations, including when a path alias
// or SQLite URI points at an existing database.
func checkDirectoryMode(db *sql.DB, lab bool) error {
	const labID = 0x444c4142 // DLAB
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var id int
	if err := tx.QueryRow("PRAGMA application_id").Scan(&id); err != nil {
		return err
	}
	if lab && id == 0 {
		var empty bool
		if err := tx.QueryRow("SELECT NOT EXISTS(SELECT 1 FROM sqlite_schema)").Scan(&empty); err != nil {
			return err
		}
		if !empty {
			return errDirectoryDenied
		}
		if _, err := tx.Exec(fmt.Sprintf("PRAGMA application_id=%d", labID)); err != nil {
			return err
		}
	} else if lab != (id == labID) {
		return errDirectoryDenied
	}
	return tx.Commit()
}

// The scratch image has no shell or HTTP utility. Probe the same virtual host
// and database as the gateway without creating or migrating any files.
func healthcheck() error {
	req, err := http.NewRequest(http.MethodGet, "http://127.0.0.1:17863/healthz", nil)
	if err != nil {
		return err
	}
	cfg, err := readHosts(os.Getenv)
	if err != nil {
		return err
	}
	req.Host = cfg.connect
	client := &http.Client{Timeout: 3 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("health probe returned %d", res.StatusCode)
	}
	return nil
}

func main() {
	file := flag.String("db", "/data/devices.db", "SQLite path")
	key := flag.String("turn-key", "", "optional coturn REST secret file")
	lab := flag.Bool("group-lab", false, "enable isolated multi-group testing on loopback port 17864")
	routes := flag.Bool("desktop-routes", false, "opt in existing directory to paired desktop routes")
	listen := flag.String("listen", "127.0.0.1:17863", "private HTTP listener behind HTTPS gateway")
	flag.Parse()
	if flag.Arg(0) == "healthcheck" {
		if err := healthcheck(); err != nil {
			log.Fatal(err)
		}
		return
	}
	if *lab && (*file == "/data/devices.db" || *key != "") {
		log.Fatal("group lab requires a separate test database and no TURN secret")
	}
	if flag.NArg() > 0 && flag.Arg(0) != "bootstrap" && !(flag.Arg(0) == "bootstrap-group" && *lab) {
		log.Fatal("invalid command or missing -group-lab")
	}
	db, err := sql.Open("sqlite", *file)
	if err != nil {
		log.Fatal(err)
	}
	defer db.Close()
	if err = checkDirectoryMode(db, *lab); err != nil {
		log.Fatal("database unavailable or incompatible with selected group mode")
	}
	if err = initDirectory(db); err != nil {
		log.Fatal(err)
	}
	if flag.Arg(0) == "bootstrap" {
		code, e := bootstrap(db)
		if e != nil {
			log.Fatal(e)
		}
		fmt.Println(code)
		return
	}
	if *lab && flag.Arg(0) == "bootstrap-group" {
		code, e := bootstrapGroup(db)
		if e != nil {
			log.Fatal(e)
		}
		fmt.Println(code)
		return
	}
	if os.Getenv("DL_UNIFIED") == "1" {
		hosts, err = unifiedHosts()
	} else {
		hosts, err = readHosts(os.Getenv)
	}
	if err != nil {
		log.Fatal(err)
	}
	addr := *listen
	if *lab {
		addr = "127.0.0.1:17864"
	}
	s := &service{db: db, groupLab: *lab, desktopRoutes: *routes}
	if *key != "" {
		raw, e := os.ReadFile(*key)
		if e != nil || len(bytes.TrimSpace(raw)) < 32 {
			log.Fatal("invalid TURN key")
		}
		s.secret = bytes.TrimSpace(raw)
	}
	go func() {
		for now := range time.Tick(5 * time.Second) {
			s.mu.Lock()
			for _, session := range s.routes.sessions {
				if session.browser != nil && !s.routeCurrent(session, now.UnixMilli()) {
					s.closeRoute(session)
				}
			}
			s.mu.Unlock()
		}
	}()
	go func() {
		for now := range time.Tick(time.Minute) {
			s.queue.mu.Lock()
			s.queue.prune(now)
			s.queue.mu.Unlock()
			if e := directoryWrite(db, func(tx *sql.Tx, ms int64) error {
				if e := directoryPrune(tx, ms); e != nil {
					return e
				}
				_, e := tx.Exec("DELETE FROM directory_audit WHERE at<=?", ms-directoryLifetime.Milliseconds())
				return e
			}); e != nil {
				log.Print("directory cleanup failed")
			}
			if s.routingEnabled() {
				s.pruneHosts(now.UnixMilli())
			}
		}
	}()
	srv := &http.Server{Addr: addr, Handler: s, ReadTimeout: 8 * time.Second, WriteTimeout: 10 * time.Second, IdleTimeout: 30 * time.Second, MaxHeaderBytes: 8192}
	if os.Getenv("DL_UNIFIED") == "1" {
		runUnified(srv, s)
		return
	}
	log.Fatal(srv.ListenAndServe())
}
