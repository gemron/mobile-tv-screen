const { resource } = require('./http');

// Some subscriptions embed a public GitHub file in a mirror URL. Only these
// literal patterns identify the original file. Never forward private headers.
function githubFile(address) {
  const match = /^https:\/\/(?:git\.yylx\.win\/|gh\.927223\.xyz\/https:\/\/)raw\.githubusercontent\.com\/(([\w.-]+\/[\w.-]+)\/(?:refs\/heads\/)?(main|master)\/([\w./-]+\.(?:json|m3u8?|txt)))$/i.exec(address);
  if (!match || match[1].split('/').some(part => !part || part === '.' || part === '..')) return null;
  const [, file, repo, ref, path] = match;
  return {
    raw: 'https://raw.githubusercontent.com/' + file,
    api: 'https://api.github.com/repos/' + repo + '/contents/' + path + '?ref=' + ref,
  };
}

async function subscriptionResource(address, options = {}, fetchResource = resource) {
  const file = githubFile(address);
  if (!file) return fetchResource(address, options);
  const { signal, timeout = 20000, limit } = options;
  const deadline = Date.now() + timeout;
  for (const url of [address, file.raw]) {
    try {
      const headers = url === address ? options.headers : undefined;
      return await fetchResource(url, { signal, limit, headers, timeout: Math.min(deadline - Date.now(), 2200) });
    } catch (error) {
      if (signal?.aborted || Date.now() >= deadline || error.status === 428 || error.code === 'SOURCE_REGION_BLOCKED') throw error;
    }
  }
  const headers = { accept: 'application/vnd.github.raw+json' };
  const response = await fetchResource(file.api, { signal, limit, headers, timeout: deadline - Date.now() });
  // Resolve relative playlist items against the file, not the REST endpoint.
  return { ...response, url: file.raw };
}

module.exports = { subscriptionResource };
