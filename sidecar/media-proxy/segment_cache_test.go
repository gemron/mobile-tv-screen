package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestUncacheableSegmentsDoNotStartSpeculativeDownloads(t *testing.T) {
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "public, max-age=0")
		_, _ = w.Write([]byte("data"))
	}))
	defer origin.Close()
	cache := NewSegmentCache()
	defer cache.Close()
	cache.RegisterPlaylist("#EXTM3U\n#EXTINF:2,\na.ts\n#EXTINF:2,\nb.ts\n#EXT-X-ENDLIST\n", origin.URL+"/index.m3u8", "test", http.Header{})
	r := httptest.NewRequest(http.MethodGet, "/proxy/segment", nil)
	w := httptest.NewRecorder()
	cache.ServeSegment(w, r, origin.URL+"/a.ts", http.Header{}, "test")
	cache.mu.Lock()
	defer cache.mu.Unlock()
	if w.Body.String() != "data" || cache.prefetching != 0 || len(cache.failedUntil) != 0 || len(cache.entries) != 0 {
		t.Fatal("max-age=0 response should be streamed once without prefetching")
	}
}

func TestSegmentCacheCoalescePrefetchAndBounds(t *testing.T) {
	var hits sync.Map
	var maxInFlight, curInFlight atomic.Int32
	payload := bytes.Repeat([]byte{0x47, 0x40, 0x00, 0x10}, 2048) // 8192 bytes
	gate := make(chan struct{})

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c := curInFlight.Add(1)
		for {
			prev := maxInFlight.Load()
			if c <= prev || maxInFlight.CompareAndSwap(prev, c) {
				break
			}
		}
		defer curInFlight.Add(-1)

		val, _ := hits.LoadOrStore(r.URL.Path, new(atomic.Int32))
		n := val.(*atomic.Int32).Add(1)

		switch r.URL.Path {
		case "/s0.ts":
			if n == 1 {
				<-gate
			}
		case "/s1.ts", "/s2.ts", "/s3.ts", "/s4.ts":
			time.Sleep(40 * time.Millisecond)
		case "/private.ts":
			w.Header().Set("Cache-Control", "no-store")
		case "/fake200.ts":
			w.Header().Set("Content-Type", "text/html")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("<html>error page</html>"))
			return
		case "/flaky.ts":
			if n == 1 {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
		}
		w.Header().Set("Content-Type", "video/mp2t")
		w.Header().Set("Content-Length", strconv.Itoa(len(payload)))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(payload)
	}))
	defer upstream.Close()

	orig := NewOriginalCache(CacheConfig{})
	defer orig.Close()
	seg := NewSegmentCache()
	defer seg.Close()
	seg.Configure(128*1024, 32*1024, 60000, 12, 4, 4)

	handler := newServerHandler(orig, seg, newStreamClient(), "tok")
	srv := httptest.NewServer(handler)
	defer srv.Close()

	// Register VOD playlist
	playlist := "#EXTM3U\n#EXT-X-TARGETDURATION:6\n" +
		"#EXTINF:6,\ns0.ts\n#EXTINF:6,\ns1.ts\n#EXTINF:6,\ns2.ts\n#EXTINF:6,\ns3.ts\n#EXTINF:6,\ns4.ts\n" +
		"#EXTINF:6,\nprivate.ts\n#EXTINF:6,\nfake200.ts\n#EXTINF:6,\nflaky.ts\n#EXT-X-ENDLIST\n"
	regBody, _ := json.Marshal(map[string]any{
		"content": playlist,
		"baseUrl": upstream.URL + "/index.m3u8",
		"scope":   "test",
		"headers": map[string]string{"User-Agent": "MobileTV-Test"},
	})
	req, _ := http.NewRequest(http.MethodPost, srv.URL+"/segments/register", bytes.NewReader(regBody))
	req.Header.Set("X-Sidecar-Token", "tok")
	resp, err := http.DefaultClient.Do(req)
	if err != nil || resp.StatusCode != 200 {
		t.Fatalf("register failed: %v %v", err, resp)
	}
	resp.Body.Close()

	getSeg := func(name string) (int, string, []byte) {
		u := srv.URL + "/proxy/segment?url=" + url.QueryEscape(upstream.URL+"/"+name) + "&scope=test"
		r, _ := http.NewRequest(http.MethodGet, u, nil)
		r.Header.Set("X-Sidecar-Token", "tok")
		r.Header.Set("X-Upstream-Headers", base64.StdEncoding.EncodeToString([]byte(`{}`)))
		res, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatalf("get %s: %v", name, err)
		}
		defer res.Body.Close()
		b, _ := io.ReadAll(res.Body)
		return res.StatusCode, res.Header.Get("X-Media-Cache"), b
	}

	// 1. Concurrent coalescing on s0.ts (5 callers -> 1 upstream request)
	var wg sync.WaitGroup
	var coalescedCount atomic.Int32
	for i := 0; i < 5; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			st, cacheHdr, body := getSeg("s0.ts")
			if st != 200 || !bytes.Equal(body, payload) {
				t.Errorf("bad s0.ts resp: %d len=%d", st, len(body))
			}
			if cacheHdr == "COALESCED" {
				coalescedCount.Add(1)
			}
		}()
	}
	time.Sleep(60 * time.Millisecond)
	close(gate)
	wg.Wait()

	if coalescedCount.Load() != 4 {
		t.Fatalf("expected 4 coalesced, got %d", coalescedCount.Load())
	}
	v0, _ := hits.Load("/s0.ts")
	if v0.(*atomic.Int32).Load() != 1 {
		t.Fatalf("expected 1 upstream hit for s0.ts, got %d", v0.(*atomic.Int32).Load())
	}

	// 2. Wait briefly for concurrent Go prefetch of s1..s4!
	time.Sleep(250 * time.Millisecond)
	if maxInFlight.Load() < 2 {
		t.Fatalf("expected concurrent prefetch (>=2 in flight), got maxInFlight=%d", maxInFlight.Load())
	}
	for _, name := range []string{"s1.ts", "s2.ts", "s3.ts", "s4.ts"} {
		st, cacheHdr, body := getSeg(name)
		if st != 200 || cacheHdr != "HIT" || !bytes.Equal(body, payload) {
			t.Fatalf("expected prefetched HIT for %s, got status=%d cache=%q", name, st, cacheHdr)
		}
	}

	// 3. no-store must not be cached
	getSeg("private.ts")
	_, cacheHdr, _ := getSeg("private.ts")
	if cacheHdr == "HIT" {
		t.Fatalf("private.ts must not be cached")
	}

	// 4. fake 200 HTML rejected with 502
	st, _, _ := getSeg("fake200.ts")
	if st != http.StatusBadGateway {
		t.Fatalf("expected 502 for fake200.ts, got %d", st)
	}

	// 5. flaky 503 retried once and succeeds
	st, _, body := getSeg("flaky.ts")
	if st != 200 || !bytes.Equal(body, payload) {
		t.Fatalf("expected flaky.ts retry success, got %d", st)
	}
}
