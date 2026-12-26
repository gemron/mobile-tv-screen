const { resource } = require('./http');
const { webUrl } = require('./format');

// Keep a successful transport choice per site and origin for a short browsing session.
// An aborted request must never start a second load or replace an explicit access error.
const viaBrowser = new WeakMap();
function transient(error) {
  return ['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ABORT_ERR', 'UND_ERR_SOCKET', 'UPSTREAM_PROTOCOL_ERROR'].includes(error?.code || error?.cause?.code) ||
    error?.name === 'TimeoutError' || error?.name === 'AbortError' || /socket hang up|upstream.*timed out|HTTP (?:502|503|504|522)\b/i.test(error?.message || '');
}

async function websiteResource(site, address, { headers = site.headers, signal, timeout = 4500, limit = 4 * 1024 * 1024, rawDocument = false, htmlReady } = {}) {
  signal?.throwIfAborted();
  const url = webUrl(address, site.api);
  const origin = new URL(url).origin;
  const direct = () => resource(url, { headers, signal, timeout, limit });
  if (!site.browser?.run) return direct();

  const render = async () => {
    const options = { signal, timeout: 14000, rawDocument, htmlReady };
    if (site.fixedUserAgent && headers?.['user-agent']) options.headers = { 'user-agent': headers['user-agent'] };
    const result = await site.browser.run(url, options);
    signal?.throwIfAborted();
    if (!/^https?:\/\//i.test(result.url || '') || !result.text) throw new Error('站点连接中断，请稍后刷新');
    if (Buffer.byteLength(result.text) > limit) throw new Error('站点页面超过大小限制');
    if (rawDocument && result.url !== url) throw new Error('站点数据接口地址已变化');
    viaBrowser.set(site, { origin, expires: Date.now() + 120000 });
    return result;
  };
  const preferred = viaBrowser.get(site);
  if (preferred?.origin === origin && preferred.expires > Date.now()) {
    try { return await render(); }
    catch (error) {
      signal?.throwIfAborted();
      if (error.status === 428 || error.status === 403 || error.upstreamStatus) throw error;
      viaBrowser.delete(site);
      return direct();
    }
  }
  try { return await direct(); }
  catch (error) {
    signal?.throwIfAborted();
    if (error.status || !transient(error)) throw error;
    return render();
  }
}
module.exports = { websiteResource, transient };
