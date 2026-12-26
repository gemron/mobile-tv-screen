const { createGunzip, createBrotliDecompress, createInflate } = require('zlib');
const { openUpstreamStream } = require('../services/proxy');
const { webUrl, MAX_DOCUMENT, cleanHeaders } = require('./format');
const { assertSourceResponse } = require('./source-access');
const { withUpstream, recordRedirect } = require('../services/upstreamError');

async function resource(address, { headers = {}, signal, limit = MAX_DOCUMENT, timeout = 20000, maxRedirects = 5 } = {}) {
  const url = webUrl(address);
  const deadline = AbortSignal.timeout(timeout);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const requestHeaders = { 'user-agent': 'okhttp/4.12.0', accept: '*/*', 'accept-encoding': 'identity', ...cleanHeaders(headers) };
  const { upRes, finalUrl } = await openUpstreamStream(url, requestHeaders, maxRedirects, combined);
  const failed = upRes.statusCode < 200 || upRes.statusCode >= 300;
  const maximum = failed ? Math.min(limit, 16384) : limit;
  const encoding = String(upRes.headers['content-encoding'] || '').toLowerCase();
  let stream = upRes;
  if (encoding === 'gzip') stream = upRes.pipe(createGunzip());
  else if (encoding === 'br') stream = upRes.pipe(createBrotliDecompress());
  else if (encoding === 'deflate') stream = upRes.pipe(createInflate());
  if (stream !== upRes) upRes.once('error', error => stream.destroy(error));
  const chunks = []; let size = 0;
  const failureTimer = failed ? setTimeout(() => stream.destroy(new Error('Error response body timed out')), 1000) : null;
  try {
    try {
      for await (const chunk of stream) {
        if (size + chunk.length > maximum) {
          if (!failed) throw new Error(`远端响应超过 ${Math.round(limit / 1024 / 1024)} MiB 限制`);
          chunks.push(Buffer.from(chunk.subarray(0, maximum - size))); size = maximum; break;
        }
        size += chunk.length;
        chunks.push(Buffer.from(chunk));
      }
    } catch (error) { if (!failed || combined.aborted) throw withUpstream(error, finalUrl || url); }
    const body = Buffer.concat(chunks);
    let text;
    const charset = /charset\s*=\s*["']?([^;\s"']+)/i.exec(String(upRes.headers['content-type'] || ''))?.[1] || 'utf-8';
    try { text = new TextDecoder(charset).decode(body); } catch { text = body.toString('utf8'); }
    if (failed || /text\/html|text\/plain/i.test(String(upRes.headers['content-type'] || ''))) {
      assertSourceResponse(text, { status: upRes.statusCode, headers: upRes.headers, url: finalUrl || url });
    }
    return { body, text, url: finalUrl, headers: upRes.headers };
  } finally { clearTimeout(failureTimer); if (stream !== upRes) stream.destroy(); upRes.destroy(); }
}

module.exports = { resource };

async function postResource(address, body, { headers = {}, signal, timeout = 20000, contentType = 'application/json', sameOriginRedirect = false } = {}) {
  const combined = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
  const requestHeaders = cleanHeaders(headers);
  const multipart = body instanceof FormData;
  if (multipart) delete requestHeaders['content-type']; else requestHeaders['content-type'] = contentType;
  const response = await fetch(webUrl(address), { method: 'POST', headers: requestHeaders, body: multipart || typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body), signal: combined, redirect: sameOriginRedirect ? 'manual' : 'error' })
    .catch(error => { throw withUpstream(error, address); });
  // Some search forms redirect to a results page. Never replay a POST or send its headers to another origin.
  if (sameOriginRedirect && [302, 303].includes(response.status) && response.headers.has('location')) {
    await response.body?.cancel();
    const target = webUrl(response.headers.get('location'), response.url);
    recordRedirect(address, target, response.status);
    if (new URL(target).origin !== new URL(response.url).origin) throw withUpstream(new Error('搜索结果跳转到其他站点，已停止请求'), response.url);
    delete requestHeaders['content-type'];
    return resource(target, { headers: requestHeaders, signal: combined, maxRedirects: 0 });
  }
  if (!response.ok) {
    let errorText = '';
    try {
      const reader = response.body?.getReader?.();
      if (reader) {
        const parts = []; let total = 0;
        while (total < 16384) {
          const { done, value } = await reader.read();
          if (done || !value) break;
          parts.push(Buffer.from(value.subarray(0, 16384 - total)));
          total += value.length;
        }
        reader.cancel().catch(() => {});
        errorText = Buffer.concat(parts).toString('utf8');
      }
    } catch {}
    assertSourceResponse(errorText, { status: response.status, headers: Object.fromEntries(response.headers), url: response.url || address });
  }
  const chunks = []; let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_DOCUMENT) throw new Error('解析接口响应超过大小限制');
    chunks.push(chunk);
  }
  const buffer = Buffer.concat(chunks);
  return { body: buffer, text: buffer.toString('utf8'), url: response.url, headers: Object.fromEntries(response.headers) };
}
module.exports.postResource = postResource;
module.exports.postJson = async (url, body, options) => JSON.parse((await postResource(url, body, options)).text);
