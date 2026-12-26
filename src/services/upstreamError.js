const { AsyncLocalStorage } = require('node:async_hooks');

function domainOf(address) {
  try {
    const url = new URL(address);
    return /^https?:$/.test(url.protocol) ? url.hostname : '';
  } catch { return ''; }
}

// A provider can follow redirects while resolving a playable URL, well before
// the player requests its manifest. Keep each search source / resolution isolated.
const activeRedirects = new AsyncLocalStorage();
const traces = new WeakMap();

function recordRedirect(address, target, status) {
  const hops = activeRedirects.getStore();
  if (!hops || hops.length >= 8) return;
  const from = domainOf(address), to = domainOf(target);
  if (!from || !to || from === to || from.length > 253 || to.length > 253) return;
  if (!hops.some(hop => hop.from === from && hop.to === to && hop.status === status)) {
    hops.push({ from, to, status });
  }
}

// Keep the trace with cached detail objects without changing their serialized
// shape, or including any URLs, request parameters, or credentials.
function redirectsOf(value) { return traces.get(value) || []; }

async function traceRedirects(run) {
  const hops = [];
  try {
    const value = await activeRedirects.run(hops, run);
    if (hops.length && value && typeof value === 'object') traces.set(value, hops.slice());
    return value;
  } catch (error) {
    if (hops.length && error instanceof Error && error.name !== 'AbortError') traces.set(error, hops.slice());
    throw error;
  }
}

// Only include a short, printable description in diagnostics. URLs, cookies and
// signed request parameters may be echoed back by a CDN or a source adapter.
function cleanMessage(value) {
  return String(value || '').slice(0, 2048)
    .replace(/(?:https?:)?\/\/\S+|https?%3a%2f%2f\S+/gi, '[URL]')
    .replace(/(?:cookie|authorization|bearer|set-cookie)["']?\s*[:= ]\s*.*/gi, '[已隐藏]')
    .replace(/\S*[?&][\w.-]+=\S+|[\w.-]+=[^\s,;]+/g, '[已隐藏]')
    .replace(/["']?(?:token|sign(?:ature)?|secret|password|api[_-]?key|sessionid)["']?\s*:\s*\S+/gi, '[已隐藏]')
    .replace(/[\w+/-]{40,}/g, '[已隐藏]')
    .replace(/[\s\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim().slice(0, 240);
}

function responseReason(body) {
  let text = String(body || '').slice(0, 16384).trim();
  if (!text || /[\x00-\x08\ufffd]/.test(text)) return '';
  if (/^[{\[]/.test(text)) {
    try {
      const data = JSON.parse(text);
      text = [data.message, data.msg, data.error?.message, data.error, data.detail]
        .find(value => typeof value === 'string') || '';
    } catch { return ''; }
  }
  text = text.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  if (/the source ip is forbidden/i.test(text)) return '源站拒绝了当前出口 IP（the source ip is forbidden）';
  if (/the access control configuration prevents your request/i.test(text)) return '源站的访问控制规则拒绝了请求';
  if (/<[a-z!]/i.test(text)) {
    const summary = /<(?:h1|pre)\b[^>]*>([^<]{1,240})</i.exec(text) || /<title\b[^>]*>([^<]{1,240})</i.exec(text);
    text = summary?.[1] || '';
  }
  if (text.length > 512 || /[\r\n]/.test(text.trim())) return '';
  return cleanMessage(text.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[IP]'));
}

function withUpstream(error, address, status, body) {
  // A timeout signal may be shared by several parallel requests.
  if (error.name === 'AbortError' && error.cause?.name === 'TimeoutError') error = error.cause;
  if (error.name === 'AbortError') return error;
  if (error.name === 'TimeoutError') error = new DOMException('请求超时', 'TimeoutError');
  error.domain ||= domainOf(address);
  if (status >= 400) {
    error.httpStatus = status;
    error.reason = responseReason(body);
  }
  return error;
}

function sourceError(error, fallbackUrl) {
  const redirects = traces.get(error) || redirectsOf(error.cause);
  const domain = error.domain || domainOf(error.verifyUrl) || redirects.at(-1)?.to || domainOf(fallbackUrl);
  const status = error.httpStatus || error.upstreamStatus;
  let message = cleanMessage(error.message) || '片源请求失败';
  if (error.name === 'TimeoutError') message = '片源请求超时';
  if (status && !message.includes('HTTP ' + status)) message += ' · HTTP ' + status;
  const reason = error.reason || (typeof error.cause?.code === 'string' && error.cause.code) || (error.code === 'ETIMEDOUT' && '连接超时');
  if (reason && !message.includes(reason)) message += ' · ' + cleanMessage(reason);
  return { error: message, ...(domain ? { domain } : {}), ...(redirects.length ? { redirects } : {}) };
}

module.exports = { domainOf, cleanMessage, responseReason, withUpstream, sourceError, traceRedirects, recordRedirect, redirectsOf };
