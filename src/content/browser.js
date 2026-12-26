// Dedicated Chromium profile for source verification and JavaScript players.
// Uses the browser's renderer sandbox; never evaluates source scripts in Node.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { randomUUID } = require('crypto');
const WebSocket = require('ws');
const { setTimeout: delay } = require('timers/promises');
const { webUrl, cleanHeaders } = require('./format');
const { assertRegionAccess, assertSourceAccess, assertSourceResponse } = require('./source-access');
const { AsyncLocalStorage } = require('node:async_hooks');
const { recordRedirect } = require('../services/upstreamError');

const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SAVED_SESSIONS = 200;

// Source pages use an isolated Chromium profile, independent of the system's
// default browser. An explicit executable still takes precedence.
function browserCandidates(platform = process.platform, env = process.env) {
  const paths = [env.MOBILETV_BROWSER_PATH];
  if (platform === 'win32') {
    const roots = [env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', env.ProgramFiles || 'C:\\Program Files', env.LOCALAPPDATA]
      .filter(root => root && path.win32.isAbsolute(root));
    for (const browser of ['Microsoft\\Edge\\Application\\msedge.exe', 'Google\\Chrome\\Application\\chrome.exe']) {
      for (const root of roots) paths.push(path.win32.join(root, browser));
    }
  } else if (platform === 'darwin') {
    const roots = ['/Applications'];
    if (env.HOME && path.posix.isAbsolute(env.HOME)) roots.push(path.posix.join(env.HOME, 'Applications'));
    for (const root of roots) {
      for (const name of ['Google Chrome', 'Microsoft Edge', 'Chromium']) {
        paths.push(path.posix.join(root, name + '.app', 'Contents', 'MacOS', name));
      }
    }
  } else {
    paths.push('/usr/bin/chromium', '/usr/bin/google-chrome', '/usr/bin/chromium-browser',
      '/usr/bin/google-chrome-stable', '/usr/bin/microsoft-edge', '/snap/bin/chromium');
  }
  return [...new Set(paths.filter(Boolean))];
}

class SourceBrowser {
  constructor(dataDir) {
    this.profile = path.resolve(dataDir, 'source-browser');
    this.sessionsFile = path.resolve(dataDir, 'source-sessions.json');
    this.sessions = {};
    this.browserUserAgent = '';
    try {
      const stored = JSON.parse(fs.readFileSync(this.sessionsFile, 'utf8'));
      if (stored && typeof stored === 'object' && !Array.isArray(stored)) this.sessions = stored;
    } catch {}
    this.pending = new Map(); this.sequence = 0; this.queue = Promise.resolve(); this.closed = false; this.verifiedTabs = new Map();
  }
  persistSessions() {
    const entries = Object.entries(this.sessions)
      .filter(([, value]) => value && typeof value.cookie === 'string' && value.cookie && (!value.updatedAt || Date.now() - value.updatedAt < SESSION_TTL_MS))
      .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))
      .slice(0, MAX_SAVED_SESSIONS);
    this.sessions = Object.fromEntries(entries);
    try {
      fs.mkdirSync(path.dirname(this.sessionsFile), { recursive: true });
      fs.writeFileSync(this.sessionsFile + '.tmp', JSON.stringify(this.sessions), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(this.sessionsFile + '.tmp', this.sessionsFile);
    } catch {}
  }
  saveSession(url, cookie, userAgent = this.browserUserAgent) {
    if (!cookie) return;
    let host;
    try { host = new URL(url).hostname.toLowerCase(); } catch { return; }
    const existing = this.sessions[host];
    if (existing && existing.cookie === cookie && existing.userAgent === (userAgent || '') && Date.now() - (existing.updatedAt || 0) < 60000) return;
    this.sessions[host] = { cookie, userAgent: userAgent || existing?.userAgent || '', updatedAt: Date.now() };
    this.persistSessions();
  }
  clearSession(url) {
    let host;
    try { host = new URL(url).hostname.toLowerCase(); } catch { return; }
    if (this.sessions[host]) { delete this.sessions[host]; this.persistSessions(); }
  }
  async sessionFor(url) {
    let target;
    try { target = new URL(url); } catch { return null; }
    const host = target.hostname.toLowerCase();
    if (this.socket?.readyState === WebSocket.OPEN) {
      try {
        const cookie = await this.cookies(target.href);
        if (cookie) {
          this.saveSession(target.href, cookie, this.browserUserAgent);
          return { cookie, userAgent: this.browserUserAgent || this.sessions[host]?.userAgent || '' };
        }
      } catch {}
    }
    const saved = this.sessions[host];
    if (saved && saved.cookie && (!saved.updatedAt || Date.now() - saved.updatedAt < SESSION_TTL_MS)) {
      return { cookie: saved.cookie, userAgent: saved.userAgent || '' };
    }
    return null;
  }
  async start(visible = false) {
    if(this.closed)throw new Error('站点浏览器已关闭');
    if(this.starting)await this.starting;
    if (this.socket?.readyState === WebSocket.OPEN && (!visible || this.visible)) return;
    const starting=(async()=>{
      if(this.closed)throw new Error('站点浏览器已关闭');
      if(this.socket?.readyState!==WebSocket.OPEN)await this.reconnect();
      if(this.socket?.readyState===WebSocket.OPEN&&(!visible||this.visible))return;
      if(this.socket||this.child)await this.stop();
      await this.launch(visible);
    })();
    this.starting=starting;
    try { await starting; } finally { if(this.starting===starting)this.starting = null; }
  }
  async reconnect(endpoint){
    try{
      if(!endpoint){
        const file=path.join(this.profile,'DevToolsActivePort');if(fs.statSync(file).size>2048)return false;
        const [port,route]=fs.readFileSync(file,'utf8').trim().split(/\r?\n/);
        if(!/^\d{1,5}$/.test(port)||Number(port)<1||Number(port)>65535||!/^\/devtools\/browser\/[a-f\d-]+$/i.test(route||''))return false;
        endpoint='ws://127.0.0.1:'+port+route;
      }
      await this.connect(endpoint);return true;
    }catch{return false;}
  }
  async connect(endpoint){
    const socket=this.socket=new WebSocket(endpoint,{maxPayload:8*1024*1024,handshakeTimeout:2000});
    socket.on('message',raw=>{
      let msg;try{msg=JSON.parse(raw);}catch{return;}
      const pending=this.pending.get(msg.id);
      if(pending?.socket===socket){clearTimeout(pending.timer);this.pending.delete(msg.id);msg.error?pending.reject(new Error(pending.method+': '+msg.error.message)):pending.resolve(msg.result);}
      else if(this.socket===socket)this.events?.(msg);
    });
    socket.on('error',()=>{});
    socket.on('close',()=>{
      for(const [id,item]of this.pending)if(item.socket===socket){clearTimeout(item.timer);item.reject(new Error('站点浏览器连接已关闭，请重试'));this.pending.delete(id);}
      if(this.socket===socket){this.socket=null;this.visible=false;}
    });
    try{
      await new Promise((resolve,reject)=>{socket.once('open',resolve);socket.once('error',reject);});
      const version=await this.command('Browser.getVersion');
      this.visible=!/Headless/i.test(version.userAgent||'');
      if(version.userAgent)this.browserUserAgent=String(version.userAgent).replace(/HeadlessChrome\//gi,'Chrome/');
    }catch(error){if(this.socket===socket)this.socket=null;socket.terminate();throw error;}
  }
  async launch(visible) {
    if (this.closed) throw new Error('站点浏览器已关闭');
    const executable = browserCandidates().find(file => {
      try {
        fs.accessSync(file, fs.constants.X_OK);
        return fs.statSync(file).isFile();
      } catch { return false; }
    });
    if (!executable) throw new Error('此源需要浏览器解析，请安装 Edge、Chrome 或 Chromium，或设置 MOBILETV_BROWSER_PATH');
    fs.mkdirSync(this.profile,{recursive:true}); this.visible=visible;
    // Chromium resolves relative profile paths against its own installation,
    // which can surface an interactive error even during a headless launch.
    fs.accessSync(this.profile,fs.constants.R_OK|fs.constants.W_OK);
    const probe=path.join(this.profile,'.mobiletv-write-'+randomUUID());
    try{fs.writeFileSync(probe,'ok',{flag:'wx',mode:0o600});}catch{throw new Error('站点浏览器数据目录不可写，请在设置中选择可写的数据目录');}finally{try{fs.unlinkSync(probe);}catch{}}
    const args=['--no-first-run','--no-default-browser-check','--autoplay-policy=no-user-gesture-required','--remote-debugging-port=0','--user-data-dir='+this.profile,'about:blank'];
    if(!visible) args.unshift('--headless=new');
    const child=this.child=spawn(executable,args,{windowsHide:!visible,stdio:['ignore','ignore','pipe']});
    let output='',endpoint='',spawnError,exitedAt=0;
    child.once('error',error=>{spawnError=error;});child.once('exit',()=>{exitedAt=Date.now();});
    child.stderr.on('data',chunk=>{output=(output+chunk).slice(-12000);endpoint=/DevTools listening on (ws:\/\/\S+)/.exec(output)?.[1]||'';});
    const deadline=Date.now()+15000;
    while(Date.now()<deadline){
      if(this.closed)throw new Error('站点浏览器已关闭');
      // Edge can exit its launcher while the actual browser keeps running.
      // The profile endpoint, rather than the launcher PID, determines readiness.
      if(await this.reconnect(endpoint||undefined))return;
      if(spawnError)throw spawnError;
      if(exitedAt&&child.exitCode!==0&&Date.now()-exitedAt>1500)throw new Error('站点浏览器未能启动，请关闭该应用的站点浏览器窗口后重试');
      await delay(100);
    }
    if(child.exitCode===null)child.kill();throw new Error('站点浏览器启动超时，请重试');
  }
  command(method,params={},sessionId){return new Promise((resolve,reject)=>{const socket=this.socket;if(socket?.readyState!==WebSocket.OPEN){reject(new Error('站点浏览器未连接'));return;}const id=++this.sequence,timer=setTimeout(()=>{this.pending.delete(id);reject(new Error('站点浏览器请求超时'));},12000);this.pending.set(id,{resolve,reject,timer,method,socket});socket.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}));});}
  async cookies(url){if(this.socket?.readyState!==WebSocket.OPEN)return '';const result=await this.command('Storage.getCookies'),target=new URL(url),host=target.hostname;return (result.cookies||[]).filter(c=>{const domain=c.domain.replace(/^\./,''),path=c.path||'/';return (host===domain||(c.domain.startsWith('.')&&host.endsWith('.'+domain)))&&(!c.secure||target.protocol==='https:')&&(!c.expires||c.expires<0||c.expires>Date.now()/1000)&&(target.pathname===path||target.pathname.startsWith(path.endsWith('/')?path:path+'/'));}).map(c=>c.name+'='+c.value).join('; ');}
  async open(address){
    const url=webUrl(address),origin=new URL(url).origin;
    await this.start(true);
    let targetId='';
    try{
      const targets=await this.command('Target.getTargets');
      const existing=(targets.targetInfos||[]).find(t=>t.type==='page'&&t.url&&t.url.startsWith(origin+'/'));
      if(existing){
        targetId=existing.targetId;
        const {sessionId}=await this.command('Target.attachToTarget',{targetId,flatten:true});
        try{
          await this.command('Page.bringToFront',{},sessionId).catch(()=>{});
          if(existing.url.split('#')[0]!==url.split('#')[0])await this.command('Page.navigate',{url},sessionId);
        }finally{await this.command('Target.detachFromTarget',{sessionId}).catch(()=>{});}
      }
    }catch{}
    if(!targetId)({targetId}=await this.command('Target.createTarget',{url}));
    this.openedPage={url,origin,targetId};
    this.verifiedTabs.set(origin,targetId);
    return {opened:true};
  }
  samePageUrl(actual,expected){
    try{
      const a=new URL(actual),b=new URL(expected);
      if(a.origin!==b.origin)return false;
      const cleanPath=p=>p==='/index.html'||p==='/index.php'?'/':p;
      if(cleanPath(a.pathname)!==cleanPath(b.pathname))return false;
      const stripCf=u=>{const copy=new URL(u.href),p=copy.searchParams;for(const k of [...p.keys()])if(/^__cf_chl_/i.test(k))p.delete(k);p.sort();return p.toString();};
      return stripCf(a)===stripCf(b);
    }catch{return false;}
  }
  async findVisibleTab(origin){
    if(!this.visible||this.socket?.readyState!==WebSocket.OPEN)return '';
    const known=this.verifiedTabs.get(origin);
    try{
      const targets=await this.command('Target.getTargets');
      const pages=(targets.targetInfos||[]).filter(t=>t.type==='page');
      if(known&&pages.some(t=>t.targetId===known))return known;
      const match=pages.find(t=>{try{return new URL(t.url).origin===origin;}catch{return false;}});
      if(match){this.verifiedTabs.set(origin,match.targetId);return match.targetId;}
    }catch{}
    if(known)this.verifiedTabs.delete(origin);
    return '';
  }
  async readOpenedPage(address, signal) {
    const page = this.openedPage;
    if (!page || !this.samePageUrl(page.url, address) || this.socket?.readyState !== WebSocket.OPEN) return null;
    signal?.throwIfAborted();
    let session, state;
    try {
      ({sessionId: session} = await this.command('Target.attachToTarget', {targetId: page.targetId, flatten: true}));
      const {result} = await this.command('Runtime.evaluate', {
        expression: `(() => {
          if (document.readyState !== 'complete') return null;
          const html = document.documentElement.outerHTML;
          return html.length <= 4 * 1024 * 1024 && new TextEncoder().encode(html).length <= 4 * 1024 * 1024
            ? { href: location.href, html } : null;
        })()`,
        returnByValue: true,
      }, session);
      state = result.value;
    } catch {
      signal?.throwIfAborted();
      return null;
    } finally {
      if (session) await this.command('Target.detachFromTarget', {sessionId: session}).catch(() => {});
    }
    signal?.throwIfAborted();
    if (!state?.html || this.openedPage !== page) return null;
    if (!this.samePageUrl(state.href, address)) return null;
    try {
      assertSourceAccess(state.html, {url: address});
    } catch (error) {
      if (error.status === 428) {
        error.message = '验证窗口尚未通过人机验证，请在弹出的浏览器中完成验证并等待站点页面正常加载后，再点击“重试”';
      }
      throw error;
    }
    const cookie = await this.cookies(state.href).catch(() => '');
    if (cookie) this.saveSession(state.href, cookie, this.browserUserAgent);
    this.verifiedTabs.set(new URL(address).origin, page.targetId);
    this.openedPage = null;
    return {text: state.html, url: state.href || address, cookie, userAgent: this.browserUserAgent};
  }
  async fetchInVerifiedTab(address, signal) {
    const url = webUrl(address), origin = new URL(url).origin;
    const targetId = await this.findVisibleTab(origin);
    if (!targetId) return null;
    signal?.throwIfAborted();
    let session, value;
    try {
      ({sessionId: session} = await this.command('Target.attachToTarget', {targetId, flatten: true}));
      const {result} = await this.command('Runtime.evaluate', {
        expression: `(async () => {
          if (location.origin !== ${JSON.stringify(origin)}) return { wrongOrigin: true };
          const currentHtml = (document.documentElement?.outerHTML || '').slice(0, 16384);
          return { currentHref: location.href, ready: document.readyState, currentHtml };
        })()`,
        returnByValue: true,
        awaitPromise: true,
      }, session);
      const tabState = result?.value;
      if (!tabState || tabState.wrongOrigin) return null;
      if (tabState.ready !== 'complete') return null;
      try {
        assertSourceAccess(tabState.currentHtml, {url});
      } catch (error) {
        if (error.status === 428) {
          error.message = '验证窗口尚未通过人机验证，请在弹出的浏览器中完成验证并等待站点页面正常加载后，再点击“重试”';
        }
        throw error;
      }
      const fetched = await this.command('Runtime.evaluate', {
        expression: `(async () => {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 12000);
          try {
            const resp = await fetch(${JSON.stringify(url)}, { credentials: 'include', signal: controller.signal });
            const text = await resp.text();
            if (text.length > 4 * 1024 * 1024) return { error: '站点页面超过 4 MiB 限制' };
            return {
              status: resp.status,
              url: resp.url || ${JSON.stringify(url)},
              contentType: resp.headers.get('content-type') || '',
              cfMitigated: resp.headers.get('cf-mitigated') || '',
              text
            };
          } catch (e) {
            return { error: String(e?.message || e) };
          } finally { clearTimeout(timer); }
        })()`,
        returnByValue: true,
        awaitPromise: true,
      }, session);
      value = fetched?.result?.value;
    } catch (error) {
      if (error.status === 428 || error.code === 'SOURCE_REGION_BLOCKED') throw error;
      signal?.throwIfAborted();
      return null;
    } finally {
      if (session) await this.command('Target.detachFromTarget', {sessionId: session}).catch(() => {});
    }
    signal?.throwIfAborted();
    if (!value || value.error) return null;
    const headers = {'content-type': value.contentType || 'text/html', ...(value.cfMitigated ? {'cf-mitigated': value.cfMitigated} : {})};
    try {
      assertSourceResponse(value.text, { status: value.status, headers, url: value.url || url });
    } catch (error) {
      if (error.status === 428) this.verifiedTabs.delete(origin);
      throw error;
    }
    const cookie = await this.cookies(value.url || url).catch(() => '');
    if (cookie) this.saveSession(value.url || url, cookie, this.browserUserAgent);
    return {text: value.text, body: Buffer.from(value.text), url: value.url || url, headers, cookie, userAgent: this.browserUserAgent};
  }
  async clearLogin(addresses){
    await this.start();const hosts=addresses.map(address=>new URL(address).hostname),matches=host=>hosts.some(root=>host===root||host.endsWith('.'+root));
    const targets=await this.command('Target.getTargets');
    for(const target of targets.targetInfos||[])try{if(target.type==='page'&&matches(new URL(target.url).hostname))await this.command('Target.closeTarget',{targetId:target.targetId});}catch{}
    const stored=await this.command('Storage.getCookies'),cookies=(stored.cookies||[]).filter(c=>matches(c.domain.replace(/^\./,''))).map(c=>({name:c.name,value:'',domain:c.domain,path:c.path||'/',expires:1,...(c.partitionKey?{partitionKey:c.partitionKey}:{})}));
    if(cookies.length)await this.command('Storage.setCookies',{cookies});
    for(const host of Object.keys(this.sessions))if(matches(host))delete this.sessions[host];
    this.persistSessions();
    const target=await this.command('Target.createTarget',{url:'about:blank'});
    const session=(await this.command('Target.attachToTarget',{targetId:target.targetId,flatten:true})).sessionId;
    try{for(const origin of new Set(addresses.map(address=>new URL(address).origin)))await this.command('Storage.clearDataForOrigin',{origin,storageTypes:'local_storage,indexeddb'},session);}
    finally{await this.command('Target.closeTarget',{targetId:target.targetId});}
  }
  async loginTokens(address){
    await this.start();
    const origin=new URL(address).origin,targets=await this.command('Target.getTargets');let tab=targets.targetInfos?.find(t=>t.type==='page'&&t.url.startsWith(origin+'/')),created=false;
    if(!tab){const target=await this.command('Target.createTarget',{url:webUrl(address)});tab={targetId:target.targetId};created=true;}
    const session=(await this.command('Target.attachToTarget',{targetId:tab.targetId,flatten:true})).sessionId;
    try{
      if(created)await delay(1000);
      const response=await this.command('Runtime.evaluate',{expression:'(()=>{const result={};for(const key of ["token","refresh_token","access_token","aliyundrive_token","alipan_token"]){try{const v=localStorage.getItem(key);if(v)result[key]=v}catch{}}return result})()',returnByValue:true},session);
      const result={};
      const walk=(value,depth=0)=>{if(depth>4||!value||typeof value!=='object')return;for(const [key,v]of Object.entries(value)){if(['access_token','refresh_token','accessToken','refreshToken'].includes(key)&&typeof v==='string')result[/^access/.test(key)?'accessToken':'refreshToken']=v;else if(typeof v==='object')walk(v,depth+1);else if(typeof v==='string'&&/^[\[{]/.test(v))try{walk(JSON.parse(v),depth+1);}catch{}}};
      walk(response.result?.value);return result;
    }finally{try{await this.command('Target.detachFromTarget',{sessionId:session});if(created)await this.command('Target.closeTarget',{targetId:tab.targetId});}catch{}}
  }
  run(address,options={}) {
    const task=this.queue.catch(()=>{}).then(()=>this.navigate(address,options));this.queue=task.catch(()=>{});return task;
  }
  async navigate(address,{media=false,signal,timeout=30000,selectText='',folders=[],headers:configured={},click='',acceptMedia,confirmMedia,pageReady,catalogResponse,rawDocument=false,htmlReady}={}) {
    signal?.throwIfAborted();
    await this.start();if(signal?.aborted)throw signal.reason;
    const url=webUrl(address),target=await this.command('Target.createTarget',{url:'about:blank'});
    let session;
    // Navigation can be waiting for response headers for seconds. On a source switch, leave
    // the queue immediately and close this task's target in finally, keeping other tabs intact.
    const send = async (method, params, targetSession) => {
      signal?.throwIfAborted();
      const command = this.command(method, params, targetSession);
      if (!signal) return command;
      let stop;
      const cancelled = new Promise((_, reject) => {
        stop = () => reject(signal.reason);
        signal.addEventListener('abort', stop, { once: true });
      });
      try { return await Promise.race([command, cancelled]); }
      finally { signal.removeEventListener('abort', stop); }
    };
    const requests=new Map(),started=new Map(),candidates=[],deadline=Date.now()+timeout;
    // Only built-in providers can opt into reading specific, public catalogue responses.
    const catalogRequests = new Map(), catalogGets = new Set(), responseSizes = new Map();
    const documentErrors = new Map();
    // The browser's WebSocket is shared. Bind only this navigation's main
    // document redirects to the requesting source, excluding ads and iframes.
    const documentRedirect = AsyncLocalStorage.bind(recordRedirect);
    let navigationId;
    let documentRequest;
    let catalogBytes = 0, documentTooLarge = false;
    const evaluate=async expression=>{const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true},session);return r.result?.value;};
    this.events=event=>{
      if(!session || event.sessionId!==session)return;
      if(event.method==='Fetch.requestPaused'){
        const request=event.params.request,added=new URL(request.url).origin===new URL(url).origin?cleanHeaders(configured):{};
        const headers=Object.entries({...Object.fromEntries(Object.entries(request.headers).map(([key,value])=>[key.toLowerCase(),String(value)])),...added}).map(([name,value])=>({name,value}));
        if(event.params.networkId)requests.set(event.params.networkId,Object.fromEntries(headers.map(h=>[h.name,h.value])));
        this.command('Fetch.continueRequest',{requestId:event.params.requestId,headers},session).catch(()=>{});
      }
      if(event.method==='Network.requestWillBeSent'){
        const { request, requestId, redirectResponse, type } = event.params;
        if (type === 'Document') {
          navigationId ??= requestId;
          if (requestId === navigationId && redirectResponse) {
            documentRedirect(redirectResponse.url, request.url, redirectResponse.status);
          }
        }
        requests.set(requestId, request.headers);
        started.set(requestId, Date.now());
        if (catalogResponse && request.method === 'GET') catalogGets.add(requestId);
        else catalogGets.delete(requestId);
      }
      if(event.method==='Network.responseReceived'){
        const r=event.params.response;
        if (event.params.type === 'Document') {
          if (r.status >= 400 && documentErrors.size < 16) documentErrors.set(r.url, { status: r.status, headers: r.headers });
          else documentErrors.delete(r.url);
          if (rawDocument && r.status === 200 && r.url === url) {
            documentRequest = event.params.requestId;
            documentTooLarge = false;
          }
        }
        if(catalogResponse && catalogGets.delete(event.params.requestId) && r.status===200 && /json/i.test(r.mimeType) && /^https?:/.test(r.url) && catalogRequests.size<16){
          const address = new URL(r.url);
          if(catalogResponse.matches(address)) catalogRequests.set(event.params.requestId,address);
        }
        if(r.status>=200&&r.status<300&&/^https?:/.test(r.url)&&(/mpegurl|video\/(?:mp4|x-flv)|audio\/mpeg/i.test(r.mimeType)||/\.(m3u8|mp4|flv)(?:[?#]|$)/i.test(r.url))&&!/\/(?:ads?|advert|preview)\//i.test(r.url))candidates.push({url:r.url,mime:r.mimeType,headers:requests.get(event.params.requestId)||{},time:Date.now(),started:started.get(event.params.requestId)||Date.now()});
      }
      const id=event.params.requestId;
      if (event.method === 'Network.dataReceived' && (catalogRequests.has(id) || id === documentRequest)) {
        const size = (responseSizes.get(id) || 0) + event.params.dataLength;
        responseSizes.set(id, size);
        if (size > 4 * 1024 * 1024) {
          catalogRequests.delete(id);
          if (id === documentRequest) documentTooLarge = true;
        }
      }
      if (event.method === 'Network.loadingFinished' || event.method === 'Network.loadingFailed') responseSizes.delete(id);
      if(event.method==='Network.loadingFailed') { catalogRequests.delete(id); catalogGets.delete(id); }
      if(event.method==='Network.loadingFinished' && catalogRequests.has(id)){
        const address=catalogRequests.get(id);
        catalogRequests.delete(id);
        const limit=4*1024*1024;
        if(event.params.encodedDataLength>limit || catalogBytes>=limit) return;
        this.command('Network.getResponseBody',{requestId:id},session).then(({body,base64Encoded})=>{
          catalogBytes+=Buffer.byteLength(body);
          if(catalogBytes>limit || signal?.aborted || this.closed) return;
          const text=base64Encoded?Buffer.from(body,'base64').toString('utf8'):body;
          catalogResponse.receive(address,JSON.parse(text));
        }).catch(()=>{}); // A discarded response can still be read from the rendered page.
      }
    };
    try{
      session=(await send('Target.attachToTarget',{targetId:target.targetId,flatten:true})).sessionId;
      await send('Page.enable',{},session);await send('Network.enable',{},session);
      if(Object.keys(cleanHeaders(configured)).length)await send('Fetch.enable',{patterns:[{urlPattern:'http*',requestStage:'Request'}]},session);
      if(cleanHeaders(configured)['user-agent'])await send('Network.setUserAgentOverride',{userAgent:cleanHeaders(configured)['user-agent']},session);
      await send('Page.navigate',{url},session);
      let documentReady=0,clicked=false,selected=!selectText,selectedAt=selectText?Infinity:0,folderIndex=0,nextSelection=0;
      const directoryNames=Array.isArray(folders)?folders.filter(name=>typeof name==='string').slice(0,12):[];
      const selectByName=async name=>evaluate(`(()=>{const name=${JSON.stringify(name)},match=e=>(e.getAttribute('title')||e.textContent||'').trim()===name;const e=Array.from(document.querySelectorAll('.file-click-wrap')).find(match)||Array.from(document.querySelectorAll('[title],a,span,div')).find(match);if(!e)return false;e.scrollIntoView({block:'center'});e.click();e.dispatchEvent(new MouseEvent('dblclick',{bubbles:true,view:window,button:0,detail:2}));return true})()`);
      // A media-only probe needs the player's URL and access messages, never megabytes of page scripts.
      // Check the size in Chromium so a large DOM cannot tear down the shared DevTools connection.
      const compact = rawDocument || (media && !pageReady && !acceptMedia && !confirmMedia);
      const readState = '(()=>{' +
        'const body=document.body?.innerText||"",limit=4*1024*1024;' +
        'const html=' + (compact ? 'body.slice(0,16384)' : 'document.documentElement?.outerHTML||""') + ';' +
        'const tooLarge=html.length>limit||(html.length>limit/4&&new TextEncoder().encode(html).length>limit);' +
        'return {ready:document.readyState,title:document.title.slice(0,1000),html:tooLarge?"":html,tooLarge,url:location.href,' +
        'video:document.querySelector("video")?.currentSrc?.slice(0,65536),saveRequired:/该文件暂不支持预览[，,]?请保存至网盘后查看/.test(body)}})()';
      while(Date.now()<deadline){
        if(this.closed||signal?.aborted)throw signal?.reason||new Error('站点浏览器已关闭');
        const state = await evaluate(readState);
        if (state?.tooLarge || documentTooLarge) throw new Error('站点页面超过 4 MiB 限制');
        if(state?.ready==='complete')documentReady ||= Date.now();
        if (state?.ready==='complete' && /^(?:chrome-error|edge-error):/i.test(state.url)) {
          throw Object.assign(new Error('站点连接中断，请稍后刷新或更换片源'), {code:'SOURCE_CONNECTION_FAILED'});
        }
        // Some sites render the complete list on the server, then wait on unavailable images or ads.
        const readyHtml = !media && !rawDocument && htmlReady && /^https?:/.test(state?.url || '') &&
          (state.ready === 'interactive' || state.ready === 'complete') && state.html && htmlReady(state.html);
        if (readyHtml || state?.ready === 'complete') assertRegionAccess(state.html);
        const failed = state?.url && documentErrors.get(state.url.split('#')[0]);
        if (failed && (readyHtml || state.ready === 'complete')) {
          assertSourceResponse(state.html, { ...failed, url: state.url, webpage: true });
        }
        if(pageReady && (!documentReady || !state?.html || !(await pageReady(state,evaluate)))){
          if(state?.ready==='complete') assertSourceAccess(state.html,{status:200,url:state.url||url});
          await delay(250,undefined,{signal});
          continue;
        }
        if(media&&documentReady&&!selected&&Date.now()>=nextSelection){const selectionTime=Date.now();selected=await selectByName(selectText);if(selected)selectedAt=selectionTime;else if(folderIndex<directoryNames.length&&await selectByName(directoryNames[folderIndex])){folderIndex++;nextSelection=Date.now()+500;}}
        if(!media && documentReady && rawDocument && state?.ready === 'complete'){
          if (!documentRequest || state.url !== url) throw new Error('站点数据接口跳转或没有返回原始内容');
          // Chromium's XML viewer turns CDATA into HTML. Read only the requested document, never subresources.
          const { body, base64Encoded } = await send('Network.getResponseBody', { requestId: documentRequest }, session);
          const buffer = Buffer.from(body, base64Encoded ? 'base64' : 'utf8');
          if (buffer.length > 4 * 1024 * 1024) throw new Error('站点数据超过 4 MiB 限制');
          const text = buffer.toString('utf8');
          assertSourceAccess(text, {status:200,url});
          return { text, body:buffer, url, headers:{} };
        }
        if(!media && (readyHtml || documentReady && Date.now()-documentReady>1500)){
          assertSourceAccess(state.html,{status:200,url});
          if(/人机验证|Just a moment|Checking your browser|Access denied|Attention Required/i.test((state.title||'')+' '+(state.html||'').slice(0,1800)))throw Object.assign(new Error('请先打开站点浏览器完成人机验证或登录，再重试'),{status:428,verifyUrl:url});
          if(Buffer.byteLength(state.html||'')>4*1024*1024)throw new Error('站点页面超过 4 MiB 限制');
          const cookie=await this.cookies(state.url);
          if(cookie)this.saveSession(state.url,cookie,this.browserUserAgent);
          return {text:state.html,body:Buffer.from(state.html||''),url:state.url,headers:{'content-type':'text/html'},cookie,userAgent:this.browserUserAgent};
        }
        if(media&&documentReady&&selected&&!clicked){clicked=true;await evaluate('(()=>{const v=document.querySelector("video");if(v)v.play().catch(()=>{});document.querySelector(".art-video-player,.dplayer-play-icon,.vjs-big-play-button,.art-icon-playback,#custom-play-button,.mui-player .play-btn")?.click();return true})()');}
        if(media&&selected&&state?.saveRequired&&new URL(url).hostname==='pan.quark.cn')throw Object.assign(new Error('夸克要求先保存此文件到网盘后播放，会占用你的网盘空间'),{status:428,verifyUrl:url,requiresSave:true});
        if(media&&clicked&&/^[.#\[]/.test(click)&&click.length<=256){await evaluate(`(()=>{try{document.querySelector(${JSON.stringify(click)})?.click()}catch{}return true})()`);click='';}
        const available=selected?candidates.filter(candidate=>candidate.started>=selectedAt&&(!acceptMedia||acceptMedia(state,candidate))):[];
        if(media&&available.length&&Date.now()-available.at(-1).time>1200){
          const candidate=available.find(c=>c.url===state?.video)||available.filter(c=>/mpegurl|m3u8/i.test(c.url+' '+c.mime)).at(-1)||available.at(-1);
          const headers=cleanHeaders({...candidate.headers,cookie:await this.cookies(candidate.url)});
          const result={url:candidate.url,header:headers,type:candidate.mime,parse:0,credentialOrigin:new URL(candidate.url).origin};
          const previousCount = candidates.length;
          if (confirmMedia && !(await confirmMedia(result, state, evaluate))) {
            // A line switch inside the callback can finish fetching its new playlist before it returns.
            candidates.splice(0, previousCount);
            clicked=false;
            continue;
          }
          return result;
        }
        await delay(250,undefined,{signal});
      }
      throw Object.assign(new Error(media?'浏览器未取得媒体地址，可能需要登录或手动选择线路':'站点浏览器读取超时'),{status:428,verifyUrl:url});
    }finally{this.events=null;try{await this.command('Target.closeTarget',{targetId:target.targetId});}catch{}}
  }
  async stop(){
    const socket=this.socket,child=this.child;
    const disconnected=new Promise(resolve=>{if(!socket||socket.readyState===WebSocket.CLOSED){resolve();return;}const timer=setTimeout(resolve,2000);socket.once('close',()=>{clearTimeout(timer);resolve();});});
    try{if(socket?.readyState===WebSocket.OPEN)await this.command('Browser.close');}catch{}socket?.close();
    if(this.socket===socket)this.socket=null;if(this.child===child)this.child=null;
    this.visible=false;await disconnected;
    const exited=ms=>new Promise(resolve=>{if(!child||child.exitCode!==null){resolve();return;}const done=()=>{clearTimeout(timer);resolve();};const timer=setTimeout(()=>{child.off('exit',done);resolve();},ms);child.once('exit',done);});
    await exited(2000);if(child&&child.exitCode===null){child.kill();await exited(1000);}
    if(!child||child.exitCode!==null)await delay(200);
  }
  async close(){this.closed=true;await this.starting?.catch(()=>{});await this.stop();}
}
module.exports={SourceBrowser, browserCandidates};
