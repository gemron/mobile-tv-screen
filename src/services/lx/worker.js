'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { parentPort, workerData } = require('node:worker_threads');
const { createHash, createCipheriv, randomBytes } = require('node:crypto');
const { newQuickJSWASMModuleFromVariant } = require('quickjs-emscripten-core');
const variant = require('@jitl/quickjs-wasmfile-release-sync').default;

const bootstrap = fs.readFileSync(path.join(__dirname, 'guest.js'), 'utf8');
const timers = new Map();
let runtime, ctx, dispatch, remaining = 2000, deadline, jobs = 0, calls = 0, traffic = 0, finished = false;
const send = data => parentPort.postMessage(data);
function fail() {
  if (!finished) {
    finished = true;
    send({ type: 'failed', reason: '脚本运行失败或超出限制' });
  }
}

function helper(op, input, enc) {
  if (op === 'random') return Array.from(randomBytes(Math.max(0, Math.min(4096, input))));
  if (op === 'url') {
    const url = new URL(input, enc || undefined);
    return { href: url.href, hostname: url.hostname, host: url.host, origin: url.origin, protocol: url.protocol,
      pathname: url.pathname, port: url.port, search: url.search, hash: url.hash, params: Array.from(url.searchParams) };
  }
  if (typeof input !== 'string' && !Array.isArray(input)) throw new Error();
  if (input.length > 128 * 1024) throw new Error();
  if (op === 'aes') {
    const [mode, key, iv] = enc;
    if (!/^aes-(?:128|192|256)-(?:ecb|cbc)$/.test(mode)) throw new Error();
    const cipher = createCipheriv(mode, Buffer.from(key), mode.endsWith('-ecb') ? null : Buffer.from(iv));
    return Array.from(Buffer.concat([cipher.update(Buffer.from(input)), cipher.final()]));
  }
  if (enc != null && !Buffer.isEncoding(enc)) throw new Error();
  if (op === 'md5') return createHash('md5').update(Buffer.from(input)).digest('hex');
  if (op === 'buffer') return Array.from(Buffer.from(input, enc || 'utf8'));
  if (op === 'toString') return Buffer.from(input).toString(enc || 'utf8');
  if (op === 'encode64') return Buffer.from(input, 'latin1').toString('base64');
  if (op === 'decode64') return Buffer.from(input, 'base64').toString('latin1');
  throw new Error();
}

function receive(raw) {
  if (finished || ++calls > 512 || raw.length > 384 * 1024 || (traffic += raw.length) > 2 * 1024 * 1024) throw new Error();
  const [op, value, a, b] = JSON.parse(raw);
  switch (op) {
    case 'ready': send({ type: 'ready', sources: value }); break;
    case 'result': finished = true; send({ type: 'result', value }); break;
    case 'failed': finished = true; send({ type: 'failed', reason: value }); break;
    case 'request': send({ type: 'request', id: value, url: a, options: b }); break;
    case 'timer': {
      if (timers.size >= 48) throw new Error();
      const timer = setTimeout(() => { timers.delete(value); deliver({ id: value }); }, Math.min(Math.max(1, a), 30000));
      timers.set(value, timer);
      break;
    }
    case 'cancel':
      if (timers.has(value)) {
        clearTimeout(timers.get(value));
        timers.delete(value);
      } else send({ type: 'cancel', id: value });
      break;
    default: return helper(op, value, a);
  }
}

// Only primitive strings cross the boundary. Neither throwing guest objects nor
// getters are unwrapped in the host. Limit each synchronous turn and all jobs.
function unwrap(result) {
  if (result.error) { result.error.dispose(); throw new Error(); }
  return result.value;
}
function turn(run) {
  if (finished) return;
  const start = Date.now();
  deadline = start + Math.min(remaining, 1300);
  try {
    run();
    while (!finished && runtime.hasPendingJob()) {
      if (Date.now() >= deadline || jobs >= 4096) throw new Error();
      jobs += unwrap(runtime.executePendingJobs(32));
    }
    remaining -= Date.now() - start;
    if (remaining < 0) throw new Error();
  } catch { fail(); }
}
function deliver(event) {
  turn(() => {
    const data = ctx.newString(JSON.stringify(event));
    try { unwrap(ctx.callFunction(dispatch, ctx.undefined, data)).dispose(); }
    finally { data.dispose(); }
  });
}

async function run() {
  const QuickJS = await newQuickJSWASMModuleFromVariant(variant);
  runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(40 * 1024 * 1024);
  runtime.setMaxStackSize(768 * 1024);
  runtime.setInterruptHandler(() => Date.now() >= deadline);
  ctx = runtime.newContext();
  const define = (key, value) => {
    ctx.setProp(ctx.global, key, value);
    value.dispose();
  };
  define('__lxInfo', ctx.newString(JSON.stringify(workerData.meta)));
  define('__lxScript', ctx.newString(workerData.script));
  define('__lxBridge', ctx.newFunction('lxBridge', arg => {
    try {
      if (ctx.typeof(arg) !== 'string') throw new Error();
      return ctx.newString(JSON.stringify({ value: receive(ctx.getString(arg)) }));
    } catch { return ctx.newString('{"error":"无效的音源请求"}'); }
  }));
  parentPort.on('message', deliver);
  turn(() => {
    dispatch = unwrap(ctx.evalCode(bootstrap, 'lx-api.js', { type: 'global' }));
    unwrap(ctx.evalCode('delete globalThis.__lxInfo; delete globalThis.__lxScript; delete globalThis.__lxBridge;', 'clear.js')).dispose();
    unwrap(ctx.evalCode('(function(){\n' + workerData.script + '\n}).call(globalThis)', 'source.js', { type: 'global' })).dispose();
  });
}

// A worker owns exactly one WASM instance. The parent terminates it (including
// unresolved promises and guest timers) on success, cancellation, or timeout.
run().catch(fail);
