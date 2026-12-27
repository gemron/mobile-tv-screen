// One queue per player. The HLS controller still decides which fragment to
// consume next, including the very first fragment after a resume or a seek.
(() => {
  'use strict';

  const MiB = 1024 * 1024;
  const maxSpeculativeBytes = 16 * MiB;
  const targetBytes = 80 * MiB;
  // This loader already coordinates foreground and speculative segment reads.
  const segmentHeaders = () => ({ 'X-MobileTV-Prefetch': 'client' });

  function create(Hls) {
    const Loader = Hls.DefaultConfig.loader;
    const pending = new Map();
    let fragments = [], engine, live = false, closed = false, cooldown = 0;
    let bytesPerSecond = 0, transferred = 0, windowLimit = 180, lastWindow;
    const samples = [{ at: performance.now(), bytes: 0 }];

    function cancelAhead() {
      for (const job of pending.values()) job.cancel();
      pending.clear();
    }

    function setLevel(player, details) {
      engine = player;
      live = details.live;
      // Do not guess the next adaptive rendition or race the audio controller.
      const next = !live && player.levels.length === 1 && !player.audioTracks.length
        && !details.partList?.length ? details.fragments : null;
      if (next !== fragments) {
        cancelAhead();
        fragments = next || [];
      }
      if (live) return;
      // Hls.js treats maxBufferSize as a target, not an upper memory limit.
      // Bound the time window using the bitrate of the actual rendition.
      lastWindow = undefined;
      bytesPerSecond = (player.levels[player.currentLevel]?.bitrate || player.levels[0]?.bitrate || 0) / 8;
      adjustWindow();
    }

    function adjustWindow() {
      const config = engine.config;
      // Respect a reduction made by Hls.js after a SourceBuffer quota error.
      if (lastWindow && config.maxMaxBufferLength < lastWindow) windowLimit = config.maxMaxBufferLength;
      const seconds = Math.min(windowLimit, Math.max(12, Math.floor(targetBytes / bytesPerSecond)));
      config.maxBufferLength = Math.min(150, seconds);
      config.maxMaxBufferLength = lastWindow = seconds;
      config.backBufferLength = Math.min(30, Math.max(5, Math.floor(seconds / 4)));
    }

    function loaded(frag, bytes) {
      if (closed || live || !engine || frag.type !== 'main' || !(frag.duration > 0) || !bytes) return;
      const rate = bytes / frag.duration;
      bytesPerSecond = bytesPerSecond ? bytesPerSecond * 0.8 + rate * 0.2 : rate;
      adjustWindow();
    }

    function monitor(xhr, _url, context) {
      if (context.frag?.type !== 'main' || !Number.isFinite(context.frag.sn)) return;
      let counted = 0;
      function progress(event) {
        if (closed || live || xhr.status !== 200) return;
        const job = pending.get(context.frag);
        if (job && Math.max(event.total, event.loaded) > maxSpeculativeBytes) {
          cooldown = performance.now() + 30000;
          job.cancel();
          return;
        }
        if (xhr.responseURL && new URL(xhr.responseURL).origin === location.origin &&
            /^(HIT|COALESCED)$/.test(xhr.getResponseHeader('X-Media-Cache'))) return;
        transferred += Math.max(0, event.loaded - counted);
        counted = event.loaded;
      }
      xhr.addEventListener('progress', progress);
      xhr.addEventListener('load', progress);
    }

    function speed() {
      const at = performance.now();
      samples.push({ at, bytes: transferred });
      while (samples.length > 2 && samples[1].at <= at - 4000) samples.shift();
      return (transferred - samples[0].bytes) * 1000 / Math.max(1, at - samples[0].at);
    }

    function eligible(frag) {
      if (!frag || frag.type !== 'main' || !Number.isFinite(frag.sn) || frag.gap ||
          frag.encrypted || frag.byteRange?.length || !(frag.duration > 0)) return false;
      try {
        const url = new URL(frag.url, location.href);
        return url.origin === location.origin && url.pathname === '/api/proxy' && url.searchParams.has('url');
      } catch { return false; }
    }

    function preload(frag, config) {
      const loader = new Loader(engine.config);
      const context = { type: 'media-fragment', frag, part: null, url: frag.url, responseType: 'arraybuffer', headers: segmentHeaders() };
      let resolve;
      const promise = new Promise(done => { resolve = done; });
      const job = { promise, url: context.url, cancel() {
        if (pending.get(frag) === job) pending.delete(frag);
        loader.destroy();
        resolve(null);
      } };
      const failed = () => {
        // Back off on an unreliable or rate-limited origin. Only the foreground
        // loader reports errors and performs the player's regular retry policy.
        cooldown = performance.now() + 20000;
        job.cancel();
      };
      pending.set(frag, job);
      loader.load(context, { ...config }, {
        onSuccess(response, stats, _, network) {
          if (!response.data?.byteLength || (pending.has(frag) && response.data.byteLength > maxSpeculativeBytes)) return failed();
          resolve({ response, stats, network });
        },
        onError: failed, onTimeout: failed, onAbort: failed,
      });
    }

    function plan(index, config) {
      if (closed || performance.now() < cooldown) return;
      for (const [frag, job] of pending) {
        if (frag !== fragments[index + 1] && frag !== fragments[index + 2]) job.cancel();
      }
      for (let i = index + 1; i <= index + 2; i++) {
        const next = fragments[i];
        if (!eligible(next) || next.cc !== fragments[index].cc || next.duration * bytesPerSecond > maxSpeculativeBytes) break;
        if (!pending.has(next)) preload(next, config);
      }
    }

    class VodLoader extends Loader {
      load(context, config, callbacks) {
        const frag = context.frag;
        const index = frag.sn - fragments[0]?.sn;
        if (closed || live || context.part || context.rangeEnd ||
            !eligible(frag) || Object.keys(context.headers || {}).length) {
          return super.load(context, config, callbacks);
        }
        context.headers = segmentHeaders();
        const job = pending.get(frag);
        if (!job || job.url !== context.url || fragments[index] !== frag) {
          // First request or a jump. Give it the full connection until it finishes.
          cancelAhead();
          return super.load(context, config, {
            ...callbacks,
            onSuccess: (...args) => {
              // Hls.js can start fragment zero before it emits LEVEL_LOADED.
              const current = frag.sn - fragments[0]?.sn;
              if (fragments[current] === frag) plan(current, config);
              callbacks.onSuccess(...args);
            },
          });
        }
        pending.delete(frag);
        this.context = context;
        this.adopted = { job, callbacks };
        plan(index, config);
        job.promise.then(result => {
          if (!this.adopted || closed) return;
          this.adopted = null;
          if (!result) return super.load(context, config, callbacks);
          const { response, stats, network } = result;
          Object.assign(this.stats, stats, { retry: this.stats.retry });
          callbacks.onProgress?.(this.stats, context, response.data, network);
          callbacks.onSuccess(response, this.stats, context, network);
        });
      }
      abort() {
        if (!this.adopted) return super.abort();
        const { job, callbacks } = this.adopted;
        this.adopted = null;
        job.cancel();
        this.stats.aborted = true;
        callbacks.onAbort?.(this.stats, this.context, null);
      }
      destroy() {
        this.adopted?.job.cancel();
        this.adopted = null;
        super.destroy();
      }
    }

    return {
      config: { fLoader: VodLoader, xhrSetup: monitor },
      setLevel, loaded, speed, cancelAhead,
      destroy() { closed = true; cancelAhead(); fragments = []; engine = null; },
    };
  }
  window.MobileTVHlsBuffer = { create };
})();
