package main

import (
	"crypto/pbkdf2"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/x509"
	"database/sql"
	"embed"
	"encoding/json"
	"encoding/pem"
	"errors"
	"log"
	"net/http"
	"net/mail"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

//go:embed admin/*
var adminFiles embed.FS

type adminConfig struct {
	Domain string `json:"domain"`
	IP     string `json:"ip"`
	Email  string `json:"email"`
	Salt   string `json:"salt"`
	Hash   []byte `json:"hash"`
}

func adminHash(password, salt string) []byte {
	key, err := pbkdf2.Key(sha256.New, password, []byte(salt), 600000, 32)
	if err != nil {
		panic(err)
	}
	return key
}

func (c adminConfig) valid() bool {
	ip, e := netip.ParseAddr(c.IP)
	if e != nil || !ip.Is4() || !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.As4()[0] == 0 || ip.As4()[0] >= 224 || netip.MustParsePrefix("100.64.0.0/10").Contains(ip) {
		return false
	}
	address, err := mail.ParseAddress(c.Email)
	return ((proxyMode() && c.Email == "") || (err == nil && address.Address == c.Email && len(c.Email) <= 254 && !strings.ContainsAny(c.Email, " \r\n"))) && (c.Domain == "" || validDNSName(c.Domain))
}

// Publish one complete file. Link refuses to overwrite an earlier setup.
func (c adminConfig) save(name string) error {
	f, err := os.CreateTemp(filepath.Dir(name), ".setup-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(c)
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Link(f.Name(), name)
}

func registerAdmin(mux *http.ServeMux, db *sql.DB) {
	if err := mountAdmin(mux, db, "/data/setup.json", directoryRandom(24)); err != nil {
		log.Fatal("admin setup: ", err)
	}
}

func mountAdmin(mux *http.ServeMux, db *sql.DB, path, code string) error {
	var cfg adminConfig
	data, err := os.ReadFile(path)
	switch {
	case errors.Is(err, os.ErrNotExist):
		log.Printf("DevLauncher /setup/ 安装码 %s", code)
	case err != nil:
		return err
	default:
		if json.Unmarshal(data, &cfg) != nil || len(cfg.Hash) != 32 || len(cfg.Salt) < 16 {
			return errors.New("invalid admin configuration")
		}
		code = ""
	}
	var mu sync.Mutex
	var session string
	var expiry, reset time.Time
	var failures int
	const cookie = "__Secure-devlauncher-admin"
	handler := func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "no-referrer")
		w.Header().Set("Content-Security-Policy", "default-src 'none'; img-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'")
		setup := strings.HasPrefix(r.URL.Path, "/setup/")
		file := strings.TrimPrefix(strings.TrimPrefix(r.URL.Path, "/setup/"), "/admin/")
		if file != "api" {
			if r.Method != "GET" {
				w.WriteHeader(405)
				return
			}
			switch file {
			case "":
				if setup != (len(data) == 0) {
					target := "/admin/"
					if !setup {
						target = "/setup/"
					}
					http.Redirect(w, r, target, 303)
					return
				}
				file = "index.html"
				w.Header().Set("Content-Type", "text/html; charset=utf-8")
			case "mode.json":
				if !setup {
					http.NotFound(w, r)
					return
				}
				w.Header().Set("Content-Type", "application/json")
				json.NewEncoder(w).Encode(reply{"proxy": proxyMode()})
				return
			case "admin.css":
				w.Header().Set("Content-Type", "text/css")
			case "admin.js":
				w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
			default:
				http.NotFound(w, r)
				return
			}
			b, _ := adminFiles.ReadFile("admin/" + file)
			w.Write(b)
			return
		}
		if r.Method != "POST" || r.Header.Get("Origin") != "https://"+r.Host || r.Header.Get("Content-Type") != "application/json" || !secureRequest(r) {
			w.WriteHeader(403)
			return
		}
		var q struct{ Action, Password, Code, Domain, IP, Email, Label string }
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&q) != nil {
			w.WriteHeader(400)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		respond := func(v any) { json.NewEncoder(w).Encode(v) }
		fail := func(status int, msg string) { w.WriteHeader(status); respond(map[string]string{"error": msg}) }
		mu.Lock()
		defer mu.Unlock()
		now := time.Now()
		if setup {
			if code == "" || q.Action != "setup" || subtle.ConstantTimeCompare([]byte(q.Code), []byte(code)) != 1 {
				fail(403, "安装码无效或已使用")
				return
			}
			c := adminConfig{Domain: strings.ToLower(strings.TrimSpace(q.Domain)), IP: q.IP, Email: q.Email, Salt: directoryRandom(24)}
			if !c.valid() || utf8.RuneCountInString(q.Password) < 12 || len(q.Password) > 512 {
				fail(400, "请检查公网 IPv4、域名、邮箱及密码长度")
				return
			}
			name := c.Domain
			if name == "" {
				name = c.IP
			}
			target, e := publicAuthority(name)
			if e != nil || proxyMode() && target != r.Host {
				fail(400, "请填写浏览器访问的代理域名或 IP，并确认外部端口正确")
				return
			}
			c.Hash = adminHash(q.Password, c.Salt)
			if c.save(path) != nil {
				fail(500, "无法保存安装配置，请检查数据卷")
				return
			}
			code = ""
			respond(reply{"host": target, "proxy": proxyMode()})
			return
		}
		if db == nil || len(cfg.Hash) == 0 {
			fail(503, "服务尚未就绪")
			return
		}
		if q.Action == "login" {
			if now.After(reset) {
				failures = 0
				reset = now.Add(time.Minute)
			}
			if failures >= 6 {
				fail(429, "尝试次数过多，请稍后重试")
				return
			}
			if subtle.ConstantTimeCompare(adminHash(q.Password, cfg.Salt), cfg.Hash) != 1 {
				failures++
				fail(401, "管理员密码错误")
				return
			}
			failures = 0
			session = directoryRandom(32)
			expiry = now.Add(2 * time.Hour)
			http.SetCookie(w, &http.Cookie{Name: cookie, Value: session, Path: "/admin/", Secure: true, HttpOnly: true, SameSite: http.SameSiteStrictMode})
			respond(true)
			return
		}
		t, e := r.Cookie(cookie)
		if e != nil || session == "" || now.After(expiry) || subtle.ConstantTimeCompare([]byte(session), []byte(t.Value)) != 1 {
			fail(401, "请登录")
			return
		}
		switch q.Action {
		case "logout":
			session = ""
			http.SetCookie(w, &http.Cookie{Name: cookie, Path: "/admin/", MaxAge: -1, Secure: true, HttpOnly: true, SameSite: http.SameSiteStrictMode})
			respond(true)
		case "invite":
			value, err := bootstrap(db)
			if err != nil {
				fail(409, "已有设备时请由组主邀请新成员")
				return
			}
			respond(map[string]string{"value": value})
		case "key":
			if len(q.Label) > 100 {
				fail(400, "名称过长")
				return
			}
			value, err := createSyncKey(db, q.Label)
			if err != nil {
				fail(500, "创建同步密钥失败")
				return
			}
			respond(map[string]string{"value": value})
		case "overview":
			var count, active, groups, nkeys, size int64
			if db.QueryRow("SELECT count(*),count(*) FILTER (WHERE pending=0 AND last_seen>?),count(DISTINCT group_id) FROM devices WHERE expires_at>?", now.Add(-5*time.Minute).UnixMilli(), now.UnixMilli()).Scan(&count, &active, &groups) != nil || db.QueryRow("SELECT (SELECT count(*) FROM sync_keys),coalesce(sum(size_bytes),0) FROM sync_snapshots").Scan(&nkeys, &size) != nil {
				fail(500, "统计暂不可用")
				return
			}
			rows, err := db.Query("SELECT name,owner,pending,last_seen FROM devices WHERE expires_at>? ORDER BY last_seen DESC LIMIT 100", now.UnixMilli())
			if err != nil {
				fail(500, "设备列表暂不可用")
				return
			}
			defer rows.Close()
			type device struct {
				Name           string
				Owner, Pending bool
				Last           int64
			}
			devices := []device{}
			for rows.Next() {
				var d device
				if rows.Scan(&d.Name, &d.Owner, &d.Pending, &d.Last) != nil {
					fail(500, "设备记录异常")
					return
				}
				devices = append(devices, d)
			}
			if rows.Err() != nil {
				fail(500, "设备列表暂不可用")
				return
			}
			rows.Close()
			var bytes int64
			if db.QueryRow("SELECT page_count*page_size FROM pragma_page_count(),pragma_page_size()").Scan(&bytes) != nil {
				fail(500, "无法读取数据库占用")
				return
			}
			events, err := db.Query(`SELECT a.at,a.action,coalesce(d.name,substr(a.actor,1,8)),coalesce(t.name,substr(a.target,1,8))
 FROM directory_audit a LEFT JOIN devices d ON d.id=a.actor LEFT JOIN devices t ON t.id=a.target
 ORDER BY a.at DESC,a.rowid DESC LIMIT 20`)
			if err != nil {
				fail(500, "审计记录暂不可用")
				return
			}
			defer events.Close()
			type event struct {
				At                    int64
				Action, Actor, Target string
			}
			audit := []event{}
			for events.Next() {
				var e event
				if events.Scan(&e.At, &e.Action, &e.Actor, &e.Target) != nil {
					fail(500, "审计记录异常")
					return
				}
				audit = append(audit, e)
			}
			if events.Err() != nil {
				fail(500, "审计记录暂不可用")
				return
			}
			var expiry int64
			if data, err := os.ReadFile("/tls/fullchain.pem"); err == nil {
				if block, _ := pem.Decode(data); block != nil {
					if cert, err := x509.ParseCertificate(block.Bytes); err == nil {
						expiry = cert.NotAfter.UnixMilli()
					}
				}
			}
			respond(map[string]any{"audit": audit, "dbBytes": bytes, "certificateExpiry": expiry, "proxy": proxyMode(), "turn": os.Getenv("DL_TURN") == "1", "domain": cfg.Domain, "ip": cfg.IP, "devices": devices, "count": count, "groups": groups, "active": active, "keys": nkeys, "size": size})
		default:
			w.WriteHeader(400)
		}
	}
	mux.HandleFunc("/admin/", handler)
	mux.HandleFunc("/setup/", handler)
	return nil
}
