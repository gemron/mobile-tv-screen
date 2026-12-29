package main

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestPassiveRangeJoinsPlayback(t *testing.T) {
	started, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	var calls atomic.Int32
	origin := makeRangeServer([]byte("movie-data"), func(_, _ int64, r *http.Request) {
		if calls.Add(1) == 1 {
			close(started)
		}
		select {
		case <-release:
		case <-r.Context().Done():
		}
	})
	defer origin.Close()
	c := NewOriginalCache(CacheConfig{})
	defer c.Close()
	defer once.Do(func() { close(release) })
	req := httptest.NewRequest("GET", "/proxy/range", nil)
	req.Header.Set("Range", "bytes=0-")
	done := make(chan bool, 1)
	go func() { done <- c.ServeRange(httptest.NewRecorder(), req, origin.URL, http.Header{}, "scope", false) }()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("playback did not start")
	}
	_, _, pending := c.cachedInterval(sourceHash(origin.URL, "scope"), 1, 4)
	if pending == nil {
		t.Fatal("probe did not join the running playback fill")
	}
	once.Do(func() { close(release) })
	select {
	case <-pending:
	case <-time.After(3 * time.Second):
		t.Fatal("fill did not notify passive readers")
	}
	if !<-done {
		t.Fatal("playback failed")
	}
	read := func() *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "/cache/range?scope=scope&url="+url.QueryEscape(origin.URL), nil)
		r.Header.Set("Range", "bytes=1-4")
		w := httptest.NewRecorder()
		c.serveCachedRange(w, r)
		return w
	}
	if res := read(); res.Code != 206 || res.Body.String() != "ovie" {
		t.Fatalf("unexpected probe response %d %q", res.Code, res.Body)
	}
	c.Clear()
	if read().Code != 204 || calls.Load() != 1 {
		t.Fatal("a passive cache miss must not reopen the source")
	}
}

func TestPassiveRangeCachePolicy(t *testing.T) {
	for _, h := range []http.Header{
		{"Cache-Control": {"no-store"}}, {"Cache-Control": {"private"}},
		{"Cache-Control": {"no-cache"}}, {"Cache-Control": {"max-age=0"}},
		{"Set-Cookie": {"example=1"}}, {"Vary": {"*"}},
	} {
		if cacheReadExpiry(h, time.Now().Add(time.Minute)).After(time.Now()) {
			t.Errorf("disallowed response reused: %v", h)
		}
	}
}
