package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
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
	mib              = int64(1024 * 1024)
	defaultBlockSize = int64(96 * 1024)
	defaultMaxBytes  = 32 * mib
	defaultParallel  = 96
	defaultAhead     = 240
)

type bufferProfile struct {
	edge     int
	label    string
	maxMiB   int64
	minAhead int64
	maxAhead int64
	seconds  float64
}

var bufferProfiles = []bufferProfile{
	{edge: 6400, label: "8K", maxMiB: 512, minAhead: 128, maxAhead: 384, seconds: 180},
	{edge: 3200, label: "4K", maxMiB: 512, minAhead: 96, maxAhead: 384, seconds: 180},
	{edge: 2304, label: "2K", maxMiB: 256, minAhead: 64, maxAhead: 192, seconds: 150},
	{edge: 1600, label: "1080p", maxMiB: 128, minAhead: 32, maxAhead: 96, seconds: 120},
	{edge: 1100, label: "720p", maxMiB: 64, minAhead: 16, maxAhead: 48, seconds: 90},
	{edge: 0, label: "标清", maxMiB: 32, minAhead: 8, maxAhead: 22, seconds: 60},
}

var (
	rangeReqRe     = regexp.MustCompile(`^bytes=(\d+)-(\d*)$`)
	contentRangeRe = regexp.MustCompile(`^bytes (\d+)-(\d+)/(\d+)$`)
	unsatisfiedRe  = regexp.MustCompile(`^bytes \*/(\d+)$`)
	quarkHostRe    = regexp.MustCompile(`(?i)^dl-pc-[a-z0-9-]+\.drive\.quark\.cn$`)
	errAborted     = errors.New("playback request cancelled")
	errInvalidResp = errors.New("invalid original-file range response")
)

type cacheEntry struct {
	shareUntil time.Time
	key        string
	sourceID   string
	index      int64
	metadata   bool
	total      int64
	ctype      string
	etag       string
	modified   string
	body       []byte
	seq        uint64 // monotonic insertion/touch order
}

type blockMeta struct {
	total    int64
	ctype    string
	etag     string
	modified string
}

type blockJob struct {
	published chan struct{} // closed after a running fill publishes or fails
	key       string
	source    *cacheSource
	index     int64
	demand    bool
	metadata  bool
	readers   int
	running   bool
	cancelled bool
	done      bool
	started   time.Time
	expected  int64
	received  int64
	attempt   int

	ctx    context.Context
	cancel context.CancelFunc

	mu     sync.Mutex
	meta   *blockMeta
	metaCh chan struct{}
	metaOK bool
	chunks [][]byte
	err    error
	wake   chan struct{} // closed and replaced whenever chunks or done changes
}

func newBlockJob(key string, src *cacheSource, index int64, demand bool) *blockJob {
	ctx, cancel := context.WithCancel(context.Background())
	return &blockJob{
		published: make(chan struct{}),
		key:       key,
		source:    src,
		index:     index,
		demand:    demand,
		ctx:       ctx,
		cancel:    cancel,
		metaCh:    make(chan struct{}),
		wake:      make(chan struct{}),
	}
}

func (j *blockJob) setMeta(m *blockMeta) {
	j.mu.Lock()
	if !j.metaOK {
		j.meta = m
		j.metaOK = true
		close(j.metaCh)
	}
	j.mu.Unlock()
}

func (j *blockJob) appendChunk(b []byte) {
	j.mu.Lock()
	j.chunks = append(j.chunks, b)
	ch := j.wake
	j.wake = make(chan struct{})
	close(ch)
	j.mu.Unlock()
}

func (j *blockJob) finish(err error) {
	j.mu.Lock()
	if !j.done {
		j.done = true
		j.err = err
		if !j.metaOK {
			j.metaOK = true
			close(j.metaCh)
		}
		ch := j.wake
		j.wake = make(chan struct{})
		close(ch)
	}
	j.mu.Unlock()
}

type failState struct {
	count int
	until time.Time
}

type consumer struct {
	active   bool
	seekRead bool
	probing  bool
	source   *cacheSource
	cancel   context.CancelFunc
}

type cacheSource struct {
	key            string
	rawURL         string
	headers        http.Header
	total          int64
	anchor         int64
	position       int64
	urgentUntil    int64
	prefetchPaused bool
	maxParallel    int
	failed         map[int64]failState
	consumers      map[*consumer]struct{}
	seq            uint64
}

type videoInfo struct {
	width    int
	height   int
	duration float64
}

type OriginalCache struct {
	client     *http.Client
	blockBytes int64
	maxBytes   int64
	parallel   int
	ahead      int64
	baseMax    int64
	basePar    int
	baseAhead  int64
	maxRetries int
	retryDelay time.Duration
	blockTO    time.Duration

	mu       sync.Mutex
	closed   bool
	clearing bool
	media    string
	info     *videoInfo
	profile  string
	targetS  float64
	highBR   bool
	window   *cacheSource
	sources  map[string]*cacheSource
	entries  map[string]*cacheEntry
	jobs     map[string]*blockJob
	bytes    int64
	running  int
	seq      uint64

	hits       int64
	misses     int64
	coalesced  int64
	downloaded int64
	received   int64
	failures   int64
	evictions  int64
	retries    int64
	timeouts   int64
	h2Reqs     atomic.Int64
	h1Reqs     atomic.Int64
}

