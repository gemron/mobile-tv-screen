package main

import (
	"bufio"
	"context"
	"crypto/subtle"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"
)

func decodeHeaders(encoded string) http.Header {
	hdr := make(http.Header)
	if encoded == "" {
		return hdr
	}
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		raw, err = base64.RawURLEncoding.DecodeString(encoded)
		if err != nil {
			return hdr
		}
	}
	var m map[string]string
	if err := json.Unmarshal(raw, &m); err != nil {
		return hdr
	}
	for k, v := range m {
		if k != "" && !strings.EqualFold(k, "host") {
			hdr.Set(k, v)
		}
	}
	return hdr
}

func newStreamClient() *http.Client {
	tr := &http.Transport{
		ForceAttemptHTTP2:   true,
		MaxIdleConns:        128,
		MaxIdleConnsPerHost: 64,
		IdleConnTimeout:     45 * time.Second,
		TLSHandshakeTimeout: 10 * time.Second,
		DisableCompression:  true,
		TLSClientConfig:     &tls.Config{InsecureSkipVerify: true},
	}
	return &http.Client{
		Transport: tr,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return errors.New("stopped after 5 redirects")
			}
			prev := via[len(via)-1].URL
			if !strings.EqualFold(prev.Scheme, req.URL.Scheme) || !strings.EqualFold(prev.Host, req.URL.Host) {
				req.Header.Del("Authorization")
				req.Header.Del("Cookie")
			}
			return nil
		},
	}
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func newServerHandler(cache *OriginalCache, segCache *SegmentCache, streamClient *http.Client, token string) http.Handler {
	auth := func(next http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if token != "" {
				got := r.Header.Get("X-Sidecar-Token")
				if subtle.ConstantTimeCompare([]byte(got), []byte(token)) != 1 {
					writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
					return
				}
			}
			next(w, r)
		}
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", auth(func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "engine": "go-sidecar"})
	}))
	mux.HandleFunc("GET /stats", auth(func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, cache.Stats())
	}))
	mux.HandleFunc("GET /stats/all", auth(func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"originalCache": cache.Stats(),
			"mediaCache":    segCache.Stats(),
		})
	}))
	mux.HandleFunc("GET /segments/stats", auth(func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, segCache.Stats())
	}))
	mux.HandleFunc("POST /segments/config", auth(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			MaxBytes        int64 `json:"maxBytes"`
			MaxEntryBytes   int64 `json:"maxEntryBytes"`
			TTLMs           int64 `json:"ttlMs"`
			MaxFills        int   `json:"maxFills"`
			PrefetchAhead   *int  `json:"prefetchAhead"`
			PrefetchWorkers int   `json:"prefetchWorkers"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 8*1024)).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid body"})
			return
		}
		ahead := -1
		if body.PrefetchAhead != nil {
			ahead = *body.PrefetchAhead
		}
		segCache.Configure(body.MaxBytes, body.MaxEntryBytes, body.TTLMs, body.MaxFills, ahead, body.PrefetchWorkers)
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	}))
	mux.HandleFunc("POST /segments/register", auth(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Content string            `json:"content"`
			BaseURL string            `json:"baseUrl"`
			Scope   string            `json:"scope"`
			Headers map[string]string `json:"headers"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4*1024*1024)).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid body"})
			return
		}
		hdrs := make(http.Header)
		for k, v := range body.Headers {
			if k != "" && !strings.EqualFold(k, "host") {
				hdrs.Set(k, v)
			}
		}
		segCache.RegisterPlaylist(body.Content, body.BaseURL, body.Scope, hdrs)
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	}))
	mux.HandleFunc("POST /segments/clear", auth(func(w http.ResponseWriter, _ *http.Request) {
		segCache.Clear()
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	}))
	mux.HandleFunc("GET /cache/range", auth(cache.serveCachedRange))
	mux.HandleFunc("GET /proxy/segment", auth(func(w http.ResponseWriter, r *http.Request) {
		rawURL := strings.TrimSpace(r.URL.Query().Get("url"))
		parsed, err := url.Parse(rawURL)
		if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid url"})
			return
		}
		scope := r.URL.Query().Get("scope")
		headers := decodeHeaders(r.Header.Get("X-Upstream-Headers"))
		segCache.ServeSegment(w, r, rawURL, headers, scope)
	}))
	mux.HandleFunc("POST /media", auth(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			URL    string `json:"url"`
			Status string `json:"status"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 16*1024)).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid body"})
			return
		}
		cache.SetMedia(body.URL, body.Status)
		if body.Status == "IDLE" || body.Status == "STOPPED" {
			segCache.Clear()
		}
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	}))
	mux.HandleFunc("POST /playback-info", auth(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Width    int     `json:"width"`
			Height   int     `json:"height"`
			Duration float64 `json:"duration"`
			Media    string  `json:"media"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 16*1024)).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid body"})
			return
		}
		updated := cache.SetPlaybackInfo(body.Width, body.Height, body.Duration, body.Media)
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true, "updated": updated})
	}))
	mux.HandleFunc("POST /clear", auth(func(w http.ResponseWriter, _ *http.Request) {
		cache.Clear()
		segCache.Clear()
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	}))
	mux.HandleFunc("GET /window/colors", auth(func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, displayColors())
	}))
	mux.HandleFunc("POST /window/sync", auth(func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			OwnerHWND uint64 `json:"ownerHwnd"`
			ChildPID  uint32 `json:"childPid"`
			ChildHWND uint64 `json:"childHwnd"`
			X         int32  `json:"x"`
			Y         int32  `json:"y"`
			Width     int32  `json:"width"`
			Height    int32  `json:"height"`
			Visible   bool   `json:"visible"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 4*1024)).Decode(&body); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid body"})
			return
		}
		hwnd, ok := syncOverlayWindow(uintptr(body.OwnerHWND), body.ChildPID, uintptr(body.ChildHWND), body.X, body.Y, body.Width, body.Height, body.Visible)
		writeJSON(w, http.StatusOK, map[string]any{"ok": ok, "childHwnd": uint64(hwnd)})
	}))
	mux.HandleFunc("GET /proxy/range", auth(func(w http.ResponseWriter, r *http.Request) {
		rawURL := strings.TrimSpace(r.URL.Query().Get("url"))
		parsed, err := url.Parse(rawURL)
		if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid url"})
			return
		}
		scope := r.URL.Query().Get("scope")
		seekRead := r.URL.Query().Get("seekRead") == "1"
		headers := decodeHeaders(r.Header.Get("X-Upstream-Headers"))
		if !cache.ServeRange(w, r, rawURL, headers, scope, seekRead) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "range not eligible"})
		}
	}))
	mux.HandleFunc("GET /proxy/stream", auth(func(w http.ResponseWriter, r *http.Request) {
		rawURL := strings.TrimSpace(r.URL.Query().Get("url"))
		parsed, err := url.Parse(rawURL)
		if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid url"})
			return
		}
		headers := decodeHeaders(r.Header.Get("X-Upstream-Headers"))
		if rng := r.Header.Get("Range"); rng != "" {
			headers.Set("Range", rng)
		}
		if ifRng := r.Header.Get("If-Range"); ifRng != "" {
			headers.Set("If-Range", ifRng)
		}
		req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, rawURL, nil)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		req.Header = headers
		resp, err := streamClient.Do(req)
		if err != nil {
			if r.Context().Err() == nil {
				writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
			}
			return
		}
		defer resp.Body.Close()
		for _, k := range []string{"Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "Cache-Control", "ETag", "Last-Modified"} {
			if v := resp.Header.Get(k); v != "" {
				w.Header().Set(k, v)
			}
		}
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges")
		w.Header().Set("X-Media-Proxy", "go-sidecar")
		w.WriteHeader(resp.StatusCode)
		buf := make([]byte, 64*1024)
		_, _ = io.CopyBuffer(w, resp.Body, buf)
	}))
	return mux
}

func main() {
	token := os.Getenv("MOBILETV_PROXY_TOKEN")
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		os.Exit(1)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	cache := NewOriginalCache(CacheConfig{})
	segCache := NewSegmentCache()
	streamClient := newStreamClient()
	srv := &http.Server{
		Handler:           newServerHandler(cache, segCache, streamClient, token),
		ReadHeaderTimeout: 10 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	// Exit cleanly when parent Node process closes stdin (no orphaned sidecar).
	go func() {
		r := bufio.NewReader(os.Stdin)
		for {
			_, err := r.ReadByte()
			if err != nil {
				stop()
				return
			}
		}
	}()

	go func() {
		<-ctx.Done()
		cache.Close()
		segCache.Close()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(shutdownCtx)
	}()

	ready, _ := json.Marshal(map[string]any{"port": port, "pid": os.Getpid(), "version": "1.0.0", "passiveReads": true})
	_, _ = os.Stdout.Write(append(ready, '\n'))
	_ = srv.Serve(ln)
}
