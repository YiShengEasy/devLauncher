package main

import (
	"context"
	"encoding/json"
	"io"
	"log"
	"mime"
	"net"
	"net/http"
	"net/http/httputil"
	"strconv"
	"strings"
	"time"

	"github.com/gorilla/websocket"
)

const portalCookie = "__Host-codex-remote"

// A slot carries exactly one exchange. Empty generation denotes the one
// explicitly migrated v1 destination, never a wildcard for a v2 route.
type portalSlot struct {
	owner               Device
	generation, session string
	ws                  *websocket.Conn
	local, stream       net.Conn
	ready, busy         bool // protected by service.mu
}

func (slot *portalSlot) close() {
	slot.local.Close()
	slot.stream.Close()
	slot.ws.Close()
}

// Keep reading even while idle so close frames and pong deadlines remove
// stale registrations before a browser request claims them.
func (slot *portalSlot) pump() {
	defer slot.close()
	slot.ws.SetReadLimit(1 << 20)
	extend := func(string) error { return slot.ws.SetReadDeadline(time.Now().Add(55 * time.Second)) }
	extend("")
	slot.ws.SetPongHandler(extend)
	go func() {
		defer slot.close()
		buf := make([]byte, 32768)
		for {
			n, err := slot.stream.Read(buf)
			if n > 0 {
				slot.ws.SetWriteDeadline(time.Now().Add(20 * time.Second))
				if slot.ws.WriteMessage(websocket.BinaryMessage, buf[:n]) != nil {
					return
				}
			}
			if err != nil {
				return
			}
		}
	}()
	for {
		typ, reader, err := slot.ws.NextReader()
		if err != nil || typ != websocket.BinaryMessage {
			return
		}
		slot.stream.SetWriteDeadline(time.Now().Add(25 * time.Second))
		if _, err = io.Copy(slot.stream, reader); err != nil {
			return
		}
	}
}

func (s *service) registerPortal(w http.ResponseWriter, r *http.Request) {
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
	if !ok || len(token) != 43 || len(r.Header.Values("Authorization")) != 1 || r.Header.Get("Origin") != "" {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	s.mu.Lock()
	owner, err := authenticate(s.db, token)
	var generation string
	if r.URL.Path == "/v2/portal" {
		generation = r.Header.Get("X-DL-Generation")
		if !s.routingEnabled() || len(generation) != 22 || len(r.Header.Values("X-DL-Generation")) != 1 ||
			s.routes.hosts[hostKey{owner.GroupID, owner.ID}] != generation || !isDirectoryHost(s.db, owner) {
			err = errDirectoryDenied
		}
	} else if err == nil && !legacyPortalOwner(s.db, owner) {
		err = errDirectoryDenied
	}
	if err != nil {
		s.mu.Unlock()
		w.WriteHeader(http.StatusForbidden)
		return
	}
	var registered, groupSlots int
	for slot := range s.portals {
		if slot.owner.GroupID == owner.GroupID {
			groupSlots++
			if slot.owner.ID == owner.ID && slot.generation == generation {
				registered++
			}
		}
	}
	if registered >= 16 || groupSlots >= 64 || len(s.portals) >= 256 {
		s.mu.Unlock()
		w.WriteHeader(http.StatusTooManyRequests)
		return
	}
	// Only the upgrade handshake is serialized with leave. The stream never
	// holds the directory lock while waiting for data from the owner.
	up := websocket.Upgrader{HandshakeTimeout: 2 * time.Second}
	ws, err := up.Upgrade(w, r, nil)
	if err != nil {
		s.mu.Unlock()
		return
	}
	a, b := net.Pipe()
	slot := &portalSlot{owner: owner, generation: generation, ws: ws, local: a, stream: b}
	if s.portals == nil {
		s.portals = make(map[*portalSlot]bool)
	}
	s.portals[slot] = true
	s.mu.Unlock()
	defer func() {
		slot.close()
		s.mu.Lock()
		delete(s.portals, slot)
		s.mu.Unlock()
	}()
	ws.SetWriteDeadline(time.Now().Add(3 * time.Second))
	if ws.WriteMessage(websocket.BinaryMessage, []byte("READY")) != nil {
		return
	}
	expiry := time.AfterFunc(time.Until(time.UnixMilli(owner.ExpiresAt)), slot.close)
	defer expiry.Stop()
	done := make(chan struct{})
	defer close(done)
	go func() {
		ticker := time.NewTicker(20 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ticker.C:
				if ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(5*time.Second)) != nil {
					slot.close()
					return
				}
			}
		}
	}()
	s.mu.Lock()
	slot.ready = true
	s.mu.Unlock()
	slot.pump()
}

