package web

import (
	"net/http/httptest"
	"testing"
)

func TestTrustedProxiesResolveTheRightmostUntrustedHop(t *testing.T) {
	proxies, err := ParseTrustedProxies(" 172.16.0.0/12, 10.1.2.3 ,, fd00::/8 ")
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct{ peer, forwarded, want string }{
		{"172.18.0.5:4000", "198.51.100.7, 203.0.113.9, 172.18.0.3", "203.0.113.9"},
		{"127.0.0.1:4000", "203.0.113.9", "203.0.113.9"},
		{"[::ffff:172.18.0.5]:4000", "203.0.113.9", "203.0.113.9"},
		{"10.1.2.3:4000", "10.1.2.3", "10.1.2.3"},
		{"198.51.100.1:4000", "203.0.113.9", "198.51.100.1"},
		{"172.18.0.5:4000", "", "172.18.0.5"},
		{"172.18.0.5:4000", "not-an-ip, 203.0.113.9", "203.0.113.9"},
		{"[fd00::1]:4000", "2001:db8::5", "2001:db8::5"},
		{"no-port", "203.0.113.9", "no-port"},
	}
	for _, c := range cases {
		r := httptest.NewRequest("POST", "/api/users/login", nil)
		r.RemoteAddr = c.peer
		if c.forwarded != "" {
			r.Header.Set("X-Forwarded-For", c.forwarded)
		}
		if got := proxies.ClientIP(r); got != c.want {
			t.Errorf("peer %s, X-Forwarded-For %q: got %s, want %s", c.peer, c.forwarded, got, c.want)
		}
	}

	var none *TrustedProxies
	r := httptest.NewRequest("GET", "/", nil)
	r.RemoteAddr = "127.0.0.1:1"
	r.Header.Set("X-Forwarded-For", "203.0.113.9")
	if got := none.ClientIP(r); got != "127.0.0.1" {
		t.Errorf("without trusted proxies the socket peer is used, got %s", got)
	}

	for _, bad := range []string{"10.0.0.0/99", "not-an-ip"} {
		if _, err := ParseTrustedProxies(bad); err == nil {
			t.Errorf("expected %q to be rejected", bad)
		}
	}
}
