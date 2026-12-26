'use strict';

const { Worker } = require('node:worker_threads');
const { join } = require('node:path');

const platforms = { wy: '网易云音乐', tx: 'QQ 音乐', kg: '酷狗音乐', kw: '酷我音乐', mg: '咪咕音乐', qs: '汽水音乐' };
const qualities = ['flac24bit', 'flac', '320k', '128k'];
const fail = message => Object.assign(new Error(message), { status: 502 });
let workers = 0;

function capabilities(sources) {
  const result = {};
  for (const key of Object.keys(platforms)) {
    const entry = sources?.[key];
    if (!Array.isArray(entry?.actions) || !entry.actions.includes('musicUrl')) continue;
    const supported = qualities.filter(q => entry.qualitys?.includes?.(q));
    if (supported.length) result[key] = { qualities: supported, search: entry.actions.includes('search') };
  }
  if (!Object.keys(result).length) throw fail('此脚本未声明可用的音乐平台');
  return result;
}
function metadata(script) {
  const header = script.slice(0, 2048);
  return Object.fromEntries(['name', 'description', 'version', 'author', 'homepage'].map(field =>
    [field, header.match(new RegExp('@' + field + '[ \\t]+([^\\r\\n]+)'))?.[1].trim().slice(0, 350) || '']));
}

// Scripts are supplied only by the hash-checked catalogue. There is no HTTP
// endpoint that accepts script text, arbitrary modules, or custom host code.
function runScript(script, event, { signal, timeout = 8500, request } = {}) {
  signal?.throwIfAborted();
  if (typeof script !== 'string' || !script.trim() || Buffer.byteLength(script) > 1024 * 1024) throw fail('音源脚本为空或超过 1 MiB');
  if (workers >= 8) throw fail('正在处理其他音源请求，请稍后重试');
  return new Promise((resolve, reject) => {
    const worker = new Worker(join(__dirname, 'worker.js'), {
      workerData: { script, meta: metadata(script) }, env: {}, execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 8, stackSizeMb: 4 },
    });
    workers++;
    const pending = new Map();
    let done = false, started = false, count = 0, received = 0, throttled = false;
    const abort = () => finish(signal.reason);
    const timer = setTimeout(() => finish(fail(throttled ? '音源请求频繁，请稍后重试' : '音源响应超时')), timeout);
    function finish(error, value) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      for (const controller of pending.values()) controller.abort();
      pending.clear();
      worker.terminate().catch(() => {});
      if (error) reject(error);
      else resolve(value);
    }
    async function network({ id, url, options }) {
      if (!Number.isSafeInteger(id) || pending.has(id) || ++count > 32 || pending.size >= 8 || !request) {
        worker.postMessage({ id, error: '请求不可用' });
        return;
      }
      const controller = new AbortController();
      pending.set(id, controller);
      try {
        const response = await request(url, options, controller.signal);
        if (done || controller.signal.aborted) return;
        if (response.statusCode === 429) {
          throttled = true;
          if (!started && pending.size === 1) return finish(fail('音源请求频繁，请稍后重试'));
        }
        received += Buffer.byteLength(JSON.stringify(response));
        if (received > 4 * 1024 * 1024) return finish(fail('音源响应超过限制'));
        worker.postMessage({ id, response });
      } catch {
        if (!done && !controller.signal.aborted) worker.postMessage({ id, error: '音源请求失败' });
      } finally { pending.delete(id); }
    }
    worker.on('message', message => {
      if (done) return;
      try {
        switch (message.type) {
          case 'request': network(message).catch(() => finish(fail('音源请求异常'))); break;
          case 'cancel': pending.get(message.id)?.abort(); break;
          case 'ready': {
            if (started) return;
            const supported = capabilities(message.sources);
            if (!event) return finish(null, supported);
            const platform = supported[event.source];
            const ok = event.action === 'musicUrl' ? platform?.qualities.includes(event.info.type) : event.action === 'search' && platform?.search;
            if (!ok) return finish(fail('此音源不支持所选平台或音质'));
            started = true;
            worker.postMessage({ start: event });
            break;
          }
          case 'result':
            if (started) finish(null, message.value);
            break;
          case 'failed': {
            // Scripts can put signed links and service tokens in their errors.
            const reason = typeof message.reason === 'string' ? message.reason : '';
            finish(fail(/超时|timed? ?out/i.test(reason) ? '音源响应超时' :
              /运行失败/.test(reason) ? '脚本初始化或运行失败' :
              /限流|频繁|429/.test(reason) ? '音源请求频繁，请稍后重试' : '音源未能解析这首歌'));
            break;
          }
        }
      } catch (error) { finish(error); }
    });
    worker.on('error', () => finish(fail('音源运行环境不可用')));
    worker.once('exit', () => {
      workers--;
      if (!done) finish(fail('音源已停止'));
    });
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  });
}

module.exports = { runScript, capabilities, platforms, qualities };