type CacheConfig struct {
	Client     *http.Client
	BlockBytes int64
	MaxBytes   int64
	Parallel   int
	Ahead      int64
	MaxRetries int
	RetryDelay time.Duration
	BlockTO    time.Duration
}

func NewOriginalCache(cfg CacheConfig) *OriginalCache {
	blockBytes := cfg.BlockBytes
	if blockBytes <= 0 {
		blockBytes = defaultBlockSize
	}
	maxBytes := cfg.MaxBytes
	if maxBytes <= 0 {
		maxBytes = defaultMaxBytes
	}
	par := cfg.Parallel
	if par <= 0 {
		par = defaultParallel
	}
	ahead := cfg.Ahead
	if ahead <= 0 {
		ahead = defaultAhead
	}
	maxAhead := max(0, maxBytes/blockBytes-int64(par))
	if ahead > maxAhead {
		ahead = maxAhead
	}
	maxRetries := cfg.MaxRetries
	if maxRetries == 0 {
		maxRetries = 2
	}
	retryDelay := cfg.RetryDelay
	if retryDelay <= 0 {
		retryDelay = 100 * time.Millisecond
	}
	blockTO := cfg.BlockTO
	if blockTO <= 0 {
		blockTO = 12 * time.Second
	}
	client := cfg.Client
	if client == nil {
		client = newUpstreamClient(blockTO)
	}
	return &OriginalCache{
		client:     client,
		blockBytes: blockBytes,
		maxBytes:   maxBytes,
		parallel:   par,
		ahead:      ahead,
		baseMax:    maxBytes,
		basePar:    par,
		baseAhead:  ahead,
		maxRetries: maxRetries,
		retryDelay: retryDelay,
		blockTO:    blockTO,
		profile:    "默认",
		sources:    make(map[string]*cacheSource),
		entries:    make(map[string]*cacheEntry),
		jobs:       make(map[string]*blockJob),
	}
}

