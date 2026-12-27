package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func makeRangeServer(data []byte, onReq func(start, end int64, r *http.Request)) *httptest.Server {
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		m := rangeReqRe.FindStringSubmatch(r.Header.Get("Range"))
		if m == nil {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(data)
			return
		}
		start, _ := strconv.ParseInt(m[1], 10, 64)
		end := int64(len(data)) - 1
		if m[2] != "" {
			end, _ = strconv.ParseInt(m[2], 10, 64)
			if end >= int64(len(data)) {
				end = int64(len(data)) - 1
			}
		}
		if onReq != nil {
			onReq(start, end, r)
		}
		if start >= int64(len(data)) {
			w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", len(data)))
			w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
			return
		}
		w.Header().Set("Content-Type", "video/mp4")
		w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, len(data)))
		w.Header().Set("Content-Length", strconv.FormatInt(end-start+1, 10))
		w.Header().Set("ETag", `"test-etag"`)
		w.WriteHeader(http.StatusPartialContent)
		_, _ = w.Write(data[start : end+1])
	}))
}

func authHeaders(token string, upstream map[string]string) http.Header {
	h := make(http.Header)
	h.Set("X-Sidecar-Token", token)
	if len(upstream) > 0 {
		raw, _ := json.Marshal(upstream)
		h.Set("X-Upstream-Headers", base64.StdEncoding.EncodeToString(raw))
	}
	return h
}

func TestResolutionBudgets(t *testing.T) {
	c := NewOriginalCache(CacheConfig{})
	defer c.Close()
	c.SetMedia("movie", "PLAYING")
	for _, tc := range []struct {
		w, h   int
		name   string
		budget int64
	}{
		{426, 240, "标清", 32}, {854, 480, "标清", 32}, {720, 1280, "720p", 64},
		{1920, 1080, "1080p", 128}, {2560, 1440, "2K", 256}, {2160, 3840, "4K", 512}, {7680, 4320, "8K", 512},
	} {
		c.SetPlaybackInfo(tc.w, tc.h, 120, "movie")
		if c.profile != tc.name || c.maxBytes != tc.budget*mib || c.ahead <= 0 || (c.ahead+int64(c.parallel))*c.blockBytes > c.maxBytes {
			t.Fatalf("%dx%d: unexpected budget: %+v", tc.w, tc.h, c.Stats())
		}
	}
	c.SetMedia("next", "PLAYING")
	if c.SetPlaybackInfo(7680, 4320, 120, "movie") || c.maxBytes != defaultMaxBytes {
		t.Fatal("new session inherited the previous budget")
	}
}

func TestReadAheadUsesNearestBlocksAndReservesDemand(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-r.Context().Done()
	}))
	defer upstream.Close()
	c := NewOriginalCache(CacheConfig{Parallel: 8, Ahead: 64})
	defer c.Close()
	c.mu.Lock()
	defer c.mu.Unlock()
	src := c.sourceLocked(upstream.URL+"/movie.avi", http.Header{}, "a")
	src.maxParallel = 2
	src.total = c.blockBytes * 100
	src.anchor = 10
	c.planLocked(src)
	first, second := c.jobs[src.key+":11"], c.jobs[src.key+":12"]
	if first == nil || second == nil || !first.running || !second.running || c.running != 2 {
		t.Fatal("nearest two unread blocks should start first")
	}
	_, _, _ = c.ensureLocked(src, 40, true)
	c.pumpLocked()
	if first.cancelled || !second.cancelled {
		t.Fatal("urgent read should displace the farthest speculative read at the per-source limit")
	}
}

func TestRangeReadAheadCoalescingAndBounds(t *testing.T) {
	data := make([]byte, 1024*1024)
	for i := range data {
		data[i] = byte((i*31 + 7) % 251)
	}
	var hits atomic.Int32
	upstream := makeRangeServer(data, func(start, end int64, r *http.Request) {
		hits.Add(1)
		time.Sleep(15 * time.Millisecond)
	})
	defer upstream.Close()

	cache := NewOriginalCache(CacheConfig{BlockBytes: 64 * 1024, MaxBytes: 512 * 1024, Parallel: 4, Ahead: 4})
	defer cache.Close()
	cache.SetMedia("m1", "PLAYING")
	token := "secret-123"
	sidecar := httptest.NewServer(newServerHandler(cache, NewSegmentCache(), newStreamClient(), token))
	defer sidecar.Close()

	// Auth check
	unauth, _ := http.Get(sidecar.URL + "/stats")
	if unauth.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got %d", unauth.StatusCode)
	}
	unauth.Body.Close()

	// Concurrent reads across overlapping ranges must coalesce and return exact bytes.
	var wg sync.WaitGroup
	for i := 0; i < 3; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			req, _ := http.NewRequest(http.MethodGet, sidecar.URL+"/proxy/range?url="+upstream.URL+"/v.mp4&scope=s1", nil)
			req.Header = authHeaders(token, nil)
			req.Header.Set("Range", "bytes=0-196607")
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Errorf("request failed: %v", err)
				return
			}
			defer resp.Body.Close()
			if resp.StatusCode != http.StatusPartialContent {
				t.Errorf("expected 206, got %d", resp.StatusCode)
				return
			}
			got, _ := io.ReadAll(resp.Body)
			if !bytes.Equal(got, data[:196608]) {
				t.Errorf("byte mismatch: len=%d", len(got))
			}
		}()
	}
	wg.Wait()

	// Cache hit must serve exact sub-range without hitting upstream again.
	before := hits.Load()
	req, _ := http.NewRequest(http.MethodGet, sidecar.URL+"/proxy/range?url="+upstream.URL+"/v.mp4&scope=s1&seekRead=1", nil)
	req.Header = authHeaders(token, nil)
	req.Header.Set("Range", "bytes=1000-5000")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	sub, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if !bytes.Equal(sub, data[1000:5001]) {
		t.Fatalf("sub-range mismatch")
	}
	if hits.Load() != before {
		t.Fatalf("expected cache hit for sub-range, hits %d -> %d", before, hits.Load())
	}
	stats := cache.Stats()
	if stats["bytes"].(int64) > stats["maxBytes"].(int64) {
		t.Fatalf("cache exceeded maxBytes: %v > %v", stats["bytes"], stats["maxBytes"])
	}
}