func portalPath(method, path string) bool {
	switch method {
	case "GET":
		switch path {
		case "/api/ping", "/api/state", "/api/connect", "/api/quota", "/api/thread", "/api/events", "/api/files", "/api/file", "/api/image", "/desktop/ws":
			return true
		}
	case "POST":
		switch path {
		case "/api/pair", "/api/connect", "/api/turn", "/api/desktop", "/api/direct", "/api/drop/received", "/api/upload", "/api/send", "/api/respond", "/api/interrupt", "/api/logout":
			return true
		}
	}
	return false
}

func observedIPv4(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil && hosts.remote == hosts.connect && secureRequest(r) {
		if forwardedHTTPS(r) {
			host = r.Header.Get("X-Real-IP")
		}
		ip := net.ParseIP(host).To4()
		if ip != nil && ip.IsGlobalUnicast() && !ip.IsPrivate() {
			return ip.String()
		}
		return ""
	}
	if err != nil || !hosts.trustsProxy(host) || len(r.Header.Values("X-DL-Observed-IP")) != 1 {
		return ""
	}
	ip := net.ParseIP(r.Header.Get("X-DL-Observed-IP")).To4()
	if ip == nil || !ip.IsGlobalUnicast() || ip.IsPrivate() {
		return ""
	}
	return ip.String()
}

// A group host may return data, but must not serve executable documents,
// redirects or origin-wide browser policy on the shared site.
func scopedResponse(res *http.Response, desktop bool) error {
	h := res.Header
	res.Header = make(http.Header)
	res.Trailer = nil
	if desktop && res.StatusCode == http.StatusSwitchingProtocols && strings.EqualFold(h.Get("Upgrade"), "websocket") {
		res.Header.Set("Connection", "Upgrade")
		res.Header.Set("Upgrade", "websocket")
		res.Header.Set("Sec-WebSocket-Accept", h.Get("Sec-WebSocket-Accept"))
		return nil
	}
	if res.StatusCode < 200 || res.StatusCode/100 == 3 {
		return errDirectoryDenied
	}
	kind, _, err := mime.ParseMediaType(h.Get("Content-Type"))
	if res.StatusCode == http.StatusNoContent {
		kind, err = "application/json", nil
	}
	if err != nil {
		return errDirectoryDenied
	}
	switch kind {
	case "application/json", "text/event-stream", "application/x-ndjson":
		res.Header.Set("Content-Type", kind+"; charset=utf-8")
	case "image/jpeg", "image/webp", "image/png", "image/gif", "application/octet-stream":
		res.Header.Set("Content-Type", kind)
		if kind == "application/octet-stream" {
			res.Header.Set("Content-Disposition", "attachment")
		}
	default:
		return errDirectoryDenied
	}
	if enc := h.Get("Content-Encoding"); enc == "br" || enc == "gzip" {
		res.Header.Set("Content-Encoding", enc)
	}
	res.Header.Set("Content-Security-Policy", "default-src 'none'; sandbox")
	res.Header.Set("Cross-Origin-Resource-Policy", "same-origin")
	// Go's chunked reader can populate trailers even when not announced.
	res.Body = &scopedBody{res.Body, res}
	return nil
}

