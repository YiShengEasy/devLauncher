package main

import (
	"bufio"
	"bytes"
	"crypto/sha1"
	"database/sql"
	"encoding/base64"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestPortalGuards(t *testing.T) {
	s := &service{}
	for _, test := range []struct {
		method, path, origin string
		status               int
	}{
		{"GET", "/api/ping", "", 503},
		{"GET", "/api/ping", "https://example.org", 403},
		{"GET", "/api/%70ing", "", 403},
		{"GET", "/api/tunnel", "", 403},
		{"GET", "/desktop/ws", "", 403},
		{"GET", "/v1/portal", "", 403},
		{"POST", "/api/pair", "", 403},
		{"POST", "/api/pair", "https://" + hosts.remote, 503},
		{"POST", "/api/events", "https://" + hosts.remote, 403},
		{"CONNECT", "/api/ping", "", 403},
	} {
		r := httptest.NewRequest(test.method, test.path, nil)
		r.Host = hosts.remote
		if test.origin != "" {
			r.Header.Set("Origin", test.origin)
		}
		w := httptest.NewRecorder()
		s.ServeHTTP(w, r)
		if w.Code != test.status {
			t.Fatalf("%s %s got %d", test.method, test.path, w.Code)
		}
	}
}

func TestPortalOwnerRoundTrip(t *testing.T) {
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err = initDirectory(db); err != nil {
		t.Fatal(err)
	}
	code, err := bootstrap(db)
	if err != nil {
		t.Fatal(err)
	}
	owner, token, err := enroll(db, code, "Mac")
	if err != nil {
		t.Fatal(err)
	}
	invitation, err := invite(db, owner)
	if err != nil {
		t.Fatal(err)
	}
	phone, peer, err := enroll(db, invitation, "Phone")
	if err != nil {
		t.Fatal(err)
	}
	if err = approve(db, owner, phone.ID); err != nil {
		t.Fatal(err)
	}
	s := &service{db: db}
	previous := hosts
	defer func() { hosts = previous }()
	hosts.connect = hosts.remote
	s.desktopRoutes = true
	srv := httptest.NewTLSServer(serveUnified(http.NewServeMux(), s, t.TempDir()))
	tlsConfig := srv.Client().Transport.(*http.Transport).TLSClientConfig.Clone()
	tlsConfig.ServerName = "example.com"
	dialer := websocket.Dialer{TLSClientConfig: tlsConfig, HandshakeTimeout: 3 * time.Second}
	defer srv.Close()
	dial := func(token string, want int) *websocket.Conn {
		t.Helper()
		headers := http.Header{"Host": {hosts.remote}, "Authorization": {"Bearer " + token}}
		ws, res, err := dialer.Dial("ws"+srv.URL[4:]+"/v1/portal", headers)
		if res == nil || res.StatusCode != want {
			t.Fatalf("bad registration %v", err)
		}
		if ws == nil {
			return nil
		}
		t.Cleanup(func() { ws.Close() })
		ws.SetReadDeadline(time.Now().Add(4 * time.Second))
		kind, data, err := ws.ReadMessage()
		if err != nil || kind != websocket.BinaryMessage || string(data) != "READY" {
			t.Fatal("expected READY")
		}
		return ws
	}
	dial(peer, 403)
	ws := dial(token, 101)
	client := srv.Client()
	client.Timeout = 3 * time.Second
	req, _ := http.NewRequest("POST", srv.URL+"/api/pair", strings.NewReader("{}"))
	req.Host = hosts.remote
	req.Header.Set("Origin", "https://"+hosts.remote)
	req.Header.Set("X-Codex-Remote", "1")
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer unwanted")
	req.Header.Set("X-Forwarded-For", "unwanted")
	req.Header.Set("Cookie", "unwanted=1; "+portalCookie+"-"+owner.ID+"=device")
	done := make(chan *http.Response, 1)
	go func() { res, _ := client.Do(req); done <- res }()
	var b bytes.Buffer
	for !bytes.HasSuffix(b.Bytes(), []byte("{}")) {
		kind, data, err := ws.ReadMessage()
		if err != nil || kind != websocket.BinaryMessage {
			t.Fatalf("request stream: %v", err)
		}
		b.Write(data)
	}
	parsed, err := http.ReadRequest(bufio.NewReader(&b))
	if err != nil {
		t.Fatal(err)
	}
	if parsed.Host != hosts.remote || parsed.RequestURI != "/api/pair" || parsed.Header.Get("Origin") != "https://"+hosts.remote || parsed.Header.Get("X-Codex-Remote") != "1" || parsed.Header.Get("Cookie") != portalCookie+"=device" || parsed.Header.Get("Authorization") != "" || parsed.Header.Get("X-Forwarded-For") != "" {
		t.Fatal("incorrect request headers")
	}
	err = ws.WriteMessage(websocket.BinaryMessage, []byte("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nSet-Cookie: "+portalCookie+"=new; Path=/; HttpOnly; Secure; SameSite=Strict\r\nSet-Cookie: other=no\r\n\r\n{}"))
	if err != nil {
		t.Fatal(err)
	}
	res := <-done
	if res == nil || res.StatusCode != 200 {
		t.Fatal("missing response")
	}
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	if err != nil || string(body) != "{}" || len(res.Cookies()) != 1 || res.Cookies()[0].Name != portalCookie+"-"+owner.ID || !res.Cookies()[0].Secure || res.Cookies()[0].SameSite != http.SameSiteStrictMode {
		t.Fatal("response scope")
	}
	active := dial(token, 101)
	// An upgraded desktop socket remains covered by owner revocation.
	browser := make(chan *websocket.Conn, 1)
	go func() {
		hdr := http.Header{"Host": {hosts.remote}, "Origin": {"https://" + hosts.remote}, "Cookie": {portalCookie + "-" + owner.ID + "=device"}}
		d := dialer
		conn, _, _ := d.Dial("ws"+srv.URL[4:]+"/desktop/ws", hdr)
		browser <- conn
	}()
	b.Reset()
	for !bytes.HasSuffix(b.Bytes(), []byte("\r\n\r\n")) {
		_, data, err := active.ReadMessage()
		if err != nil {
			t.Fatal(err)
		}
		b.Write(data)
	}
	upgrade, err := http.ReadRequest(bufio.NewReader(&b))
	if err != nil || upgrade.RequestURI != "/desktop/ws" || !websocket.IsWebSocketUpgrade(upgrade) {
		t.Fatal("desktop upgrade")
	}
	// RFC 6455 accept header for the synthetic Mac.
	accept := sha1.Sum([]byte(upgrade.Header.Get("Sec-WebSocket-Key") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
	response := "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + base64.StdEncoding.EncodeToString(accept[:]) + "\r\n\r\n"
	if err := active.WriteMessage(websocket.BinaryMessage, []byte(response)); err != nil {
		t.Fatal(err)
	}
	phoneWS := <-browser
	if phoneWS == nil {
		t.Fatal("desktop unavailable")
	}
	defer phoneWS.Close()
	phoneWS.SetReadDeadline(time.Now().Add(3 * time.Second))
	if err := active.WriteMessage(websocket.BinaryMessage, []byte{0x82, 2, 45, 67}); err != nil {
		t.Fatal(err)
	}
	if kind, frame, err := phoneWS.ReadMessage(); err != nil || kind != websocket.BinaryMessage || !bytes.Equal(frame, []byte{45, 67}) {
		t.Fatal("missing desktop frame")
	}
	if err := phoneWS.WriteMessage(websocket.TextMessage, []byte("ack")); err != nil {
		t.Fatal(err)
	}
	if _, frame, err := active.ReadMessage(); err != nil || len(frame) < 2 || frame[0] != 0x81 {
		t.Fatal("missing desktop ack")
	}

	if status, _ := s.handle("/v1/leave", "Bearer "+token, request{}, true); status != 204 {
		t.Fatal("leave")
	}
	if _, _, err := active.ReadMessage(); err == nil {
		t.Fatal("withdrawn registration left open")
	}
	dial(token, 403)
}
