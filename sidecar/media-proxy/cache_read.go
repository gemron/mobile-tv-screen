package main

import (
	"fmt"
	"net/http"
	"strconv"
	"time"
)

// A playback buffer can contain private or immediately stale blocks. They
// may keep playing, but must never be handed out to another consumer.
func cacheReadExpiry(h http.Header, until time.Time) time.Time {
	cc := h.Get("Cache-Control")
	if reNoCache.MatchString(cc) || h.Get("Set-Cookie") != "" || reVaryStar.MatchString(h.Get("Vary")) {
		return time.Time{}
	}
	if m := reMaxAge.FindStringSubmatch(cc); m != nil {
		seconds, _ := strconv.ParseUint(m[1], 10, 32)
		if expiry := time.Now().Add(time.Duration(seconds) * time.Second); expiry.Before(until) {
			return expiry
		}
	}
	return until
}

// Only return complete intervals. Never call sourceLocked, ensureLocked or
// pumpLocked here: a probe should not become a consumer or move the anchor.
func (c *OriginalCache) cachedInterval(key string, start, end int64) (*cacheEntry, [][]byte, <-chan struct{}) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed || c.clearing || c.sources[key] == nil {
		return nil, nil, nil
	}
	var first *cacheEntry
	var parts [][]byte
	for off := start; off <= end; {
		id := key + ":" + strconv.FormatInt(off/c.blockBytes, 10)
		e := c.entries[id]
		if e == nil {
			if j := c.jobs[id]; j != nil && j.running && !j.cancelled {
				return nil, nil, j.published
			}
			return nil, nil, nil
		}
		if !time.Now().Before(e.shareUntil) || off >= e.total {
			return nil, nil, nil
		}
		if first == nil {
			first = e
			end = min(end, e.total-1)
		} else if e.total != first.total || e.etag != first.etag || e.modified != first.modified {
			return nil, nil, nil
		}
		from := off % c.blockBytes
		n := min(end-off+1, c.blockBytes-from)
		if from+n > int64(len(e.body)) {
			return nil, nil, nil
		}
		parts = append(parts, e.body[from:from+n])
		off += n
	}
	return first, parts, nil
}

func (c *OriginalCache) serveCachedRange(w http.ResponseWriter, r *http.Request) {
	m := rangeReqRe.FindStringSubmatch(r.Header.Get("Range"))
	if m == nil || m[2] == "" || r.Header.Get("If-Range") != "" {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	start, err1 := strconv.ParseInt(m[1], 10, 64)
	end, err2 := strconv.ParseInt(m[2], 10, 64)
	if err1 != nil || err2 != nil || start < 0 || start > end || end-start >= 4*mib {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	q := r.URL.Query()
	key := sourceHash(q.Get("url"), q.Get("scope"))
	for {
		e, parts, pending := c.cachedInterval(key, start, end)
		if pending != nil {
			select {
			case <-pending:
				continue
			case <-r.Context().Done():
				return
			}
		}
		if e == nil {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		end = min(end, e.total-1)
		h := w.Header()
		h.Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, e.total))
		h.Set("Content-Length", strconv.FormatInt(end-start+1, 10))
		h.Set("Content-Type", e.ctype)
		h.Set("Accept-Ranges", "bytes")
		if e.etag != "" {
			h.Set("ETag", e.etag)
		}
		if e.modified != "" {
			h.Set("Last-Modified", e.modified)
		}
		w.WriteHeader(http.StatusPartialContent)
		for _, part := range parts {
			if _, err := w.Write(part); err != nil {
				break
			}
		}
		return
	}
}