type scopedBody struct {
	io.ReadCloser
	res *http.Response
}

// ReverseProxy normally forwards informational headers before ModifyResponse.
// Drop early hints from group hosts and restore policy after the proxy clears
// interim headers. Unwrap preserves streaming flushes and WebSocket upgrades.
type scopedWriter struct{ http.ResponseWriter }

func (w scopedWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }
func (w scopedWriter) WriteHeader(code int) {
	if code < 200 && code != http.StatusSwitchingProtocols {
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.ResponseWriter.WriteHeader(code)
}

func (body *scopedBody) Read(p []byte) (int, error) {
	n, err := body.ReadCloser.Read(p)
	if err != nil {
		body.res.Trailer = nil
	}
	return n, err
}

func (s *service) servePortal(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	path := r.URL.Path
	if path == "/healthz" && r.Method == "GET" {
		json.NewEncoder(w).Encode(reply{"status": "ok"})
		return
	}
	if s.routingEnabled() && path == "/api/group" {
		s.phoneGroup(w, r)
		return
	}
	if s.routingEnabled() && path == "/v2/handoff" {
		s.exchangeRoute(w, r)
		return
	}
	if r.Method == "GET" && (path == "/v1/portal" || s.routingEnabled() && path == "/v2/portal") && r.URL.RawQuery == "" && r.URL.RawPath == "" && websocket.IsWebSocketUpgrade(r) {
		s.registerPortal(w, r)
		return
	}
	id, path := splitRoute(path)
	if id != "" && !s.routingEnabled() {
		w.WriteHeader(403)
		return
	}
	origin := r.Header.Get("Origin")
	site := r.Header.Get("Sec-Fetch-Site")
	desktop := path == "/desktop/ws"
	scopedRTC := s.groupLab && id != "" && path == "/api/rtc" && r.Method == "POST"
	preflight := id != "" && path == "/api/desktop" && r.Method == "GET" && r.URL.RawQuery == ""
	if (!preflight && !scopedRTC && !portalPath(r.Method, path)) || r.URL.RawPath != "" || r.URL.IsAbs() || len(r.Header.Values("Origin")) > 1 ||
		(origin != "" && origin != "https://"+hosts.remote) || ((r.Method == "POST" || desktop) && origin == "") ||
		(site != "" && site != "none" && site != "same-origin") || desktop != websocket.IsWebSocketUpgrade(r) ||
		(!desktop && r.Header.Get("Upgrade") != "") || desktop && r.URL.RawQuery != "" {
		w.WriteHeader(403)
		return
	}
	if r.ContentLength > 12<<20 || r.Method == "GET" && r.ContentLength != 0 {
		w.WriteHeader(413)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 12<<20)
	var chosen *portalSlot
	var cookie *http.Cookie
	var cookieName string
	s.mu.Lock()
	var session *routeSession
	if id != "" {
		session = s.browserRoute(r, id, path)
		if session == nil {
			s.mu.Unlock()
			w.WriteHeader(403)
			return
		}
	}
	for slot := range s.portals {
		if !slot.ready || slot.busy || slot.owner.ExpiresAt <= time.Now().UnixMilli() {
			continue
		}
		if session != nil {
			if slot.generation != session.generation || slot.owner.ID != session.Target || slot.owner.GroupID != session.group {
				continue
			}
			cookieName = portalCookie + "-" + session.Target + "-" + session.Source
		} else {
			if slot.generation != "" || !legacyPortalOwner(s.db, slot.owner) {
				continue
			}
			cookieName = portalCookie + "-" + slot.owner.ID
		}
		cookies := r.CookiesNamed(cookieName)
		if len(cookies) > 1 {
			s.mu.Unlock()
			w.WriteHeader(403)
			return
		}
		if len(cookies) == 1 {
			cookie = cookies[0]
		}
		if path != "/api/pair" && cookie == nil {
			s.mu.Unlock()
			w.WriteHeader(401)
			io.WriteString(w, `{"error":"Pairing required"}`)
			return
		}
		chosen = slot
		slot.busy = true
		slot.session = id
		break
	}
	s.mu.Unlock()
	if chosen == nil {
		portalUnavailable(w)
		return
	}
	defer chosen.close()
	// Never dial a user-provided address. No transport reuse or automatic
	// retries of operations whose acknowledgement may have been lost.
	tr := &http.Transport{
		DialContext:        func(context.Context, string, string) (net.Conn, error) { return chosen.local, nil },
		DisableCompression: true, DisableKeepAlives: true, ResponseHeaderTimeout: 60 * time.Second,
		MaxResponseHeaderBytes: 32768,
	}
	proxy := &httputil.ReverseProxy{
		Transport:    tr,
		ErrorLog:     log.New(io.Discard, "", 0),
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) { portalUnavailable(w) },
		Rewrite: func(req *httputil.ProxyRequest) {
			out := req.Out
			out.URL.Scheme = "http"
			out.URL.Path = path
			out.URL.Host = hosts.remote
			out.Host = hosts.remote
			out.Header = make(http.Header)
			for _, name := range []string{"Origin", "Content-Type", "Accept", "Accept-Encoding", "Sec-Fetch-Site", "X-Codex-Remote", "X-Codex-Identity", "User-Agent"} {
				if v := req.In.Header.Get(name); v != "" {
					out.Header.Set(name, v)
				}
			}
			if session != nil {
				out.Header.Set("X-DL-Pairing", session.Target+"."+session.Source)
				out.Header.Set("X-DL-Request", session.ID)
				out.Header.Set("X-DL-Scope", session.Purpose)
				out.Header.Set("X-DL-Deadline", strconv.FormatInt(session.ExpiresAt, 10))
			}
			// Only the loopback TLS gateway can attest an IPv4 address.
			// Never use X-Forwarded-For or a caller-provided ICE destination.
			if path == "/api/direct" && r.Method == "POST" {
				if ip := observedIPv4(req.In); ip != "" {
					out.Header.Set("X-DL-Observed-IP", ip)
				}
			}
			if cookie != nil {
				out.AddCookie(&http.Cookie{Name: portalCookie, Value: cookie.Value})
			}
			if desktop {
				out.Header.Set("Connection", "Upgrade")
				out.Header.Set("Upgrade", "websocket")
				for _, k := range []string{"Sec-WebSocket-Key", "Sec-WebSocket-Version"} {
					out.Header.Set(k, req.In.Header.Get(k))
				}
			}
		},
		ModifyResponse: func(res *http.Response) error {
			cookies := res.Cookies()
			if id != "" {
				if err := scopedResponse(res, desktop); err != nil {
					return err
				}
			}
			res.Header.Del("Set-Cookie")
			for _, c := range cookies {
				if c.Name != portalCookie || !c.Secure || !c.HttpOnly || c.Path != "/" || c.Domain != "" {
					continue
				}
				if id != "" && path != "/api/pair" {
					continue
				}
				c.Name = cookieName
				c.SameSite = http.SameSiteStrictMode
				res.Header.Add("Set-Cookie", c.String())
			}
			return nil
		},
	}
	// Long-lived events and desktop sockets outlive the coordinator's
	// short request timeout. Nginx limits slow browser clients separately.
	http.NewResponseController(w).SetWriteDeadline(time.Time{})
	w.Header().Del("Content-Type")
	if id != "" {
		w = scopedWriter{w}
	}
	proxy.ServeHTTP(w, r)
}

func portalUnavailable(w http.ResponseWriter) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Retry-After", "2")
	w.WriteHeader(503)
	io.WriteString(w, `{"error":"Host unavailable"}`)
}
