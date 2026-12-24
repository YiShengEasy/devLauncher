package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/netip"
	"os"
	"regexp"
	"strings"
	"time"
)

type config struct {
	Mac, Code string
	Expires   int64
}

var dnsLabel = regexp.MustCompile("^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$")

func validHost(host string) bool {
	if ip, err := netip.ParseAddr(host); err == nil {
		return ip.Is4() && ip.IsGlobalUnicast() && !ip.IsPrivate()
	}
	labels := strings.Split(host, ".")
	if len(host) > 253 || len(labels) < 2 || !strings.ContainsAny(strings.ToLower(labels[len(labels)-1]), "abcdefghijklmnopqrstuvwxyz") {
		return false
	}
	for _, label := range labels {
		if !dnsLabel.MatchString(label) {
			return false
		}
	}
	return true
}

func isHex(s string, size int) bool {
	_, err := hex.DecodeString(s)
	return len(s) == size && err == nil
}

func initialize(out io.Writer) error {
	if _, err := os.Lstat("phone"); !os.IsNotExist(err) {
		return errors.New("existing phone state or unreadable data directory")
	}
	n, err := rand.Int(rand.Reader, big.NewInt(100000000))
	if err != nil {
		return err
	}
	code := fmt.Sprintf("%08d", n)
	mac := random()
	cfg := config{digest(mac), digest(code), time.Now().Add(5 * time.Minute).Unix()}
	f, err := os.OpenFile("config.json", os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	err = json.NewEncoder(f).Encode(cfg)
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	_, err = fmt.Fprintf(out, "Mac token: %s\nPhone pairing code (5 min): %s\n", mac, code)
	return err
}

func loadBroker() (*broker, error) {
	raw, err := os.ReadFile("config.json")
	if os.IsNotExist(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var cfg config
	if json.Unmarshal(raw, &cfg) != nil || !isHex(cfg.Mac, 64) || !isHex(cfg.Code, 64) || cfg.Expires <= 0 {
		return nil, errors.New("invalid config.json")
	}
	phone, err := os.ReadFile("phone")
	if err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	hash := strings.TrimSpace(string(phone))
	if err == nil && !isHex(hash, 64) {
		return nil, errors.New("invalid phone state")
	}
	return &broker{mac: cfg.Mac, code: cfg.Code, expiry: time.Unix(cfg.Expires, 0), phone: hash}, nil
}