func newUpstreamClient(timeout time.Duration) *http.Client {
	tr := &http.Transport{
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          128,
		MaxIdleConnsPerHost:   64,
		IdleConnTimeout:       45 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: timeout,
		DisableCompression:    true,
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

func sourceHash(rawURL, scope string) string {
	payload, _ := json.Marshal([]string{rawURL, scope})
	sum := sha256.Sum256(payload)
	return hex.EncodeToString(sum[:])
}

func (c *OriginalCache) SetMedia(mediaURL, status string) {
	c.mu.Lock()
	next := mediaURL
	if status == "IDLE" || status == "STOPPED" {
		next = ""
	}
	if next != c.media {
		c.clearLocked()
		c.media = next
	}
	c.mu.Unlock()
}

func (c *OriginalCache) SetPlaybackInfo(width, height int, duration float64, media string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.media == "" || (media != "" && media != c.media) {
		return false
	}
	if width < 1 || height < 1 || width > 16384 || height > 16384 {
		return false
	}
	dur := 0.0
	if !math.IsNaN(duration) && !math.IsInf(duration, 0) && duration > 0 && duration <= 604800 {
		dur = duration
	} else if c.info != nil {
		dur = c.info.duration
	}
	if c.info != nil && c.info.width == width && c.info.height == height && c.info.duration == dur {
		return false
	}
	c.info = &videoInfo{width: width, height: height, duration: dur}
	c.updateProfileLocked()
	return true
}

func (c *OriginalCache) updateProfileLocked() {
	if c.info == nil {
		return
	}
	edge := c.info.width
	if c.info.height > edge {
		edge = c.info.height
	}
	prof := bufferProfiles[len(bufferProfiles)-1]
	for _, p := range bufferProfiles {
		if edge >= p.edge {
			prof = p
			break
		}
	}
	var rate float64
	if c.window != nil && c.window.total > 0 && c.info.duration > 0 {
		rate = float64(c.window.total) / c.info.duration
	}
	wanted := float64(prof.minAhead * mib)
	if rate > 0 {
		wanted = rate * prof.seconds * 1.25
	}
	tier := bufferProfiles[0]
	for i := len(bufferProfiles) - 1; i >= 0; i-- {
		cand := bufferProfiles[i]
		if cand.maxMiB >= prof.maxMiB && float64(cand.maxAhead*mib) >= wanted {
			tier = cand
			break
		}
	}
	desired := math.Max(float64(prof.minAhead*mib), math.Min(float64(tier.maxAhead*mib), wanted))
	maxBytes := tier.maxMiB * mib
	par := c.basePar
	if tier.maxMiB >= 512 && par < 384 {
		par = 384
	} else if tier.maxMiB >= 256 && par < 192 {
		par = 192
	} else if par < 96 {
		par = 96
	}
	ahead := int64(math.Ceil(desired / float64(c.blockBytes)))
	maxAhead := max(0, maxBytes/c.blockBytes-int64(par))
	if ahead > maxAhead {
		ahead = maxAhead
	}
	if c.maxBytes == maxBytes && c.ahead == ahead && c.profile == prof.label {
		return
	}
	c.maxBytes = maxBytes
	c.ahead = ahead
	c.parallel = par
	c.profile = prof.label
	c.targetS = prof.seconds
	c.highBR = tier.maxMiB > prof.maxMiB
	c.trimLocked(c.maxBytes)
	if c.window != nil {
		c.planLocked(c.window)
	}
}

func (c *OriginalCache) trimLocked(limit int64) {
	for c.bytes > limit && len(c.entries) > 0 {
		var victim *cacheEntry
		src := c.window
		// Prefer evicting stale history / other sources before touching the active read-ahead window.
		for _, e := range c.entries {
			outside := src == nil || e.sourceID != src.key || (!e.metadata && (e.index < src.anchor || e.index > src.anchor+c.ahead))
			if outside {
				if victim == nil || e.seq < victim.seq {
					victim = e
				}
			}
		}
		if victim == nil {
			for _, e := range c.entries {
				if victim == nil || e.index > victim.index {
					victim = e
				}
			}
		}
		if victim == nil {
			break
		}
		c.bytes -= int64(len(victim.body))
		delete(c.entries, victim.key)
		c.evictions++
	}
}

func (c *OriginalCache) sourceLocked(rawURL string, headers http.Header, scope string) *cacheSource {
	key := sourceHash(rawURL, scope)
	src, ok := c.sources[key]
	if !ok {
		for _, other := range c.sources {
			c.cancelAheadLocked(other, -1)
		}
		c.seq++
		cloned := make(http.Header, len(headers))
		for k, vs := range headers {
			if strings.EqualFold(k, "Range") || strings.EqualFold(k, "If-Range") {
				continue
			}
			cp := make([]string, len(vs))
			copy(cp, vs)
			cloned[k] = cp
		}
		maxPar := 0
		if u, err := url.Parse(rawURL); err == nil && !quarkHostRe.MatchString(u.Hostname()) {
			// General VOD CDNs & other netdisks get 24 parallel HTTP/2 workers to avoid rate limits.
			maxPar = 24
		}
		src = &cacheSource{
			key:         key,
			rawURL:      rawURL,
			headers:     cloned,
			maxParallel: maxPar,
			failed:      make(map[int64]failState),
			consumers:   make(map[*consumer]struct{}),
			seq:         c.seq,
		}
		c.sources[key] = src
		for len(c.sources) > 8 {
			var oldest *cacheSource
			for _, s := range c.sources {
				if oldest == nil || s.seq < oldest.seq {
					oldest = s
				}
			}
			if oldest == nil {
				break
			}
			for con := range oldest.consumers {
				con.active = false
				con.cancel()
			}
			for _, j := range c.jobs {
				if j.source == oldest {
					c.cancelJobLocked(j)
				}
			}
			delete(c.sources, oldest.key)
		}
	} else {
		c.seq++
		src.seq = c.seq
	}
	if c.window != src {
		for _, other := range c.sources {
			if other != src {
				c.cancelAheadLocked(other, -1)
			}
		}
		c.window = src
	}
	return src
}

func (c *OriginalCache) cancelJobLocked(j *blockJob) {
	if j.cancelled {
		return
	}
	j.cancelled = true
	j.cancel()
	if !j.running {
		delete(c.jobs, j.key)
		j.finish(errAborted)
	}
}

func (c *OriginalCache) cancelAheadLocked(src *cacheSource, anchor int64) {
	for _, j := range c.jobs {
		if j.source != src || j.demand || j.cancelled {
			continue
		}
		if j.expected > 0 && j.received >= j.expected {
			continue
		}
		if anchor < 0 || j.index < anchor || j.index > anchor+c.ahead {
			c.cancelJobLocked(j)
		}
	}
}

func (c *OriginalCache) ensureLocked(src *cacheSource, index int64, demand bool) (*cacheEntry, *blockJob, error) {
	key := src.key + ":" + strconv.FormatInt(index, 10)
	if entry, ok := c.entries[key]; ok {
		c.seq++
		entry.seq = c.seq
		if demand {
			c.hits++
		}
		return entry, nil, nil
	}
	if job, ok := c.jobs[key]; ok && !job.cancelled {
		if demand {
			c.coalesced++
			job.demand = true
		}
		return nil, job, nil
	}
	if len(c.jobs) >= int(c.ahead)+c.parallel+8 {
		return nil, nil, errors.New("playback buffer busy")
	}
	job := newBlockJob(key, src, index, demand)
	c.jobs[key] = job
	c.misses++
	return nil, job, nil
}

func (c *OriginalCache) planLocked(src *cacheSource) {
	if c.closed || c.clearing || src.prefetchPaused || c.window != src || c.sources[src.key] != src || src.total <= 0 {
		return
	}
	c.cancelAheadLocked(src, src.anchor)
	last := min(src.anchor+c.ahead, (src.total-1)/c.blockBytes)
	now := time.Now()
	for idx := src.anchor + 1; idx <= last; idx++ {
		key := src.key + ":" + strconv.FormatInt(idx, 10)
		if _, ok := c.entries[key]; ok {
			continue
		}
		if j, ok := c.jobs[key]; ok && !j.cancelled {
			continue
		}
		if fs, ok := src.failed[idx]; ok && fs.until.After(now) {
			continue
		}
		if len(c.jobs) >= int(c.ahead)+c.parallel+8 {
			break
		}
		_, _, _ = c.ensureLocked(src, idx, false)
	}
	c.pumpLocked()
}

func (c *OriginalCache) pumpLocked() {
	if c.closed || c.clearing {
		return
	}
	// A source may reach its own concurrency cap long before the global cap.
	// Reclaim the farthest speculative slot if an urgent read would wait.
	var waiting *cacheSource
	var victim *blockJob
	runningBySource := make(map[*cacheSource]int)
	cancelling := make(map[*cacheSource]bool)
	var demands []*blockJob
	var specs []*blockJob
	for _, j := range c.jobs {
		if j.running {
			runningBySource[j.source]++
			if j.cancelled {
				cancelling[j.source] = true
			}
			continue
		}
		if j.cancelled {
			continue
		}
		if j.demand {
			demands = append(demands, j)
		} else if j.source == c.window && !j.source.prefetchPaused {
			// Map iteration is unordered. Index by distance so the next playable
			// block always precedes a distant read, including after a seek.
			distance := j.index - j.source.anchor
			if distance >= 0 && distance <= c.ahead {
				if specs == nil {
					specs = make([]*blockJob, c.ahead+1)
				}
				specs[distance] = j
			}
		}
	}
	for _, j := range demands {
		if j.source.maxParallel > 0 && runningBySource[j.source] >= j.source.maxParallel {
			waiting = j.source
			break
		}
	}
	if (waiting != nil && !cancelling[waiting]) || (waiting == nil && len(demands) > 0 && c.running >= c.parallel && len(cancelling) == 0) {
		for _, j := range c.jobs {
			if j.running && !j.demand && !j.cancelled && (waiting == nil || waiting == j.source) &&
				(j.expected == 0 || j.received < j.expected) && (victim == nil || j.index > victim.index) {
				victim = j
			}
		}
		if victim != nil {
			c.cancelJobLocked(victim)
		}
	}
	launch := func(j *blockJob) {
		j.running = true
		j.started = time.Now()
		c.running++
		runningBySource[j.source]++
		go c.fetchJob(j)
	}
	for _, j := range demands {
		if c.running >= c.parallel {
			return
		}
		if j.source.maxParallel > 0 && runningBySource[j.source] >= j.source.maxParallel {
			continue
		}
		launch(j)
	}
	// Speculation is confined to the active window.
	for _, j := range specs {
		if j == nil {
			continue
		}
		src := j.source
		if c.running >= c.parallel || (src.maxParallel > 0 && runningBySource[src] >= src.maxParallel) ||
			(src.anchor < src.urgentUntil && runningBySource[src] >= 3) {
			break
		}
		launch(j)
	}
}

func (c *OriginalCache) fetchJob(j *blockJob) {
	defer close(j.published)
	var (
		finalEntry *cacheEntry
		finalErr   error
	)
	defer func() {
		j.finish(finalErr)
		c.mu.Lock()
		c.running--
		if c.jobs[j.key] == j {
			delete(c.jobs, j.key)
		}
		if finalErr != nil && !j.cancelled && !c.closed {
			c.failures++
			fs := j.source.failed[j.index]
			fs.count++
			backoff := min(30*time.Second, 2*time.Second*time.Duration(1<<min(fs.count-1, 4)))
			fs.until = time.Now().Add(backoff)
			j.source.failed[j.index] = fs
		}
		if finalEntry != nil {
			c.downloaded += int64(len(finalEntry.body))
			delete(j.source.failed, j.index)
			useful := j.demand || (c.window == j.source && j.index >= j.source.anchor && j.index <= j.source.anchor+c.ahead)
			if c.sources[j.source.key] == j.source && int64(len(finalEntry.body)) <= c.maxBytes && (useful || c.bytes+int64(len(finalEntry.body)) <= c.maxBytes) {
				if prev, ok := c.entries[j.key]; ok {
					c.bytes -= int64(len(prev.body))
					delete(c.entries, j.key)
				}
				c.trimLocked(c.maxBytes - int64(len(finalEntry.body)))
				c.seq++
				finalEntry.seq = c.seq
				c.entries[j.key] = finalEntry
				c.bytes += int64(len(finalEntry.body))
			}
		}
		c.pumpLocked()
		c.mu.Unlock()
	}()

	start := j.index * c.blockBytes
	shareUntil := time.Now().Add(2 * time.Minute)
	end := start + c.blockBytes - 1
	var (
		receivedLen int64
		meta        *blockMeta
		collected   []byte
	)

	for attempt := 0; ; attempt++ {
		if j.ctx.Err() != nil {
			finalErr = errAborted
			return
		}
		j.attempt = attempt
		reqCtx, reqCancel := context.WithTimeout(j.ctx, c.blockTO)
		req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, j.source.rawURL, nil)
		if err != nil {
			reqCancel()
			finalErr = err
			return
		}
		for k, vs := range j.source.headers {
			for _, v := range vs {
				req.Header.Add(k, v)
			}
		}
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", start+receivedLen, end))
		if receivedLen > 0 && meta != nil && meta.etag != "" && !strings.HasPrefix(meta.etag, "W/") {
			req.Header.Set("If-Range", meta.etag)
		}

		resp, err := c.client.Do(req)
		if err != nil {
			reqCancel()
			if j.ctx.Err() != nil {
				finalErr = errAborted
				return
			}
			if errors.Is(reqCtx.Err(), context.DeadlineExceeded) {
				c.mu.Lock()
				c.timeouts++
				c.mu.Unlock()
			}
			if attempt >= c.maxRetries {
				finalErr = err
				return
			}
			c.mu.Lock()
			c.retries++
			c.mu.Unlock()
			select {
			case <-time.After(c.retryDelay * time.Duration(attempt+1)):
				continue
			case <-j.ctx.Done():
				finalErr = errAborted
				return
			}
		}

		if resp.ProtoMajor == 2 {
			c.h2Reqs.Add(1)
		} else {
			c.h1Reqs.Add(1)
		}

		retryableStatus := resp.StatusCode == 408 || resp.StatusCode == 429 ||
			resp.StatusCode == 500 || resp.StatusCode == 502 || resp.StatusCode == 503 || resp.StatusCode == 504
		if retryableStatus {
			resp.Body.Close()
			reqCancel()
			if attempt >= c.maxRetries {
				finalErr = fmt.Errorf("upstream status %d", resp.StatusCode)
				return
			}
			c.mu.Lock()
			c.retries++
			c.mu.Unlock()
			select {
			case <-time.After(c.retryDelay * time.Duration(attempt+1)):
				continue
			case <-j.ctx.Done():
				finalErr = errAborted
				return
			}
		}

		if receivedLen == 0 && resp.StatusCode == http.StatusRequestedRangeNotSatisfiable {
			if m := unsatisfiedRe.FindStringSubmatch(resp.Header.Get("Content-Range")); m != nil {
				total, _ := strconv.ParseInt(m[1], 10, 64)
				resp.Body.Close()
				reqCancel()
				if start >= total {
					c.mu.Lock()
					j.source.total = total
					isMeta := j.metadata
					c.mu.Unlock()
					bm := &blockMeta{total: total, ctype: "application/octet-stream"}
					j.setMeta(bm)
					finalEntry = &cacheEntry{key: j.key, sourceID: j.source.key, index: j.index, metadata: isMeta, total: total, ctype: bm.ctype}
					return
				}
			}
		}

		m := contentRangeRe.FindStringSubmatch(resp.Header.Get("Content-Range"))
		if resp.StatusCode != http.StatusPartialContent || m == nil {
			resp.Body.Close()
			reqCancel()
			finalErr = errInvalidResp
			return
		}
		gotStart, _ := strconv.ParseInt(m[1], 10, 64)
		shareUntil = cacheReadExpiry(resp.Header, shareUntil)
		gotEnd, _ := strconv.ParseInt(m[2], 10, 64)
		total, _ := strconv.ParseInt(m[3], 10, 64)
		wantEnd := min(end, total-1)
		if total <= start+receivedLen || gotStart != start+receivedLen || gotEnd != wantEnd {
			resp.Body.Close()
			reqCancel()
			finalErr = errInvalidResp
			return
		}
		c.mu.Lock()
		if j.source.total > 0 && j.source.total != total {
			c.mu.Unlock()
			resp.Body.Close()
			reqCancel()
			finalErr = errInvalidResp
			return
		}
		j.source.total = total
		c.updateProfileLocked()
		c.mu.Unlock()

		if meta == nil {
			ctype := resp.Header.Get("Content-Type")
			if ctype == "" {
				ctype = "video/mp4"
			}
			meta = &blockMeta{
				total:    total,
				ctype:    ctype,
				etag:     resp.Header.Get("ETag"),
				modified: resp.Header.Get("Last-Modified"),
			}
			j.setMeta(meta)
			c.mu.Lock()
			if j.demand {
				c.planLocked(j.source)
			}
			c.mu.Unlock()
		} else if meta.etag != "" && resp.Header.Get("ETag") != "" && meta.etag != resp.Header.Get("ETag") {
			resp.Body.Close()
			reqCancel()
			finalErr = errInvalidResp
			return
		}

		expected := min(c.blockBytes, total-start)
		c.mu.Lock()
		j.expected = expected
		c.mu.Unlock()
		if collected == nil {
			collected = make([]byte, 0, expected)
		}

		buf := make([]byte, 32*1024)
		var readErr error
		for receivedLen < expected {
			n, rerr := resp.Body.Read(buf)
			if n > 0 {
				if receivedLen+int64(n) > expected {
					readErr = errInvalidResp
					break
				}
				chunk := make([]byte, n)
				copy(chunk, buf[:n])
				collected = append(collected, chunk...)
				receivedLen += int64(n)
				c.mu.Lock()
				c.received += int64(n)
				j.received += int64(n)
				c.mu.Unlock()
				j.appendChunk(chunk)
				if receivedLen == expected {
					break
				}
			}
			if rerr != nil {
				if rerr != io.EOF {
					readErr = rerr
				}
				break
			}
		}
		resp.Body.Close()
		reqCancel()

		if j.ctx.Err() != nil {
			finalErr = errAborted
			return
		}
		if readErr == nil && receivedLen == expected {
			c.mu.Lock()
			isMeta := j.metadata
			c.mu.Unlock()
			finalEntry = &cacheEntry{
				shareUntil: shareUntil,
				key:        j.key,
				sourceID:   j.source.key,
				index:      j.index,
				metadata:   isMeta,
				total:      meta.total,
				ctype:      meta.ctype,
				etag:       meta.etag,
				modified:   meta.modified,
				body:       collected,
			}
			return
		}
		if errors.Is(reqCtx.Err(), context.DeadlineExceeded) {
			c.mu.Lock()
			c.timeouts++
			c.mu.Unlock()
		}
		if errors.Is(readErr, errInvalidResp) || attempt >= c.maxRetries {
			if readErr != nil {
				finalErr = readErr
			} else {
				finalErr = errors.New("incomplete original-file range")
			}
			return
		}
		c.mu.Lock()
		c.retries++
		c.mu.Unlock()
		select {
		case <-time.After(c.retryDelay * time.Duration(attempt+1)):
		case <-j.ctx.Done():
			finalErr = errAborted
			return
		}
	}
}

func (c *OriginalCache) writeJobRange(ctx context.Context, w io.Writer, flusher http.Flusher, j *blockJob, offset, length int64) error {
	var (
		chunkIdx  int
		pos       int64
		remaining = length
	)
	for remaining > 0 {
		if ctx.Err() != nil {
			return errAborted
		}
		j.mu.Lock()
		for chunkIdx < len(j.chunks) && remaining > 0 {
			ch := j.chunks[chunkIdx]
			chunkIdx++
			from := max(int64(0), offset-pos)
			pos += int64(len(ch))
			if from >= int64(len(ch)) {
				continue
			}
			take := min(int64(len(ch))-from, remaining)
			slice := ch[from : from+take]
			j.mu.Unlock()
			if _, err := w.Write(slice); err != nil {
				return err
			}
			if flusher != nil {
				flusher.Flush()
			}
			remaining -= take
			j.mu.Lock()
		}
		done := j.done
		err := j.err
		wake := j.wake
		j.mu.Unlock()
		if remaining == 0 {
			return nil
		}
		if done {
			if err != nil {
				return err
			}
			return errors.New("incomplete playback buffer")
		}
		select {
		case <-wake:
		case <-ctx.Done():
			return errAborted
		}
	}
	return nil
}

// ServeRange serves an eligible HTTP Range request (including open-ended ranges)
// as one logical 206 streaming response backed by concurrent 96 KiB blocks.
func (c *OriginalCache) ServeRange(w http.ResponseWriter, r *http.Request, rawURL string, headers http.Header, scope string, seekRead bool) bool {
	rangeHdr := r.Header.Get("Range")
	if rangeHdr == "" {
		rangeHdr = "bytes=0-"
	}
	m := rangeReqRe.FindStringSubmatch(rangeHdr)
	if m == nil {
		return false
	}
	start, err := strconv.ParseInt(m[1], 10, 64)
	if err != nil || start < 0 {
		return false
	}
	reqEnd := int64(math.MaxInt64)
	if m[2] != "" {
		reqEnd, err = strconv.ParseInt(m[2], 10, 64)
		if err != nil || reqEnd < start {
			return false
		}
	}
	if !seekRead && reqEnd != math.MaxInt64 && reqEnd-start < 64*1024-1 {
		return false
	}

	ctx, cancel := context.WithCancel(r.Context())
	con := &consumer{active: true, seekRead: seekRead, cancel: cancel}
	release := func() {
		cancel()
		c.mu.Lock()
		if con.active {
			con.active = false
			if src := con.source; src != nil {
				delete(src.consumers, con)
				hasNormal := false
				for other := range src.consumers {
					if other.active && !other.probing {
						hasNormal = true
						break
					}
				}
				src.prefetchPaused = !hasNormal
				if src.prefetchPaused {
					c.cancelAheadLocked(src, -1)
				}
			}
			c.pumpLocked()
		}
		c.mu.Unlock()
	}
	defer release()

	readBlock := func(blockStart, blockLimit int64) (*cacheEntry, *blockJob, *blockMeta, int64, int64, error) {
		if ctx.Err() != nil {
			return nil, nil, nil, 0, 0, errAborted
		}
		c.mu.Lock()
		if c.closed || c.clearing {
			c.mu.Unlock()
			return nil, nil, nil, 0, 0, errAborted
		}
		src := c.sourceLocked(rawURL, headers, scope)
		idx := blockStart / c.blockBytes
		edge := min(2*mib, c.maxBytes/16)
		metadata := seekRead && (blockStart < edge || (src.total > 0 && blockStart >= src.total-edge))
		con.source = src
		con.probing = metadata
		src.consumers[con] = struct{}{}
		hasNormal := false
		for other := range src.consumers {
			if other.active && !other.probing {
				hasNormal = true
				break
			}
		}
		src.prefetchPaused = metadata && !hasNormal
		if !metadata {
			if idx > src.anchor+c.ahead || idx < src.anchor-1 {
				if _, ok := c.entries[src.key+":"+strconv.FormatInt(idx, 10)]; ok {
					src.urgentUntil = 0
				} else {
					src.urgentUntil = idx + 3
				}
			}
			src.anchor = idx
			src.position = blockStart
			c.cancelAheadLocked(src, idx)
		} else if src.prefetchPaused {
			c.cancelAheadLocked(src, -1)
		}
		if src.total > 0 && blockStart >= src.total {
			total := src.total
			c.mu.Unlock()
			return nil, nil, &blockMeta{total: total}, 0, 0, nil
		}
		entry, job, err := c.ensureLocked(src, idx, true)
		if err != nil {
			c.mu.Unlock()
			return nil, nil, nil, 0, 0, err
		}
		if metadata {
			if job != nil {
				job.metadata = true
			}
			if entry != nil {
				entry.metadata = true
			}
		}
		if job != nil {
			job.readers++
		}
		c.pumpLocked()
		c.mu.Unlock()

		var meta *blockMeta
		if entry != nil {
			meta = &blockMeta{total: entry.total, ctype: entry.ctype, etag: entry.etag, modified: entry.modified}
		} else {
			select {
			case <-job.metaCh:
				job.mu.Lock()
				meta = job.meta
				jerr := job.err
				job.mu.Unlock()
				if meta == nil {
					c.releaseJobReader(job)
					if jerr != nil {
						return nil, nil, nil, 0, 0, jerr
					}
					return nil, nil, nil, 0, 0, errAborted
				}
			case <-ctx.Done():
				c.releaseJobReader(job)
				return nil, nil, nil, 0, 0, errAborted
			}
		}
		if blockStart >= meta.total {
			if job != nil {
				c.releaseJobReader(job)
			}
			return nil, nil, meta, 0, 0, nil
		}
		c.mu.Lock()
		c.planLocked(src)
		c.mu.Unlock()
		off := blockStart - idx*c.blockBytes
		end := min(blockLimit, (idx+1)*c.blockBytes-1, meta.total-1)
		return entry, job, meta, off, end, nil
	}

	entry, job, meta, off, partEnd, err := readBlock(start, reqEnd)
	if err != nil {
		if errors.Is(err, errInvalidResp) {
			return false
		}
		if r.Context().Err() == nil {
			http.Error(w, `{"error":"原文件读取失败，请重试或重新选择节目"}`, http.StatusBadGateway)
		}
		return true
	}
	if start >= meta.total {
		w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", meta.total))
		w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
		return true
	}
	logicalEnd := min(reqEnd, meta.total-1)
	w.Header().Set("Content-Type", meta.ctype)
	w.Header().Set("Content-Length", strconv.FormatInt(logicalEnd-start+1, 10))
	w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, logicalEnd, meta.total))
	w.Header().Set("Accept-Ranges", "bytes")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Expose-Headers", "Content-Range, Content-Length, Accept-Ranges")
	w.Header().Set("X-Media-Proxy", "go-sidecar")
	if meta.etag != "" {
		w.Header().Set("ETag", meta.etag)
	}
	if meta.modified != "" {
		w.Header().Set("Last-Modified", meta.modified)
	}
	w.WriteHeader(http.StatusPartialContent)
	flusher, _ := w.(http.Flusher)

	pos := start
	for pos <= logicalEnd {
		if ctx.Err() != nil {
			if job != nil {
				c.releaseJobReader(job)
			}
			return true
		}
		length := partEnd - pos + 1
		if entry != nil {
			if _, werr := w.Write(entry.body[off : off+length]); werr != nil {
				return true
			}
			if flusher != nil {
				flusher.Flush()
			}
		} else {
			werr := c.writeJobRange(ctx, w, flusher, job, off, length)
			c.releaseJobReader(job)
			if werr != nil {
				return true
			}
		}
		pos += length
		if pos <= logicalEnd {
			entry, job, meta, off, partEnd, err = readBlock(pos, logicalEnd)
			if err != nil || pos >= meta.total {
				if job != nil {
					c.releaseJobReader(job)
				}
				return true
			}
		}
	}
	return true
}

