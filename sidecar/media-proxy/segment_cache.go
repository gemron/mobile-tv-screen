package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	defaultSegMaxBytes      = 128 * mib
	defaultSegMaxEntryBytes = 24 * mib
	defaultSegTTL           = 180 * time.Second
	defaultSegMaxFills      = 12
	defaultSegPrefetchAhead = 6
	defaultSegPrefetchWork  = 6
)

var (
	reEndlist       = regexp.MustCompile(`(?m)^#EXT-X-ENDLIST\s*$`)
	reNonFiniteTag  = regexp.MustCompile(`\bBYTERANGE[=:]|#EXT-X-(?:PART|PRELOAD-HINT)[:\s]`)
	reMapURI        = regexp.MustCompile(`URI="([^"]+)"`)
	reMaxAge        = regexp.MustCompile(`(?i)(?:^|,)\s*(?:s-maxage|max-age)\s*=\s*"?(\d+)`)
	reNoCache       = regexp.MustCompile(`(?i)(?:^|,)\s*(?:no-store|private|no-cache)\b`)
	reVaryStar      = regexp.MustCompile(`(?:^|,)\s*\*\s*(?:,|$)`)
	reBadSegCType   = regexp.MustCompile(`(?i)^(?:application/(?:json|problem\+json|xhtml\+xml)|text/html)\b`)
	reTextPlain     = regexp.MustCompile(`(?i)^text/plain\b`)
	reFake200Prefix = regexp.MustCompile(`(?i)^\s*(?:<!doctype\b|<html\b|<pre\b|\{\s*"(?:code|err|error|msg|message|status)")`)
	reSegExt        = regexp.MustCompile(`(?i)/ts/|\.(?:ts|m4s|m2ts)(?:[?#]|$)`)
)

type segEntry struct {
	key     string
	body    []byte
	headers http.Header
	expires time.Time
	seq     uint64
}

type segPlaylist struct {
	id      uint64
	base    *url.URL
	scope   string
	urls    []string
	keys    []string
	headers http.Header
}

type segLoc struct {
	playlist *segPlaylist
	index    int
}

type segFill struct {
	key      string
	prefetch bool
	doneCh   chan struct{}
	cancel   context.CancelFunc

	mu    sync.Mutex
	done  bool
	entry *segEntry
	err   error
}

func (f *segFill) finish(entry *segEntry, err error) {
	f.mu.Lock()
	if !f.done {
		f.done = true
		f.entry = entry
		f.err = err
		close(f.doneCh)
	}
	f.mu.Unlock()
}

type redirectHop struct {
	From   string `json:"from"`
	To     string `json:"to"`
	Status int    `json:"status"`
}

type SegmentCache struct {
	client *http.Client

	mu              sync.Mutex
	closed          bool
	maxBytes        int64
	maxEntryBytes   int64
	ttl             time.Duration
	maxFills        int
	prefetchAhead   int
	prefetchWorkers int

	entries       map[string]*segEntry
	allowed       map[string]time.Time
	allowedOrder  []string
	fills         map[string]*segFill
	locations     map[string]segLoc
	activeList    *segPlaylist
	prefetching   int
	prefetchQueue map[string]struct{}
	failedUntil   map[string]time.Time
	bytes         int64
	seq           uint64
	listSeq       uint64

	hits       int64
	misses     int64
	coalesced  int64
	prefetched int64
	evictions  int64
	h2Reqs     atomic.Int64
	h1Reqs     atomic.Int64
}

