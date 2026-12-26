const assert=require('assert/strict');
const fs=require('fs');const os=require('os');const path=require('path');const http=require('http');
const {SourceBrowser}=require('../src/content/browser');
const { traceRedirects, sourceError } = require('../src/services/upstreamError');
async function launcherExitRegression(){
  const {EventEmitter}=require('events'),{createRequire}=require('module'),vm=require('vm');
  const source=path.resolve('src/content/browser.js'),load=createRequire(source),module={exports:{}};
  const child=new EventEmitter();child.stderr=new EventEmitter();child.exitCode=null;child.kill=()=>{throw new Error('A successful detached launcher must not be killed');};let readyAt=Infinity;
  const context={module,process:{env:{MOBILETV_BROWSER_PATH:process.execPath}},Buffer,URL,setTimeout,clearTimeout,require:id=>id==='child_process'?{spawn:()=>{readyAt=Date.now()+2000;queueMicrotask(()=>{child.exitCode=0;child.emit('exit',0);});return child;}}:load(id)};
  vm.runInNewContext(fs.readFileSync(source,'utf8'),context,{filename:source});
  const directory=fs.mkdtempSync(path.join(os.tmpdir(),'MobileTV detached launcher ')),browser=new module.exports.SourceBrowser(directory);
  browser.reconnect=async()=>{if(Date.now()<readyAt)return false;browser.socket={readyState:1};return true;};
  try{await browser.start();assert.equal(browser.socket.readyState,1,'A successful launcher exit must wait for the real browser endpoint, including slow startup');}
  finally{browser.socket=null;await browser.close();const target=fs.realpathSync(directory);assert.equal(path.dirname(target).toLowerCase(),fs.realpathSync(os.tmpdir()).toLowerCase());assert.ok(path.basename(target).startsWith('MobileTV detached launcher '));fs.rmSync(target,{recursive:true,force:true});}
}
async function run(){
  await launcherExitRegression();
  let protectedRequests=0;
  let verifiedFixture=false,searchRequests=0;
  const sandbox=fs.mkdtempSync(path.join(os.tmpdir(),'MobileTV source browser \u4e2d\u6587 '));
  const xml = '<?xml version="1.0" encoding="UTF-8"?><rss><video><![CDATA[节目 A & B <1>]]></video></rss>';
  const stalled = new AbortController();
  const nestedPage=`<!doctype html><meta charset="utf-8"><div id="files"></div><script>
    const show=(name,next)=>{const e=document.createElement('div');e.className='file-click-wrap';e.title=name;e.textContent=name;e.ondblclick=next;document.getElementById('files').replaceChildren(e)};
    show('Season 1',()=>show('Disc',()=>show('Movie.mp4',()=>fetch('/selected.m3u8'))));
    fetch('/background.m3u8');
  </script>`;
  const server=http.createServer((req,res)=>{
    res.setHeader('Content-Type','text/html; charset=utf-8');
    if(req.url==='/feed.xml'){res.setHeader('Content-Type','application/xml; charset=utf-8');return res.end(xml);}
    if(req.url==='/stalled'){stalled.abort();return;}
    if(req.url==='/redirect'){return res.writeHead(302,{Location:'/feed.xml'}).end();}
    if(req.url==='/redirect-denied') return res.writeHead(302, { Location: 'http://localhost:' + server.address().port + '/missing-catalog' }).end();
    if(req.url==='/missing-catalog'){return res.writeHead(404).end('<div class="items">Missing</div>');}
    if(req.url==='/catalog'){
      return res.end('<h1>节目</h1><script>fetch("/unrelated.json");fetch("/items.json",{method:"POST"});fetch("/items.json");</script>');
    }
    if(req.url.endsWith('.json')){
      res.setHeader('Content-Type','application/json');
      return res.end(JSON.stringify({name:req.method+' '+req.url}));
    }
    if(req.url==='/html'){return res.end('<div class="items">列表</div><img src="/slow.png">');}
    if(req.url==='/slow.png'){return req.once('close',()=>res.end());}
    if(req.url==='/switch-line'){return res.end('<script>fetch("/first.m3u8");fetch("/background.m3u8")</script>');}
    if(req.url==='/large-page'){
      return res.end('<body><script>const node=document.createElement("script");node.type="application/json";' +
        'node.textContent="x".repeat(10*1024*1024);document.body.append(node);fetch("/selected.m3u8")</script></body>');
    }
    if(req.url.startsWith('/vodsearch/')){
      searchRequests++;
      res.end(verifiedFixture?'<div class="module-search-item"><a title="Verified film" href="/detail/1">Verified film</a></div>':'<title>请稍候…</title><p>Cloudflare</p>');return;
    }
    if(req.url.startsWith('/vodshow/')){
      const fromBrowser = String(req.headers['sec-fetch-mode'] || '') === 'cors' || String(req.headers['sec-fetch-site'] || '') === 'same-origin';
      if (!verifiedFixture || !fromBrowser) {
        res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8', 'cf-mitigated': 'challenge' });
        res.end('<title>Just a moment...</title><p>Cloudflare</p>'); return;
      }
      res.end('<div class="module-item"><a title="Category film" href="/detail/2">Category film</a></div>'); return;
    }
    if(req.url==='/geographic'){res.statusCode=403;res.end('<html><title>Blocked</title><body><pre>Access denied by geographic restriction</pre></body></html>');return;}
    if(req.url==='/protected'){if(req.headers['x-requested-with']!=='FixtureLogin'||req.headers.cookie!=='session=fixture'){res.statusCode=403;res.end('denied');return;}protectedRequests++;}
    if(/\.m3u8$/.test(req.url)){res.setHeader('Content-Type','application/vnd.apple.mpegurl');res.end('#EXTM3U\n#EXTINF:2,\nsegment.ts\n#EXT-X-ENDLIST');return;}
    if(req.url==='/missing-file'){res.end('<!doctype html><p>No selected file</p><script>fetch("/background.m3u8")</script>');return;}
    if(req.url==='/files'){res.end(`<a title="Movie.mp4" onclick="fetch('/selected.m3u8')">Movie.mp4</a><script>fetch("/background.m3u8")</script>`);return;}
    if(req.url==='/nested'){res.end(nestedPage);return;}
    res.end('<!doctype html><title>Source browser regression</title><p>ready</p><script>localStorage.setItem("token",JSON.stringify({accessToken:"fixture-access",refreshToken:"fixture-refresh"}))</script>');
  });
  const browser=new SourceBrowser(path.relative(process.cwd(),sandbox));
  const restored=new SourceBrowser(path.relative(process.cwd(),sandbox));
  assert.ok(path.isAbsolute(browser.profile),'Chromium must always receive an absolute profile directory');
  assert.equal(browser.profile,path.join(sandbox,'source-browser'));
  try{
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const result=await browser.run('http://127.0.0.1:'+server.address().port,{timeout:15000});
    assert.match(result.text,/Source browser regression/);assert.match(result.text,/ready/);
    await assert.rejects(browser.run('http://127.0.0.1:'+server.address().port+'/geographic',{timeout:10000}),error=>error.code==='SOURCE_REGION_BLOCKED'&&error.status===403&&!error.verifyUrl);
    const base='http://127.0.0.1:'+server.address().port;
    assert.equal((await browser.run(base+'/feed.xml',{rawDocument:true})).text,xml);
    await assert.rejects(browser.run(base+'/redirect',{rawDocument:true}),/跳转/);
    const htmlReady = html => html.includes('class="items"');
    await assert.rejects(browser.run(base+'/missing-catalog',{htmlReady}), error=>error.upstreamStatus===404);
    await assert.rejects(traceRedirects(() => browser.run(base + '/redirect-denied', { htmlReady })), error => {
      const result = sourceError(error);
      assert.equal(result.domain, 'localhost');
      assert.deepEqual(result.redirects, [{ from: '127.0.0.1', to: 'localhost', status: 302 }]);
      return error.upstreamStatus === 404;
    });
    assert.match((await browser.run(base+'/html',{htmlReady,timeout:4500})).text,/列表/);
    const seen=[];
    await browser.run(base+'/catalog',{
      timeout:6500,
      catalogResponse:{
        matches:url=>url.pathname==='/items.json',
        receive:(_,data)=>seen.push(data.name),
      },
      pageReady:()=>seen.length>0,
    });
    assert.deepEqual(seen,['GET /items.json'],'Only opted-in catalogue GET responses can reach the adapter');
    const checked=[];
    const switched=await browser.run(base+'/switch-line',{
      media:true,timeout:10000,
      acceptMedia:(_,candidate)=>!candidate.url.includes('background'),
      async confirmMedia(result,_,evaluate) {
        checked.push(result.url);
        if (checked.length>1) return true;
        await evaluate('fetch("/second.m3u8").then(r=>r.text())');
        return false;
      },
    });
    assert.deepEqual(checked,[base+'/first.m3u8',base+'/second.m3u8']);
    assert.equal(switched.url,base+'/second.m3u8');
    await assert.rejects(browser.run(base+'/large-page',{timeout:5000}),/4 MiB/);
    const largeMedia = await browser.run(base+'/large-page',{media:true,timeout:8000});
    assert.equal(largeMedia.url,base+'/selected.m3u8','A large page must not close the shared browser connection');
    const switchedAt = Date.now();
    await assert.rejects(browser.run(base+'/stalled',{signal:stalled.signal}),{name:'AbortError'});
    assert.equal((await browser.run(base+'/feed.xml',{rawDocument:true})).text,xml);
    assert.ok(Date.now()-switchedAt<6500,'Cancelling an unresponsive page must not block the next source until the command timeout');
    if(process.argv.includes('--headless-only')){console.log('PASS: source browser checks document status, raw XML, public catalogue GETs, line selection and geographic denials');return;}
    assert.ok(fs.existsSync(path.join(browser.profile,'Default')),'Isolated profile was created successfully');
    const protectedPage=await browser.run(base+'/protected',{headers:{'x-requested-with':'FixtureLogin',cookie:'session=fixture'}});assert.match(protectedPage.text,/ready/);assert.equal(protectedRequests,1,'Browser parser receives configured same-origin request headers');
    await assert.rejects(browser.run(base+'/missing-file',{media:true,selectText:'Movie.mp4',timeout:4000}),error=>error.status===428,'Background media must not be returned before the requested file is selected');
    const chosen=await browser.run(base+'/files',{media:true,selectText:'Movie.mp4',timeout:8000});assert.equal(chosen.url,base+'/selected.m3u8','Only media requested after file selection is returned');
    const nested=await browser.run(base+'/nested',{media:true,selectText:'Movie.mp4',folders:['Season 1','Disc'],timeout:10000});assert.equal(nested.url,base+'/selected.m3u8','Browser traverses the exact directory chain before selecting nested media');
    const tab=await browser.command('Target.createTarget',{url:base+'/login'});
    await new Promise(resolve=>setTimeout(resolve,500));
    assert.deepEqual(await browser.loginTokens(base+'/'),{accessToken:'fixture-access',refreshToken:'fixture-refresh'});
    await browser.command('Storage.setCookies',{cookies:[{name:'root',value:'fixture',domain:'127.0.0.1',path:'/'},{name:'private',value:'fixture',domain:'127.0.0.1',path:'/private'},{name:'other',value:'keep',domain:'example.test',path:'/'}]});
    assert.ok(!(await browser.cookies(base+'/')).includes('private='));assert.ok((await browser.cookies(base+'/private/video')).includes('private='));
    assert.equal(await browser.cookies('http://sub.example.test/'),'','Host-only cookies are not copied to subdomains');
    await browser.clearLogin([base]);assert.equal(await browser.cookies(base+'/'),'');assert.match(await browser.cookies('http://example.test/'),/other=keep/,'Logging out does not clear other provider sessions');
    const disconnected=new Promise(resolve=>browser.socket.once('close',resolve));browser.socket.close();await disconnected;
    await Promise.all([restored.start(),restored.start()]);assert.equal(restored.child,undefined,'A new owner reconnects to the existing profile without launching another Edge process');assert.equal(restored.visible,false);
    await restored.open(base+'/login');assert.equal(restored.visible,true,'An adopted headless browser can restart as a visible login window');
    const closed=new Promise(resolve=>restored.socket.once('close',resolve));await restored.command('Browser.close');await closed;
    await restored.open(base+'/login');assert.equal(restored.visible,true,'Closing the browser does not prevent a later login action from reopening it');
    await new Promise(resolve=>setTimeout(resolve,500));assert.deepEqual(await restored.loginTokens(base+'/'),{accessToken:'fixture-access',refreshToken:'fixture-refresh'});
    const searchUrl=base+'/vodsearch/-------------.html?wd=fixture&page=1';
    await restored.open(searchUrl);
    const catalog=require('../src/content/catalog');
    const site=catalog.describeSite({api:'csp_WoGGGuard',ext:{siteUrl:base}},base,0);
    site.cloud={};site.browser=restored;
    assert.equal(await restored.readOpenedPage(base+'/another'),null);
    await assert.rejects(catalog.category(site,{keyword:'fixture'}),error=>error.code==='SOURCE_VERIFY_REQUIRED');
    verifiedFixture=true;
    const {sessionId}=await restored.command('Target.attachToTarget',{targetId:restored.openedPage.targetId,flatten:true});
    try {
      await restored.command('Page.reload',{},sessionId);
      let ready=false;
      for(let i=0;i<50&&!ready;i++){
        ready=(await restored.command('Runtime.evaluate',{expression:'document.readyState==="complete" && !!document.querySelector(".module-search-item")',returnByValue:true},sessionId)).result.value;
        if(!ready)await new Promise(resolve=>setTimeout(resolve,100));
      }
      assert.ok(ready);
    } finally {await restored.command('Target.detachFromTarget',{sessionId});}
    const beforeRetry=searchRequests;
    assert.equal((await catalog.category(site,{keyword:'fixture'})).list[0].title,'Verified film');
    assert.equal(searchRequests,beforeRetry,'Retry reads the verified search tab without requesting the same challenge again');
    assert.equal(await restored.readOpenedPage(searchUrl),null,'A later refresh requests fresh results');
    assert.equal(restored.samePageUrl(searchUrl+'&__cf_chl_tk=abc123',searchUrl),true,'Cloudflare post-verification redirect query still matches the opened page');
    assert.equal((await catalog.category(site,{id:'1',page:1})).list[0].title,'Category film','Subsequent category requests reuse the already-verified visible browser tab when Node HTTP gets a 428 challenge');
    verifiedFixture=false;
    await assert.rejects(catalog.category(site,{id:'2',page:1}),error=>error.code==='SOURCE_VERIFY_REQUIRED'&&error.status===428,'Expired verification inside the visible tab immediately reports 428');
    console.log('PASS: relative input becomes an absolute writable Edge profile, including spaces and Chinese characters; headless startup, navigation and shutdown work');
    console.log('PASS: browser parser headers, owned-profile token sync, cookie path scope and provider-only logout');
    console.log('PASS: orphaned-profile reconnect, concurrent startup, headless-to-visible login, manual close/reopen and preserved browser storage');
  }finally{
    await restored.close();await browser.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));
    const target=fs.realpathSync(sandbox);assert.equal(path.dirname(target).toLowerCase(),fs.realpathSync(os.tmpdir()).toLowerCase());assert.ok(path.basename(target).startsWith('MobileTV source browser '));
    try{fs.rmSync(target,{recursive:true,force:true,maxRetries:5,retryDelay:200});}catch(error){if(!['EPERM','EBUSY','ENOTEMPTY'].includes(error.code))throw error;}
  }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