func (c *OriginalCache) releaseJobReader(job *blockJob) {
	c.mu.Lock()
	job.readers--
	if job.readers <= 0 {
		job.demand = false
		if c.window == job.source && !job.source.prefetchPaused {
			c.cancelAheadLocked(job.source, job.source.anchor)
		} else {
			c.cancelAheadLocked(job.source, -1)
		}
		c.pumpLocked()
	}
	c.mu.Unlock()
}

func (c *OriginalCache) clearLocked() {
	c.clearing = true
	for _, src := range c.sources {
		for con := range src.consumers {
			con.active = false
			con.cancel()
		}
	}
	for _, j := range c.jobs {
		c.cancelJobLocked(j)
	}
	c.entries = make(map[string]*cacheEntry)
	c.sources = make(map[string]*cacheSource)
	c.window = nil
	c.bytes = 0
	c.info = nil
	c.profile = "默认"
	c.targetS = 0
	c.highBR = false
	c.maxBytes = c.baseMax
	c.ahead = c.baseAhead
	c.parallel = c.basePar
	c.clearing = false
}

func (c *OriginalCache) Clear() {
	c.mu.Lock()
	c.clearLocked()
	c.mu.Unlock()
}

func (c *OriginalCache) Close() {
	c.mu.Lock()
	c.closed = true
	c.clearLocked()
	c.mu.Unlock()
}

