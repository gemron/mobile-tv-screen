const { cleanHeaders, webUrl } = require('../format');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36';

function publicSite(name, adapter, home, methods) {
  return {
    describe(raw, base) {
      if (raw.api !== 'csp_' + name && raw.api !== 'csp_' + name + 'Guard') return null;
      const api = webUrl(raw.ext?.siteUrl || home, base);
      return { adapter, api, supported: true, implementation: 'node-' + adapter,
        headers: cleanHeaders({ 'user-agent': UA, referer: api, ...raw.header, ...raw.headers }) };
    },
    ...methods,
  };
}

module.exports = { publicSite };
