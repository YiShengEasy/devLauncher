package main

import (
	"net/http/httptest"
	"testing"
)

func TestObservedIPv4(t *testing.T) {
	for _, tc := range []struct{ peer, ip, want string }{
		{"127.0.0.1:1010", "192.0.2.44", "192.0.2.44"},
		{"192.0.2.88:1010", "192.0.2.44", ""},
		{"127.0.0.1:1010", "10.0.0.1", ""},
		{"127.0.0.1:1010", "192.0.2.88, 192.0.2.44", ""},
	} {
		r := httptest.NewRequest("POST", "/api/direct", nil)
		r.RemoteAddr = tc.peer
		r.Header.Set("X-DL-Observed-IP", tc.ip)
		if got := observedIPv4(r); got != tc.want {
			t.Fatalf("unexpected observation %q", got)
		}
		r.Header.Add("X-DL-Observed-IP", "192.0.2.44")
		if observedIPv4(r) != "" {
			t.Fatal("duplicate headers accepted")
		}
	}
}