func (c *OriginalCache) Stats() map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	src := c.window
	var contiguous, forward, history int64
	if src != nil && src.total > 0 {
		for idx := src.anchor; idx*c.blockBytes < src.total; idx++ {
			e, ok := c.entries[src.key+":"+strconv.FormatInt(idx, 10)]
			if !ok {
				break
			}
			avail := int64(len(e.body))
			if idx == src.anchor {
				avail -= src.position % c.blockBytes
			}
			if avail > 0 {
				contiguous += avail
			}
		}
	}
	for _, e := range c.entries {
		if src != nil && e.sourceID == src.key {
			if e.index >= src.anchor {
				forward += int64(len(e.body))
			} else {
				history += int64(len(e.body))
			}
		}
	}
	var readOffset, totalBytes int64
	var headWaitMs int64
	var failedAhead int
	if src != nil {
		readOffset = src.position
		totalBytes = src.total
		if head, ok := c.jobs[src.key+":"+strconv.FormatInt(src.anchor, 10)]; ok && !head.started.IsZero() {
			head.mu.Lock()
			if !head.done {
				headWaitMs = time.Since(head.started).Milliseconds()
			}
			head.mu.Unlock()
		}
		for idx := range src.failed {
			if idx >= src.anchor && idx <= src.anchor+c.ahead {
				failedAhead++
			}
		}
	}
	var estAhead float64
	if src != nil && src.total > 0 && c.info != nil && c.info.duration > 0 {
		rate := float64(src.total) / c.info.duration
		if rate > 0 {
			estAhead = float64(contiguous) / rate
		}
	}
	queued := 0
	for _, j := range c.jobs {
		if !j.running {
			queued++
		}
	}
	return map[string]any{
		"active":                c.window != nil || c.info != nil,
		"engine":                "go-sidecar",
		"profile":               c.profile,
		"highBitrate":           c.highBR,
		"targetSeconds":         c.targetS,
		"bytes":                 c.bytes,
		"maxBytes":              c.maxBytes,
		"blockBytes":            c.blockBytes,
		"parallelLimit":         c.parallel,
		"aheadBytes":            c.ahead * c.blockBytes,
		"contiguousAheadBytes":  contiguous,
		"forwardBytes":          forward,
		"historyBytes":          history,
		"readOffset":            readOffset,
		"totalBytes":            totalBytes,
		"headWaitingMs":         headWaitMs,
		"estimatedAheadSeconds": estAhead,
		"entries":               len(c.entries),
		"filling":               c.running,
		"queued":                queued,
		"hits":                  c.hits,
		"misses":                c.misses,
		"coalesced":             c.coalesced,
		"downloadedBytes":       c.downloaded,
		"receivedBytes":         c.received,
		"failures":              c.failures,
		"evictions":             c.evictions,
		"retries":               c.retries,
		"timeouts":              c.timeouts,
		"failedAhead":           failedAhead,
		"transport": map[string]any{
			"engine":               "go-http2",
			"connectionsPerOrigin": 4,
			"h2Requests":           c.h2Reqs.Load(),
			"fallbackRequests":     c.h1Reqs.Load(),
		},
	}
}