func newSegmentHTTPClient() *http.Client {
	tr := &http.Transport{
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          128,
		MaxIdleConnsPerHost:   64,
		IdleConnTimeout:       45 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: 15 * time.Second,
		DisableCompression:    true,
		TLSClientConfig:       &tls.Config{InsecureSkipVerify: true},
	}
	return &http.Client{
		Transport: tr,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func NewSegmentCache() *SegmentCache {
	return &SegmentCache{
		client:          newSegmentHTTPClient(),
		maxBytes:        defaultSegMaxBytes,
		maxEntryBytes:   defaultSegMaxEntryBytes,
		ttl:             defaultSegTTL,
		maxFills:        defaultSegMaxFills,
		prefetchAhead:   defaultSegPrefetchAhead,
		prefetchWorkers: defaultSegPrefetchWork,
		entries:         make(map[string]*segEntry),
		allowed:         make(map[string]time.Time),
		fills:           make(map[string]*segFill),
		locations:       make(map[string]segLoc),
		prefetchQueue:   make(map[string]struct{}),
		failedUntil:     make(map[string]time.Time),
	}
}

func segKey(rawURL, scope string) string {
	payload, _ := json.Marshal([]string{rawURL, scope})
	sum := sha256.Sum256(payload)
	return hex.EncodeToString(sum[:])
}

func (s *SegmentCache) Configure(maxBytes, maxEntryBytes int64, ttlMs int64, maxFills, prefetchAhead, prefetchWorkers int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if maxBytes > 0 {
		s.maxBytes = maxBytes
	}
	if maxEntryBytes > 0 {
		s.maxEntryBytes = min(maxEntryBytes, s.maxBytes)
	} else if s.maxEntryBytes > s.maxBytes {
		s.maxEntryBytes = s.maxBytes
	}
	if ttlMs > 0 {
		s.ttl = time.Duration(ttlMs) * time.Millisecond
	}
	if maxFills > 0 {
		s.maxFills = maxFills
	}
	if prefetchAhead >= 0 {
		s.prefetchAhead = prefetchAhead
	}
	if prefetchWorkers > 0 {
		s.prefetchWorkers = prefetchWorkers
	}
	s.trimLocked(s.maxBytes)
}

func (s *SegmentCache) RegisterPlaylist(content, baseURL, scope string, headers http.Header) {
	base, err := url.Parse(baseURL)
	if err != nil {
		return
	}
	finite := reEndlist.MatchString(content) && !reNonFiniteTag.MatchString(content)
	var urls []string
	segment := false
	addURI := func(raw string) {
		rel, err := url.Parse(strings.TrimSpace(raw))
		if err != nil {
			return
		}
		resolved := base.ResolveReference(rel)
		if resolved.Scheme != "http" && resolved.Scheme != "https" {
			return
		}
		urls = append(urls, resolved.String())
	}
	for _, line := range strings.Split(content, "\n") {
		val := strings.TrimSpace(strings.TrimRight(line, "\r"))
		if strings.HasPrefix(val, "#EXTINF:") {
			segment = true
		} else if strings.HasPrefix(val, "#EXT-X-MAP:") {
			if m := reMapURI.FindStringSubmatch(val); m != nil {
				addURI(m[1])
			}
		} else if val != "" && !strings.HasPrefix(val, "#") {
			if segment {
				addURI(val)
			}
			segment = false
		}
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	if !finite {
		for _, u := range urls {
			k := segKey(u, scope)
			delete(s.allowed, k)
			delete(s.locations, k)
			s.removeLocked(k)
			if f, ok := s.fills[k]; ok {
				f.cancel()
				f.finish(nil, errAborted)
				delete(s.fills, k)
			}
		}
		return
	}

	s.listSeq++
	cloned := make(http.Header, len(headers))
	for k, vs := range headers {
		if strings.EqualFold(k, "Range") || strings.EqualFold(k, "If-Range") || strings.EqualFold(k, "Host") {
			continue
		}
		cp := make([]string, len(vs))
		copy(cp, vs)
		cloned[k] = cp
	}
	pl := &segPlaylist{
		id:      s.listSeq,
		base:    base,
		scope:   scope,
		urls:    urls,
		keys:    make([]string, len(urls)),
		headers: cloned,
	}
	expires := now.Add(4 * time.Hour)
	for i, u := range urls {
		k := segKey(u, scope)
		pl.keys[i] = k
		if _, exists := s.allowed[k]; !exists {
			s.allowedOrder = append(s.allowedOrder, k)
		}
		s.allowed[k] = expires
		s.locations[k] = segLoc{playlist: pl, index: i}
	}
	for len(s.allowed) > 4096 && len(s.allowedOrder) > 0 {
		old := s.allowedOrder[0]
		s.allowedOrder = s.allowedOrder[1:]
		delete(s.allowed, old)
		delete(s.locations, old)
	}
	if s.activeList != nil && s.activeList.id != pl.id {
		s.cancelPrefetchesOutsideLocked(pl, -1)
	}
	s.activeList = pl
}

func (s *SegmentCache) eligibleLocked(key string) bool {
	exp, ok := s.allowed[key]
	if !ok || !exp.After(time.Now()) {
		delete(s.allowed, key)
		return false
	}
	return true
}

func (s *SegmentCache) pruneLocked() {
	now := time.Now()
	for k, e := range s.entries {
		if !e.expires.After(now) {
			s.removeLocked(k)
		}
	}
}

func (s *SegmentCache) removeLocked(key string) {
	if e, ok := s.entries[key]; ok {
		s.bytes -= int64(len(e.body))
		delete(s.entries, key)
	}
}

func (s *SegmentCache) trimLocked(limit int64) {
	for s.bytes > limit && len(s.entries) > 0 {
		var victim *segEntry
		for _, e := range s.entries {
			if victim == nil || e.seq < victim.seq {
				victim = e
			}
		}
		if victim == nil {
			break
		}
		s.removeLocked(victim.key)
		s.evictions++
	}
}

func (s *SegmentCache) cancelPrefetchesOutsideLocked(pl *segPlaylist, anchor int) {
	keep := make(map[string]struct{})
	if pl != nil && anchor >= 0 && s.prefetchAhead > 0 {
		end := min(len(pl.keys)-1, anchor+s.prefetchAhead)
		for i := anchor + 1; i <= end; i++ {
			keep[pl.keys[i]] = struct{}{}
		}
	}
	for k, f := range s.fills {
		if !f.prefetch {
			continue
		}
		if _, ok := keep[k]; !ok {
			f.cancel()
		}
	}
}

func (s *SegmentCache) triggerPrefetch(key string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.prefetchAhead <= 0 {
		return
	}
	loc, ok := s.locations[key]
	if !ok || loc.playlist == nil {
		return
	}
	pl := loc.playlist
	s.activeList = pl
	s.cancelPrefetchesOutsideLocked(pl, loc.index)
	now := time.Now()
	end := min(len(pl.urls)-1, loc.index+s.prefetchAhead)
	for i := loc.index + 1; i <= end; i++ {
		if s.prefetching >= s.prefetchWorkers || len(s.fills) >= s.maxFills {
			break
		}
		targetKey := pl.keys[i]
		if _, cached := s.entries[targetKey]; cached {
			continue
		}
		if _, inflight := s.fills[targetKey]; inflight {
			continue
		}
		if until, failed := s.failedUntil[targetKey]; failed && until.After(now) {
			continue
		}
		// Do not let a stalled response body pin a speculative slot forever.
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		fill := &segFill{
			key:      targetKey,
			prefetch: true,
			doneCh:   make(chan struct{}),
			cancel:   cancel,
		}
		s.fills[targetKey] = fill
		s.prefetching++
		targetURL := pl.urls[i]
		hdrs := pl.headers.Clone()
		if target, err := url.Parse(targetURL); err != nil || !strings.EqualFold(pl.base.Scheme, target.Scheme) || !strings.EqualFold(pl.base.Host, target.Host) {
			hdrs.Del("Authorization")
			hdrs.Del("Cookie")
		}
		go s.runPrefetch(ctx, fill, targetURL, hdrs)
	}
}

func (s *SegmentCache) openUpstream(ctx context.Context, rawURL string, reqHeaders http.Header) (*http.Response, string, []redirectHop, error) {
	currentURL := rawURL
	hdrs := reqHeaders.Clone()
	var redirects []redirectHop

	for attempt := 0; attempt < 2; attempt++ {
		cur := currentURL
		h := hdrs.Clone()
		redirects = redirects[:0]
		var lastErr error
		var retryable bool

		for hop := 0; hop <= 5; hop++ {
			req, err := http.NewRequestWithContext(ctx, http.MethodGet, cur, nil)
			if err != nil {
				return nil, cur, redirects, err
			}
			for k, vs := range h {
				for _, v := range vs {
					req.Header.Add(k, v)
				}
			}
			resp, err := s.client.Do(req)
			if err != nil {
				lastErr = err
				if ctx.Err() == nil && attempt == 0 {
					retryable = true
				}
				break
			}
			if resp.ProtoMajor == 2 {
				s.h2Reqs.Add(1)
			} else {
				s.h1Reqs.Add(1)
			}
			if (resp.StatusCode == 301 || resp.StatusCode == 302 || resp.StatusCode == 303 || resp.StatusCode == 307 || resp.StatusCode == 308) && resp.Header.Get("Location") != "" && hop < 5 {
				loc := resp.Header.Get("Location")
				resp.Body.Close()
				prevURL, _ := url.Parse(cur)
				nextURL, perr := prevURL.Parse(loc)
				if perr != nil {
					return nil, cur, redirects, perr
				}
				redirects = append(redirects, redirectHop{From: cur, To: nextURL.String(), Status: resp.StatusCode})
				if !strings.EqualFold(prevURL.Scheme, nextURL.Scheme) || !strings.EqualFold(prevURL.Host, nextURL.Host) {
					h.Del("Authorization")
					h.Del("Cookie")
				}
				cur = nextURL.String()
				continue
			}
			if attempt == 0 && ctx.Err() == nil && (resp.StatusCode == 408 || resp.StatusCode == 429 ||
				resp.StatusCode == 500 || resp.StatusCode == 502 || resp.StatusCode == 503 || resp.StatusCode == 504) {
				resp.Body.Close()
				retryable = true
				break
			}
			return resp, cur, redirects, nil
		}

		if retryable {
			select {
			case <-time.After(250 * time.Millisecond):
				continue
			case <-ctx.Done():
				return nil, cur, redirects, ctx.Err()
			}
		}
		if lastErr != nil {
			return nil, cur, redirects, lastErr
		}
	}
	return nil, currentURL, redirects, errors.New("upstream request failed")
}

func (s *SegmentCache) shouldStore(resp *http.Response, size int64) (bool, time.Duration) {
	if resp.StatusCode != http.StatusOK || size <= 0 {
		return false, 0
	}
	if ce := strings.TrimSpace(resp.Header.Get("Content-Encoding")); ce != "" && !strings.EqualFold(ce, "identity") {
		return false, 0
	}
	if cl := resp.Header.Get("Content-Length"); cl != "" {
		if want, err := strconv.ParseInt(cl, 10, 64); err == nil && want != size {
			return false, 0
		}
	}
	cc := resp.Header.Get("Cache-Control")
	if reNoCache.MatchString(cc) || resp.Header.Get("Set-Cookie") != "" || reVaryStar.MatchString(resp.Header.Get("Vary")) {
		return false, 0
	}
	lifetime := s.ttl
	if m := reMaxAge.FindStringSubmatch(cc); m != nil {
		secs, _ := strconv.ParseInt(m[1], 10, 64)
		if secs == 0 {
			return false, 0
		}
		if d := time.Duration(secs) * time.Second; d < lifetime {
			lifetime = d
		}
	}
	return true, lifetime
}

func buildSegmentHeaders(resp *http.Response, length int64) http.Header {
	out := make(http.Header)
	ct := resp.Header.Get("Content-Type")
	if ct == "" {
		ct = "application/octet-stream"
	}
	out.Set("Content-Type", ct)
	out.Set("Access-Control-Allow-Origin", "*")
	out.Set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges")
	ar := resp.Header.Get("Accept-Ranges")
	if ar == "" {
		ar = "bytes"
	}
	out.Set("Accept-Ranges", ar)
	if length >= 0 {
		out.Set("Content-Length", strconv.FormatInt(length, 10))
	} else if cl := resp.Header.Get("Content-Length"); cl != "" {
		out.Set("Content-Length", cl)
	}
	for _, k := range []string{"Content-Range", "Cache-Control", "ETag", "Last-Modified"} {
		if v := resp.Header.Get(k); v != "" {
			out.Set(k, v)
		}
	}
	return out
}

func (s *SegmentCache) storeEntryLocked(key string, body []byte, hdrs http.Header, lifetime time.Duration) *segEntry {
	size := int64(len(body))
	if size <= 0 || size > s.maxEntryBytes || size > s.maxBytes {
		return nil
	}
	s.pruneLocked()
	s.removeLocked(key)
	s.trimLocked(s.maxBytes - size)
	s.seq++
	entry := &segEntry{
		key:     key,
		body:    body,
		headers: hdrs.Clone(),
		expires: time.Now().Add(lifetime),
		seq:     s.seq,
	}
	s.entries[key] = entry
	s.bytes += size
	return entry
}

func (s *SegmentCache) runPrefetch(ctx context.Context, fill *segFill, rawURL string, hdrs http.Header) {
	defer fill.cancel()
	var stored *segEntry
	var finalErr error
	defer func() {
		fill.finish(stored, finalErr)
		s.mu.Lock()
		s.prefetching--
		if s.fills[fill.key] == fill {
			delete(s.fills, fill.key)
		}
		if stored != nil {
			s.prefetched++
			delete(s.failedUntil, fill.key)
		} else if ctx.Err() == nil {
			s.failedUntil[fill.key] = time.Now().Add(15 * time.Second)
		}
		s.mu.Unlock()
	}()

	resp, finalURL, _, err := s.openUpstream(ctx, rawURL, hdrs)
	if err != nil {
		finalErr = err
		return
	}
	defer resp.Body.Close()

	s.mu.Lock()
	maxEntry := s.maxEntryBytes
	s.mu.Unlock()
	if resp.StatusCode != http.StatusOK || (resp.ContentLength > 0 && resp.ContentLength > maxEntry) {
		return
	}
	ct := resp.Header.Get("Content-Type")
	if reBadSegCType.MatchString(ct) {
		return
	}
	limited := io.LimitReader(resp.Body, maxEntry+1)
	data, err := io.ReadAll(limited)
	if err != nil || int64(len(data)) > maxEntry {
		finalErr = err
		return
	}
	if reTextPlain.MatchString(ct) || reSegExt.MatchString(finalURL) {
		preview := data
		if len(preview) > 16384 {
			preview = preview[:16384]
		}
		if reFake200Prefix.Match(preview) {
			return
		}
	}
	ok, lifetime := s.shouldStore(resp, int64(len(data)))
	if !ok {
		return
	}
	outHdrs := buildSegmentHeaders(resp, int64(len(data)))
	s.mu.Lock()
	if !s.closed && s.fills[fill.key] == fill && s.eligibleLocked(fill.key) {
		stored = s.storeEntryLocked(fill.key, data, outHdrs, lifetime)
	}
	s.mu.Unlock()
}

func (s *SegmentCache) ServeSegment(w http.ResponseWriter, r *http.Request, rawURL string, reqHeaders http.Header, scope string) {
	key := segKey(rawURL, scope)
	// Browser lookahead can populate the shared cache, but only native
	// playback advances the server's prefetch window. Probes only observe.
	mode := r.URL.Query().Get("passive")
	readOnly := mode == "only"
	advance := func() {
		if mode == "" {
			s.triggerPrefetch(key)
		}
	}
	hasRange := r.Header.Get("Range") != "" || r.Header.Get("If-Range") != ""

	s.mu.Lock()
	s.pruneLocked()
	eligible := r.Method == http.MethodGet && !hasRange && s.eligibleLocked(key)
	var cached *segEntry
	var waitFill *segFill
	var ownFill *segFill
	if eligible {
		if e, ok := s.entries[key]; ok {
			if !readOnly {
				s.seq++
				e.seq = s.seq
				s.hits++
			}
			cached = e
		} else if existing, ok := s.fills[key]; ok {
			s.coalesced++
			waitFill = existing
		} else if !readOnly {
			s.misses++
			if len(s.fills) < s.maxFills && s.maxEntryBytes > 0 {
				_, cancel := context.WithCancel(context.Background())
				ownFill = &segFill{
					key:    key,
					doneCh: make(chan struct{}),
					cancel: cancel,
				}
				s.fills[key] = ownFill
			}
		}
	}
	maxEntry := s.maxEntryBytes
	s.mu.Unlock()

	if cached != nil {
		for k, vs := range cached.headers {
			for _, v := range vs {
				w.Header().Add(k, v)
			}
		}
		w.Header().Set("X-Media-Cache", "HIT")
		w.Header().Set("X-Media-Proxy", "go-sidecar")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(cached.body)
		advance()
		return
	}

	if waitFill != nil {
		select {
		case <-waitFill.doneCh:
			waitFill.mu.Lock()
			entry := waitFill.entry
			waitFill.mu.Unlock()
			if entry != nil {
				for k, vs := range entry.headers {
					for _, v := range vs {
						w.Header().Add(k, v)
					}
				}
				w.Header().Set("X-Media-Cache", "COALESCED")
				w.Header().Set("X-Media-Proxy", "go-sidecar")
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write(entry.body)
				advance()
				return
			}
			// Fill did not produce a cacheable entry (e.g. private, too large, or failed); fall through to direct fetch.
		case <-r.Context().Done():
			return
		}
	}

	if readOnly {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	var storedEntry *segEntry
	var fillErr error
	defer func() {
		if ownFill != nil {
			ownFill.finish(storedEntry, fillErr)
			s.mu.Lock()
			if s.fills[key] == ownFill {
				delete(s.fills, key)
			}
			s.mu.Unlock()
		}
	}()

	hdrs := reqHeaders.Clone()
	if rng := r.Header.Get("Range"); rng != "" {
		hdrs.Set("Range", rng)
	}
	if ifRng := r.Header.Get("If-Range"); ifRng != "" {
		hdrs.Set("If-Range", ifRng)
	}

	resp, finalURL, redirects, err := s.openUpstream(r.Context(), rawURL, hdrs)
	if err != nil {
		fillErr = err
		if r.Context().Err() == nil {
			writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
		}
		return
	}
	defer resp.Body.Close()

	if len(redirects) > 0 {
		if b, err := json.Marshal(redirects); err == nil {
			w.Header().Set("X-Media-Redirects", string(b))
		}
	}

	ct := resp.Header.Get("Content-Type")
	isHlsSeg := eligible || reSegExt.MatchString(finalURL)
	badCType := isHlsSeg && reBadSegCType.MatchString(ct)
	checkFirst := resp.StatusCode >= 400 || badCType || (isHlsSeg && reTextPlain.MatchString(ct))

	var firstChunk []byte
	if checkFirst {
		tmp := make([]byte, 16384)
		n, rerr := resp.Body.Read(tmp)
		if n > 0 {
			firstChunk = tmp[:n]
		}
		if rerr != nil && rerr != io.EOF {
			fillErr = rerr
			if r.Context().Err() == nil {
				writeJSON(w, http.StatusBadGateway, map[string]string{"error": rerr.Error()})
			}
			return
		}
		if resp.StatusCode < 400 && (badCType || reFake200Prefix.Match(firstChunk)) {
			w.Header().Set("Access-Control-Allow-Origin", "*")
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("X-Media-Segment-Error", "invalid-segment")
			writeJSON(w, http.StatusBadGateway, map[string]string{"error": "源站切片返回异常数据（可能残缺或已过期），建议切换其他线路"})
			return
		}
	}

	canCache := ownFill != nil && resp.StatusCode == http.StatusOK
	if ce := strings.TrimSpace(resp.Header.Get("Content-Encoding")); ce != "" && !strings.EqualFold(ce, "identity") {
		canCache = false
	}

	outHdrs := buildSegmentHeaders(resp, -1)
	for k, vs := range outHdrs {
		for _, v := range vs {
			w.Header().Add(k, v)
		}
	}
	if canCache {
		w.Header().Set("X-Media-Cache", "MISS")
	} else {
		w.Header().Set("X-Media-Cache", "BYPASS")
	}
	w.Header().Set("X-Media-Proxy", "go-sidecar")
	w.WriteHeader(resp.StatusCode)

	flusher, _ := w.(http.Flusher)
	var collected bytes.Buffer
	collectOK := canCache
	var written int64

	writeChunk := func(chunk []byte) error {
		if len(chunk) == 0 {
			return nil
		}
		if collectOK {
			if int64(collected.Len()+len(chunk)) > maxEntry {
				collectOK = false
				collected.Reset()
			} else {
				_, _ = collected.Write(chunk)
			}
		}
		n, werr := w.Write(chunk)
		written += int64(n)
		if flusher != nil {
			flusher.Flush()
		}
		return werr
	}

	if len(firstChunk) > 0 {
		if werr := writeChunk(firstChunk); werr != nil {
			fillErr = werr
			return
		}
	}

	buf := make([]byte, 32*1024)
	var readErr error
	for {
		n, rerr := resp.Body.Read(buf)
		if n > 0 {
			if werr := writeChunk(buf[:n]); werr != nil {
				fillErr = werr
				return
			}
		}
		if rerr != nil {
			if rerr != io.EOF {
				readErr = rerr
			}
			break
		}
	}

	expectedLen := resp.ContentLength
	truncated := readErr != nil || (expectedLen >= 0 && written != expectedLen)
	if truncated {
		fillErr = errors.New("truncated upstream segment")
		// Abort response so downstream fetch() fails instead of treating partial body as complete.
		panic(http.ErrAbortHandler)
	}

	if collectOK {
		body := collected.Bytes()
		if ok, lifetime := s.shouldStore(resp, int64(len(body))); ok {
			storeHdrs := buildSegmentHeaders(resp, int64(len(body)))
			s.mu.Lock()
			if !s.closed && s.fills[key] == ownFill && s.eligibleLocked(key) {
				cp := make([]byte, len(body))
				copy(cp, body)
				storedEntry = s.storeEntryLocked(key, cp, storeHdrs, lifetime)
			}
			s.mu.Unlock()
		}
	}

	// Following a no-store, oversized or failed segment, speculative downloads
	// could be discarded and fetched a second time on the playback path.
	if storedEntry != nil {
		advance()
	}
}

func (s *SegmentCache) Clear() {
	s.mu.Lock()
	for _, f := range s.fills {
		f.cancel()
		f.finish(nil, errAborted)
	}
	s.fills = make(map[string]*segFill)
	s.entries = make(map[string]*segEntry)
	s.allowed = make(map[string]time.Time)
	s.allowedOrder = nil
	s.locations = make(map[string]segLoc)
	s.failedUntil = make(map[string]time.Time)
	s.activeList = nil
	s.bytes = 0
	s.mu.Unlock()
}

func (s *SegmentCache) Close() {
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
	s.Clear()
}

func (s *SegmentCache) Stats() map[string]any {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.pruneLocked()
	return map[string]any{
		"engine":      "go-sidecar",
		"bytes":       s.bytes,
		"maxBytes":    s.maxBytes,
		"entries":     len(s.entries),
		"filling":     len(s.fills),
		"prefetching": s.prefetching,
		"hits":        s.hits,
		"misses":      s.misses,
		"coalesced":   s.coalesced,
		"prefetched":  s.prefetched,
		"evictions":   s.evictions,
		"transport": map[string]any{
			"engine":           "go-http2",
			"h2Requests":       s.h2Reqs.Load(),
			"fallbackRequests": s.h1Reqs.Load(),
		},
	}
}
