// Evaluated inside QuickJS only. The host exchanges bounded JSON messages with
// this context. No Node, browser, filesystem, socket or application objects enter it.
(function (bridge, script, meta) {
  'use strict';
  const callbacks = new Map();
  let id = 0, requestHandler, initialized, ready = false, started = false;
  const names = { inited: 'inited', request: 'request', updateAlert: 'updateAlert' };
  const call = (op, ...values) => {
    const result = JSON.parse(bridge(JSON.stringify([op, ...values])));
    if (result.error) throw new Error(result.error);
    return result.value;
  };
  const convert = data => typeof data === 'string' ? data : Array.from(data || []);
  const buffer = {
    from: (input, enc) => new Uint8Array(call('buffer', convert(input), enc)),
    bufToString: (data, enc) => call('toString', convert(data), enc),
  };

  function enqueue(op, args, callback) {
    const key = ++id;
    callbacks.set(key, callback);
    try { call(op, key, ...args); }
    catch (error) { callbacks.delete(key); throw error; }
    return key;
  }
  function cancel(key) {
    if (callbacks.delete(key)) call('cancel', key);
  }
  function request(url, options, callback) {
    if (typeof options === 'function') { callback = options; options = {}; }
    const key = enqueue('request', [String(url), options || {}], (err, response) => {
      if (typeof callback === 'function') callback(err, response, response?.body);
    });
    return () => cancel(key);
  }
  function notify() {
    if (!ready && initialized && requestHandler) {
      ready = true;
      call('ready', initialized);
    }
  }
  globalThis.lx = {
    env: 'desktop', version: '2.0.0', EVENT_NAMES: names,
    currentScriptInfo: { ...JSON.parse(meta), rawScript: script },
    on(name, handler) {
      if (name === names.request && typeof handler === 'function') requestHandler = handler;
      notify();
    },
    send(name, value) {
      if (name === names.inited && !initialized) {
        if (!value || value.status === false) throw new Error('音源初始化失败');
        initialized = value.sources;
        notify();
      }
      // Source-provided update links and UI requests have no host permissions.
      return Promise.resolve();
    },
    request,
    utils: { buffer, crypto: {
      md5: value => call('md5', convert(value)),
      aesEncrypt: (data, mode, key, iv) => new Uint8Array(call('aes', convert(data), [mode, convert(key), convert(iv || '')])),
      randomBytes: length => new Uint8Array(call('random', Number(length))),
    } },
  };
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (typeof fn !== 'function') throw new TypeError('计时器需要回调函数');
    return enqueue('timer', [Number(ms) || 0], () => fn(...args));
  };
  globalThis.clearTimeout = cancel;
  globalThis.atob = data => call('decode64', String(data));
  globalThis.btoa = data => call('encode64', String(data));
  globalThis.console = { log() {}, debug() {}, info() {}, warn() {}, error() {}, time() {}, timeEnd() {}, group() {}, groupEnd() {} };

  // Some providers inspect the hostname or split query parameters on a resolved URL.
  globalThis.URL = class URL {
    constructor(value, base) {
      const parts = call('url', String(value), base == null ? null : String(base));
      const entries = parts.params;
      delete parts.params;
      Object.assign(this, parts);
      this.searchParams = {
        get: key => entries.find(item => item[0] === key)?.[1] ?? null,
        has: key => entries.some(item => item[0] === key),
        entries: () => entries.values(),
      };
    }
    toString() { return this.href; }
  };

  return serialized => {
    const event = JSON.parse(serialized);
    if (event.start && ready && !started) {
      started = true;
      Promise.resolve().then(() => requestHandler(event.start)).then(
        result => call('result', result),
        error => call('failed', String(error?.message || error || '音源没有返回数据').slice(0, 160))
      );
    } else if (event.id) {
      const handler = callbacks.get(event.id);
      callbacks.delete(event.id);
      if (handler) handler(event.error ? new Error(event.error) : null, event.response);
    }
  };
})(__lxBridge, __lxScript, __lxInfo)
