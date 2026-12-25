package main

import (
	"crypto/tls"
	"encoding/json"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

func unifiedHosts() (endpoints, error) {
	name := os.Getenv("REMOTE_HOST")
	authority, err := publicAuthority(name)
	if err != nil {
		return endpoints{}, err
	}
	if name == "" {
		return endpoints{}, nil
	} // setup
	ip, e := netip.ParseAddr(os.Getenv("PUBLIC_IP"))
	if e != nil || !ip.Is4() || !ip.IsGlobalUnicast() || ip.IsPrivate() || (name != ip.String() && !validDNSName(name)) {
		return endpoints{}, fmt.Errorf("invalid deployment address")
	}
	return endpoints{connect: authority, remote: authority, turn: name, public: ip}, nil
}
func portalRequest(p string) bool {
	return strings.HasPrefix(p, "/api/") || strings.HasPrefix(p, "/s/") || p == "/desktop/ws" || p == "/v1/portal" || p == "/v2/portal" || p == "/v2/handoff"
}
func browserFiles(dir string) http.Handler {
	files := http.FileServer(http.Dir(dir))
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		if strings.HasSuffix(p, "/") {
			p += "index.html"
		}
		if info, e := os.Stat(path.Join(dir, p)); e != nil || !info.Mode().IsRegular() {
			http.NotFound(w, r)
			return
		}
		frame := "'none'"
		w.Header().Set("X-Frame-Options", "DENY")
		if p == "/desktop/index.html" {
			frame = "'self'"
			w.Header().Set("X-Frame-Options", "SAMEORIGIN")
		}
		w.Header().Set("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src blob:; font-src 'self' blob:; connect-src 'self' wss://"+hosts.remote+"; worker-src 'self'; frame-src 'self'; manifest-src 'self'; frame-ancestors "+frame+"; base-uri 'none'; form-action 'none'")
		files.ServeHTTP(w, r)
	})
}

type quota struct {
	start time.Time
	n     int
}

func unifiedHandler(s *service, dir string) http.Handler {
	mux := http.NewServeMux()
	registerAdmin(mux, s.db)
	return serveUnified(mux, s, dir)
}
func serveUnified(mux *http.ServeMux, s *service, dir string) http.Handler {
	setup := hosts.remote == ""
	if !setup {
		registerSync(mux, s.db)
		origin := "https://" + hosts.remote
		mux.HandleFunc("GET /admin/server.png", serverQR(origin))
		config := reply{"version": 1, "remote": origin, "connect": origin, "turnHost": hosts.turn, "publicIP": hosts.public.String(), "turnEnabled": len(s.secret) > 0}
		body, _ := json.Marshal(config)
		runtime, _ := json.Marshal(reply{"origin": origin, "publicIP": config["publicIP"], "turnEnabled": config["turnEnabled"], "turnHost": hosts.turn})
		mux.HandleFunc("/.well-known/devlauncher.json", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.Write(body)
		})
		mux.HandleFunc("/runtime-config.js", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/javascript")
			fmt.Fprintf(w, "window.devLauncherServer = Object.freeze(%s);", runtime)
		})
		for _, p := range []string{"/v1/", "/v2/", "/api/", "/s/", "/desktop/ws", "/healthz"} {
			mux.Handle(p, s)
		}
		mux.Handle("/", browserFiles(dir))
	}
	var mu sync.Mutex
	limits := map[string]quota{}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		r.Header.Del("X-DL-Observed-IP")
		if proxyMode() && !forwardedHTTPS(r) {
			w.WriteHeader(403)
			return
		}
		if !setup {
			if r.Host != hosts.remote && !(hosts.remote == hosts.turn && r.Host == hosts.remote+":443") {
				w.WriteHeader(403)
				return
			}
			r.Host = hosts.remote
			w.Header().Set("Strict-Transport-Security", "max-age=86400")
		}
		p := r.URL.Path
		if r.URL.IsAbs() || r.URL.RawPath != "" || path.Clean(p) != strings.TrimSuffix(p, "/") && p != "/" {
			w.WriteHeader(400)
			return
		}
		if setup && !strings.HasPrefix(p, "/setup/") {
			http.Redirect(w, r, "/setup/", 303)
			return
		}
		ip, _, _ := net.SplitHostPort(r.RemoteAddr)
		if forwardedHTTPS(r) {
			if real := net.ParseIP(r.Header.Get("X-Real-IP")); real != nil {
				ip = real.String()
			}
		}
		mu.Lock()
		q := limits[ip]
		if time.Since(q.start) >= time.Second {
			q = quota{start: time.Now()}
		}
		q.n++
		if len(limits) >= 8192 {
			for k, v := range limits {
				if time.Since(v.start) >= time.Second {
					delete(limits, k)
				}
			}
		}
		if len(limits) < 8192 {
			limits[ip] = q
		} else {
			q.n = 201
		}
		mu.Unlock()
		if q.n > 200 {
			w.WriteHeader(429)
			return
		}
		mux.ServeHTTP(w, r)
	})
}
func runUnified(srv *http.Server, s *service) {
	srv.Handler = unifiedHandler(s, "/web")
	srv.Addr = ":443"
	srv.ReadTimeout = 30 * time.Second
	srv.ReadHeaderTimeout = 8 * time.Second
	srv.WriteTimeout = 120 * time.Second
	if proxyMode() {
		srv.Addr = ":8080"
		log.Fatal(srv.ListenAndServe())
	}
	var cert atomic.Pointer[tls.Certificate]
	reload := func() error {
		c, e := tls.LoadX509KeyPair("/tls/fullchain.pem", "/tls/privkey.pem")
		if e == nil {
			cert.Store(&c)
		}
		return e
	}
	if err := reload(); err != nil {
		log.Fatal(err)
	}
	go func() {
		for range time.Tick(time.Minute) {
			if e := reload(); e != nil {
				log.Print(e)
			}
		}
	}()
	srv.TLSConfig = &tls.Config{MinVersion: tls.VersionTLS12, GetCertificate: func(*tls.ClientHelloInfo) (*tls.Certificate, error) { return cert.Load(), nil }}
	log.Fatal(srv.ListenAndServeTLS("", ""))
}
