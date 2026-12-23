package main

import (
	"net/http/httptest"
	"testing"
)

func TestObservedIPv4(t *testing.T) {
	for _, tc := range []struct{ peer, ip, want string }{
		{"127.0.0.1:1010", "8.8.4.4", "8.8.4.4"},
		{"8.8.8.8:1010", "8.8.4.4", ""},
		{"127.0.0.1:1010", "10.0.0.1", ""},
		{"127.0.0.1:1010", "8.8.8.8, 8.8.4.4", ""},
	} {
		r := httptest.NewRequest("POST", "/api/direct", nil)
		r.RemoteAddr = tc.peer
		r.Header.Set("X-DL-Observed-IP", tc.ip)
		if got := observedIPv4(r); got != tc.want {
			t.Fatalf("unexpected observation %q", got)
		}
		r.Header.Add("X-DL-Observed-IP", "8.8.4.4")
		if observedIPv4(r) != "" {
			t.Fatal("duplicate headers accepted")
		}
	}
}