func TestDisconnectCancelsUpstreamAndSeekReadProtectsWindow(t *testing.T) {
	data := make([]byte, 2*1024*1024)
	var cancelled atomic.Int32
	started := make(chan struct{}, 1)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case started <- struct{}{}:
		default:
		}
		select {
		case <-r.Context().Done():
			cancelled.Add(1)
		case <-time.After(3 * time.Second):
		}
	}))
	defer upstream.Close()

	cache := NewOriginalCache(CacheConfig{BlockBytes: 64 * 1024, MaxBytes: 512 * 1024, Parallel: 4, Ahead: 2})
	defer cache.Close()
	sidecar := httptest.NewServer(newServerHandler(cache, NewSegmentCache(), newStreamClient(), "tok"))
	defer sidecar.Close()

	ctx, cancel := context.WithCancel(context.Background())
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, sidecar.URL+"/proxy/range?url="+upstream.URL+"/hang.mp4&scope=h", nil)
	req.Header = authHeaders("tok", nil)
	req.Header.Set("Range", "bytes=0-131071")
	go func() {
		resp, err := http.DefaultClient.Do(req)
		if err == nil {
			resp.Body.Close()
		}
	}()
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("upstream never started")
	}
	cancel()
	time.Sleep(150 * time.Millisecond)
	if cancelled.Load() == 0 {
		t.Fatal("expected upstream request to cancel after client disconnect")
	}

	// Verify seekRead=1 on EOF metadata edge does not overwrite playback anchor.
	okUp := makeRangeServer(data, nil)
	defer okUp.Close()
	cache.SetMedia("m2", "PLAYING")
	r1, _ := http.NewRequest(http.MethodGet, sidecar.URL+"/proxy/range?url="+url.QueryEscape(okUp.URL+"/f.mp4")+"&scope=m", nil)
	r1.Header = authHeaders("tok", nil)
	r1.Header.Set("Range", "bytes=524288-589823")
	res1, err := http.DefaultClient.Do(r1)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.ReadAll(res1.Body)
	res1.Body.Close()
	anchorBefore := cache.Stats()["readOffset"].(int64)

	r2, _ := http.NewRequest(http.MethodGet, sidecar.URL+"/proxy/range?url="+url.QueryEscape(okUp.URL+"/f.mp4")+"&scope=m&seekRead=1", nil)
	r2.Header = authHeaders("tok", nil)
	r2.Header.Set("Range", "bytes=0-63")
	res2, err := http.DefaultClient.Do(r2)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.ReadAll(res2.Body)
	res2.Body.Close()
	if got := cache.Stats()["readOffset"].(int64); got != anchorBefore {
		t.Fatalf("seekRead=1 metadata probe moved readOffset from %d to %d", anchorBefore, got)
	}
}

func TestCrossOriginRedirectStripsCredentials(t *testing.T) {
	var seenAuth, seenCookie string
	dest := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenAuth = r.Header.Get("Authorization")
		seenCookie = r.Header.Get("Cookie")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	}))
	defer dest.Close()
	redir := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, dest.URL+"/final", http.StatusFound)
	}))
	defer redir.Close()

	cache := NewOriginalCache(CacheConfig{})
	defer cache.Close()
	sidecar := httptest.NewServer(newServerHandler(cache, NewSegmentCache(), newStreamClient(), "tok"))
	defer sidecar.Close()

	req, _ := http.NewRequest(http.MethodGet, sidecar.URL+"/proxy/stream?url="+url.QueryEscape(redir.URL+"/start"), nil)
	req.Header = authHeaders("tok", map[string]string{"Authorization": "Bearer secret", "Cookie": "sid=abc"})
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if !strings.EqualFold(string(body), "ok") {
		t.Fatalf("unexpected body %q", string(body))
	}
	if seenAuth != "" || seenCookie != "" {
		t.Fatalf("credentials leaked across redirect: auth=%q cookie=%q", seenAuth, seenCookie)
	}
}
