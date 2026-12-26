// A match can publish several wrappers for the same stream or CDN. Give different hosts
// a chance before spending the probe budget on a second stream from one host.
function probeOrder(episodes) {
  const first = [], rest = [], hosts = new Set(), links = new Set();
  for (const episode of episodes) {
    try {
      const url = new URL(episode.id);
      const media = new URL(url.searchParams.get('url') || url.href, url);
      if (!/^https?:$/.test(media.protocol) || links.has(media.href)) continue;
      links.add(media.href);
      (hosts.has(media.host) ? rest : first).push(episode);
      hosts.add(media.host);
    } catch { /* Keep malformed items out of background probes. */ }
  }
  return [...first, ...rest].slice(0, 6);
}

// Probe only a small number of the published lines. Cancel the other request as soon as a line works.
async function firstWorking(candidates, check, signal) {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const deadline = AbortSignal.any([controller.signal, AbortSignal.timeout(14500), ...(signal ? [signal] : [])]);
  const queue = candidates.slice(0, 6);
  let verify;
  const worker = async () => {
    while (queue.length) {
      deadline.throwIfAborted();
      const item = queue.shift();
      const request = AbortSignal.any([deadline, AbortSignal.timeout(5500)]);
      try {
        const result = await check(item, request);
        request.throwIfAborted();
        if (result?.url) return result;
      } catch (error) {
        if (error.status === 428 || error.status === 403) verify ||= error;
      }
    }
    throw new Error('暂无可用的自动线路');
  };
  try {
    return await Promise.any([worker(), worker()]);
  } catch {
    signal?.throwIfAborted();
    if (verify) throw verify;
    throw new Error('自动选线未找到可播放的信号，请手动选择其他线路或刷新赛程');
  } finally {
    controller.abort();
  }
}

module.exports = { firstWorking, probeOrder };
