const {resource,postJson}=require('../http');
const { websiteResource } = require('../website-resource');
const {json,webUrl,cleanHeaders,loadMarkup}=require('../format');
const {shareAddress}=require('../cloud');
const {resolvePage}=require('./websites');
const defaults={MyDrive:'https://pan.quark.cn/',WoGG:'https://woggpan.333232.xyz/',Seedhub:'https://seedog.cc/',S_zps:'https://so.252035.xyz/',YpanSo:'https://www.melost.cn/',BpanSo:'https://www.melost.cn/',KkSs:'http://xiaocge.fun/',UuSs:'http://123.666291.xyz/',Push:'https://pan.quark.cn/'};
const UA='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const APP_UA = 'MobileTV/' + require('../../../package.json').version;
function describe(raw,base){
  const name=/^csp_(\w+?)(?:Guard)?$/.exec(raw.api)?.[1];
  const drive={PanAli:'ali',PanQuark:'quark',PanUC:'uc',PanBaidu:'baidu'}[name];
  const plugin=drive?'MyDrive':name==='Wogg'||name==='PanWebShare'?'WoGG':name;
  if(!defaults[plugin])return null;
  const ext=typeof raw.ext==='object'&&raw.ext||{};
  const mirrors=(Array.isArray(ext.site)?ext.site:[]).map(value=>webUrl(value,base)).slice(0,8);
  const headers = { ...cleanHeaders(raw.header), ...cleanHeaders(raw.headers) };
  let fixedUserAgent = false;
  if (plugin === 'WoGG') {
    const extensionUa = cleanHeaders(ext.headers)['user-agent'] || cleanHeaders(ext.header)['user-agent'];
    const configuredUa = headers['user-agent'] || cleanHeaders({ ua: raw.ua || extensionUa || ext.ua || '' })['user-agent'];
    headers['user-agent'] = configuredUa || APP_UA;
    fixedUserAgent = Boolean(configuredUa);
  }
  return {adapter:'cloud-'+plugin,plugin,driveProvider:drive,panTemplate:name==='PanWebShare',mirrors,api:webUrl(ext.siteUrl||mirrors[0]||defaults[plugin],base),extension:ext,supported:true,implementation:'node-cloud-'+plugin.toLowerCase(),headers:{'user-agent':UA,...headers},fixedUserAgent};
}
const text=v=>String(v||'').replace(/<[^>]*>/g,'').trim();
function cards($, base) {
  const output = new Map();
  $('.module-item,.module-search-item,.post-item,.movie-item,.movies .item,.card').slice(0, 300).each((_, e) => {
    const row = $(e);
    // Some templates put the play button before the title. The share links are on the detail page.
    const detail = row.find('a[href*="detail"][title],a[href*="detail"]').first();
    const link = detail.length ? detail : row.find('a[title],h2 a,h3 a,a[href*="movie"]').first();
    const href = link.attr('href'), img = row.find('img').first();
    if (!href) return;
    const title = text(link.attr('title') || row.find('h2,h3,.title').first().text() || img.attr('alt') || link.text());
    if (!title) return;
    try {
      const vod_id = webUrl(href, base);
      const poster = img.attr('data-src') || img.attr('data-original') || img.attr('src');
      output.set(vod_id, { vod_id, vod_name: title, vod_pic: poster ? webUrl(poster, base) : '',
        vod_remarks: text(row.find('.module-item-note,.note,.state').first().text()) });
    } catch { /* Invalid links on a card do not invalidate the whole listing. */ }
  });
  return [...output.values()];
}
async function page(site,url,signal){
  const candidates=[site.api,...(site.mirrors||[]).filter(value=>value!==site.api)],target=new URL(url),current=new URL(site.api);
  let last,verifyError;
  for(const candidate of candidates){
    const address=target.origin===current.origin?new URL(target.pathname+target.search,candidate).href:url;
    if (site.browser?.readOpenedPage) {
      const opened = await site.browser.readOpenedPage(address, signal);
      if (opened) { site.api = candidate; return {...opened, $:loadMarkup(opened.text)}; }
    }
    const headers={...site.headers,referer:candidate};
    if(new URL(address).origin!==current.origin){
      delete headers.cookie;delete headers.authorization;
      if(site.browser&&typeof site.browser.sessionFor==='function'){
        const session=await site.browser.sessionFor(address);
        if(session?.cookie){headers.cookie=session.cookie;if(session.userAgent&&!site.fixedUserAgent)headers['user-agent']=session.userAgent;}
      }
    }
    try{
      const htmlFallback = ['WoGG','RenRen'].includes(site.plugin) || (site.plugin === 'KkSs' && new URL(address).hostname === 'tv.yydsys.top');
      const r = htmlFallback ? await websiteResource(site, address, {
        headers, signal, htmlReady: html => /class="(?:module-search-item|module-item|video-info-header)(?: |")/.test(html),
      })
        : await resource(address,{headers,signal,timeout:6000});
      if(!/<[a-z][\s\S]*>/i.test(r.text))throw new Error('源站未返回影视页面');
      site.api=candidate;return {...r,$:loadMarkup(r.text)};
    }catch(e){
      signal?.throwIfAborted();
      if(e.status===428&&site.browser?.fetchInVerifiedTab){
        try{
          const verified=await site.browser.fetchInVerifiedTab(address,signal);
          if(verified){
            if(!/<[a-z][\s\S]*>/i.test(verified.text))throw new Error('源站未返回影视页面');
            site.api=candidate;return {...verified,$:loadMarkup(verified.text)};
          }
        }catch(ve){e=ve;}
      }
      last=e;if(e.code==='SOURCE_REGION_BLOCKED')throw e;if(e.status===428&&!verifyError)verifyError=e;
    }
  }
  if(verifyError)throw verifyError;
  if(site.browser&&/403/.test(last?.message||'')){const r=await site.browser.run(url,{signal});return {...r,$:loadMarkup(r.text)};}
  throw last;
}
function flattened(value){const found=[],walk=(v,depth=0)=>{if(!v||typeof v!=='object'||depth>10||found.length>=500)return;if(Array.isArray(v)){for(const row of v)walk(row,depth+1);return;}const url=v.url||v.link;if(typeof url==='string'&&/https?:\/\/.*(?:quark\.cn|drive\.uc\.cn|alipan\.com|aliyundrive\.com|pan\.baidu\.com)/i.test(url))found.push({vod_id:url,vod_name:text(v.note||v.disk_name||v.title||v.name||'网盘分享'),vod_remarks:text(v.datetime||v.shared_time||v.disk_type)});else for(const row of Object.values(v))walk(row,depth+1);};walk(value);return found;}
async function list(site,{id='',page:pg=1,keyword='',filters={}}={},signal){
  if(!site.cloud)throw new Error('网盘服务尚未初始化');
  if(site.plugin==='MyDrive'){
    let provider=site.driveProvider||id,parent='0';if(id.startsWith('drive:')){const [,p,encoded]=id.split(':'),entry=json(Buffer.from(encoded,'base64url').toString());provider=p;parent=entry.fid;}
    return site.cloud.driveList(provider,parent,pg,signal);
  }
  if(site.plugin==='Push'){
    if(!keyword)return {class:[],list:[],notice:'在搜索框粘贴媒体网址、网页、网盘分享或磁力链接，然后打开播放。',page:1,pagecount:1};
    return {list:[{vod_id:keyword,vod_name:'打开链接',vod_remarks:keyword}],page:1,pagecount:1};
  }
  if(['YpanSo','BpanSo','S_zps','KkSs','UuSs'].includes(site.plugin)&&!keyword)return {class:[],list:[],notice:'这是网盘搜索源，请输入影片或剧集名称。网盘播放需要登录你自己的账号。',page:1,pagecount:1};
  if(site.plugin==='YpanSo'||site.plugin==='BpanSo'){
    const result=await postJson(new URL('/v1/search/disk',site.api).href,{page:Number(pg),q:keyword,user:'',exact:true,distinct:true,format:['.mp4','.mkv','.flv','.m3u8','.avi'],share_time:'',order:'create_desc',size:15,type:site.plugin==='BpanSo'?'BDY':'QUARK',exclude_user:[],adv_params:{wechat_pwd:'',platform:'pc'}},{headers:{...site.headers,referer:new URL('/film/'+encodeURIComponent(keyword),site.api).href,origin:new URL(site.api).origin},signal});
    const items=flattened(result.data||result);return {list:items,page:pg,pagecount:items.length>=15?Number(pg)+1:Number(pg)};
  }
  if(site.plugin==='S_zps'){
    const template=site.extension.searchApi||'api/search?kw=@',url=new URL(template.replace('@',encodeURIComponent(keyword)),site.api);
    const response = url.origin === 'https://so.252035.xyz' && url.pathname === '/api/search' &&
        !site.endpointOverride && !site.cookieOverride && !site.extension.searchApi
      ? await websiteResource(site, url.href, { signal, rawDocument: true, timeout: 3800 })
      : await resource(url.href, { headers: site.headers, signal });
    const result=json(response.text),items=flattened(result.data||result);
    return {list:items,page:1,pagecount:1,total:items.length};
  }
  if (['KkSs','UuSs'].includes(site.plugin)) return searchShares(site, keyword, pg, signal);
  const paths=site.panTemplate?(keyword?'/index.php/vod/search/wd/'+encodeURIComponent(keyword)+'/page/'+pg+'.html':id?'/index.php/vod/show/id/'+encodeURIComponent(filters.cateId||id)+'/page/'+pg+Object.entries(filters).filter(([k,v])=>['class','area','year','by','lang'].includes(k)&&v).map(([k,v])=>'/'+k+'/'+encodeURIComponent(v)).join('')+'.html':'/'):site.plugin==='Seedhub'?(keyword?'/?s='+encodeURIComponent(keyword):id?'/categories/'+encodeURIComponent(id)+'/movies/?page='+pg:'/'):keyword?'/vodsearch/-------------.html?wd='+encodeURIComponent(keyword)+'&page='+pg:id?'/vodshow/'+encodeURIComponent(id)+'--------'+pg+'---.html':'/';
  const result = await page(site, new URL(paths, site.api).href, signal);
  const merged = cards(result.$, result.url);
  const classes=site.plugin==='WoGG'?[['1','电影'],['2','剧集'],['3','综艺'],['4','动漫']]:site.plugin==='Seedhub'?[['movie','电影'],['tv','剧集'],['anime','动漫']]:[];
  return {class:classes.map(([type_id,type_name])=>({type_id,type_name})),list:merged,page:pg,pagecount:merged.length>=20?Number(pg)+1:Number(pg)};
}
async function searchShares(site, keyword, pg, signal) {
  const origins = new Set([site.api]);
  if (!site.endpointOverride && !site.extension?.siteUrl && site.material) {
    const data = await site.material.get(site.plugin, signal).catch(error => { signal?.throwIfAborted(); return null; });
    for (const address of data?.strings || []) {
      if (/^https?:\/\/[a-z0-9.-]+(?::\d+)?\/$/i.test(address) && origins.size < 8) origins.add(address);
    }
  }
  const path = '/index.php/vod/search.html?wd=' + encodeURIComponent(keyword) + (pg > 1 ? '&page=' + pg : '');
  let last, empty = false;
  for (const origin of origins) {
    signal?.throwIfAborted();
    try {
      const r = await page(site, new URL(path, origin).href, signal);
      // Dedicated 115 listings on the mixed index do not contain UC or Quark share links.
      r.$('.module-search-item').each((_, node) => {
        const card = r.$(node);
        if (/^115(?:臻享|专享|网盘)$/.test(card.find('.video-info-aux .tag-link').first().text().trim())) card.remove();
      });
      const list = cards(r.$, r.url);
      if (list.length) return { list, page: pg, pagecount: list.length >= 20 ? Number(pg) + 1 : Number(pg) };
      empty = true;
    } catch (error) {
      signal?.throwIfAborted();
      if (error.status === 428 || error.status === 403) throw error;
      last = error;
    }
  }
  if (last && !empty) throw last;
  return { list: [], page: pg, pagecount: pg };
}
async function detail(site,id,signal){
  if(/^magnet:\?/i.test(id))return site.torrents.detail(id,signal);
  if(site.plugin==='MyDrive')return site.cloud.driveDetail(id,signal);
  try{shareAddress(id);return await site.cloud.detail(id,signal);}catch(error){if(!/未找到|目前支持/.test(error.message))throw error;}
  if(site.plugin==='Push')return {vod_id:id,vod_name:'链接播放',lines:[{name:'自动解析',episodes:[{name:'播放',id}]}]};
  const r=await page(site,webUrl(id,site.api),signal),{$}=r,links=[];
  $('[data-clipboard-text],[data-link],a[href]').each((_,e)=>{const node=$(e),value=node.attr('data-clipboard-text')||node.attr('data-link')||node.attr('href');if(value&&/pan\.quark\.cn|drive\.uc\.cn|alipan\.com|aliyundrive\.com|pan\.baidu\.com/.test(value))links.push(value);});
  for(const m of r.text.replace(/\\\//g,'/').matchAll(/https?:\/\/(?:pan\.quark\.cn|drive\.uc\.cn|www\.(?:alipan|aliyundrive)\.com|pan\.baidu\.com)\/s\/[^\s"'<>]+/g))links.push(m[0].replace(/&amp;/g,'&'));
  const provider = { KkSs: 'quark', UuSs: 'uc' }[site.plugin];
  const selected = provider ? links.filter(url => {
    try { return shareAddress(url).provider === provider; } catch { return false; }
  }) : links;
  if (provider && !selected.length) throw new Error('当前条目没有' + (provider === 'uc' ? ' UC ' : '夸克') + '网盘分享，请选择其他搜索结果');
  const lines=await shareLines(site,selected,signal);
  const description=$('.video-info-content,.description,.entry-content').first().clone(),expanded=description.find('.sqjj_a').first();
  const content=expanded.length?expanded:description;content.find('.sq_jj,.zk_jj,script,style,button').remove();
  return {vod_id:id,vod_name:text($('h1,.video-info-header h1').first().text())||'网盘影视',vod_pic:$('.module-item-pic img,.video-cover img,.poster img').first().attr('data-src'),vod_content:text(content.text()),lines};
}
async function shareLines(site, links, signal) {
  const lines = [], pending = [];
  let firstError;
  for (const link of [...new Set(links)].slice(0, 12)) {
    signal?.throwIfAborted();
    try {
      const data = await site.cloud.detail(link, signal);
      lines.push(...data.lines);
    } catch (error) {
      firstError ||= error;
      try {
        const info = shareAddress(link);
        const notice = /HTTP (?:404|410)\b/.test(error.message)
          ? '分享已失效或文件不存在，可打开原分享确认，或切换其他线路'
          : String(error.message).replace(/https?:\/\/\S+/g, '[URL]').slice(0, 240);
        pending.push({ name: '分享线路', provider: info.provider, episodes: [], notice, verifyUrl: error.verifyUrl || info.url });
      } catch {}
    }
  }
  signal?.throwIfAborted();
  if (!lines.length && !pending.length) throw firstError || new Error('该详情页没有识别到网盘分享地址');
  return [...lines, ...pending];
}
async function resolve(site,episode,signal){if(episode.id.startsWith('torrent:'))return site.torrents.resolve(episode.id,signal);if(episode.id.startsWith('cloud:'))return site.cloud.resolve(episode.id,signal);try{return await resolvePage(site,episode.id,signal);}catch(error){if(!site.browser)throw error;return site.browser.run(webUrl(episode.id,site.api),{media:true,signal});}}
module.exports={describe,list,detail,resolve,flattened,shareLines};
