'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { browserDriver } = require('./browser-driver');

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'MobileTV music browser '));
process.env.MOBILETV_DATA_DIR = path.join(sandbox, 'data');
const { createAppServer } = require('../src/server');

let server, desktop, mobile;
async function shot(browser, name) {
  await browser.evaluate('Promise.allSettled(document.getAnimations().filter(a => a.effect?.getTiming().iterations !== Infinity).map(a => a.finished)).then(()=>true)');
  const overflow = await browser.evaluate(`[...document.querySelectorAll('body, .topbar, .music-grid, .music-controls, .music-actions, #musicView')].some(el=>el.scrollWidth > el.clientWidth + 1)`);
  assert.equal(overflow, false, name + ' has overflow');
  await browser.screenshot(path.resolve('data/ui-previews/music-' + name + '.png'));
}
async function main() {
  const file = path.join(sandbox, '星光.flac');
  execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','sine=frequency=440:duration=30:sample_rate=96000',
    '-c:a','flac','-sample_fmt','s32','-metadata','artist=海岸乐团','-metadata','album=夜行','-metadata','title=星光',file], {windowsHide:true});
  server = await createAppServer({port:0, enableDlna:false, enableAirplay:false, enableTvbox:false, enableBilibiliCast:false});
  const base = 'http://127.0.0.1:' + server.port;
  const hls = path.join(sandbox, 'hls');
  fs.mkdirSync(hls);
  execFileSync('ffmpeg', ['-v','error','-i',file,'-map','0:a','-c:a','aac','-ar','48000','-t','10',
    '-hls_time','2','-hls_playlist_type','vod',path.join(hls, 'listen.m3u8')],{windowsHide:true});
  server.app.use('/hls',require('express').static(hls));
  let recover = false;
  server.app.get('/sample.flac', (req,res)=>res.sendFile(file));
  server.app.get('/broken.flac', (req,res)=>recover ? res.sendFile(file) : res.sendStatus(404));
  server.app.get('/bad.html', (req,res)=>res.send('<html>not a playlist</html>'));
  server.app.get('/songs.json', (req,res)=>res.json({ tracks:[
    {title:'风吹麦浪',artist:'海岸乐团',url:'/sample.flac'},
    {title:'晚霞',artist:'丹青',url:'/sample.flac?name=sunset'},
    {title:'尚未上线的歌曲',url:'/broken.flac'},
  ]}));
  desktop = await browserDriver(path.join(sandbox,'desktop'), {media:true});
  const { click, evaluate, wait, viewport } = desktop;
  await viewport(1280,800);
  await desktop.navigate(base);
  await wait('window.MobileTVMusic && window.MobileTVLibraryView && window.MobileTVPlayerState?.()');
  await click('[data-library-nav=music]');
  await wait('!musicView.hidden && !musicEmpty.hidden && musicSources.options.length');
  await shot(desktop, 'empty');
  await click('#musicAdd');
  await evaluate("musicAddress.value=location.origin+'/bad.html'");
  await click('#musicSubmit');
  await wait('musicFormError.textContent.length>0');
  await shot(desktop,'invalid');
  await evaluate("musicAddress.value=location.origin+'/songs.json';musicName.value='午后时光'");
  await click('#musicSubmit');
  await wait('!musicDialog.open && musicList.children.length===3');
  await click('.music-song');
  await wait('tvVideo.currentTime>.25 && !tvVideo.paused && musicNow.textContent==="风吹麦浪"',10000);
  await wait('musicQuality.textContent.includes("96 kHz")',5000);
  await evaluate('tvVideo.currentTime=tvVideo.duration-.3');
  await wait('musicNow.textContent==="晚霞" && tvVideo.currentTime>.1',8000);
  await click('#musicToggle');
  await wait('tvVideo.paused && musicCaption.textContent==="已暂停"');
  await click('#musicSeek');
  await wait('tvVideo.currentTime>12');
  await evaluate('document.documentElement.dataset.theme="dark"');
  await shot(desktop,'desktop-dark');
  await click('#musicNext');
  await wait('!musicFailure.hidden',8000);
  await shot(desktop,'error');
  recover = true;
  await click('#musicRetry');
  await wait('musicFailure.hidden && tvVideo.currentTime>.15',8000);
  await click('[data-library-nav=cast]');
  await wait('musicMini.offsetHeight && !tvVideo.paused');
  await click('#musicReturn');
  await wait('!musicView.hidden && !musicMini.offsetHeight');
  const original = await server.music.addLocal([file]);
  assert.equal(original.count,1);
  await wait('musicSources.options[0].value==="local"');
  await evaluate('musicSources.value="local";musicSources.dispatchEvent(new Event("change"))');
  await wait('musicList.children.length===1');
  await click('.music-song');
  await wait('musicQuality.textContent.includes("96 kHz") && musicQuality.textContent.includes("24 bit") && tvVideo.currentTime>.15');
  assert.equal(await evaluate('tvVideo.muted'),false);
  await evaluate('document.documentElement.dataset.theme="light"');
  await shot(desktop,'desktop-light');
  await viewport(360,780);
  await shot(desktop,'narrow');
  mobile = await browserDriver(path.join(sandbox,'mobile'));
  await mobile.viewport(390,844);
  await mobile.navigate(base+'/mobile.html');
  await mobile.wait('window.MobileTVMusic && nowTitle.textContent==="星光"');
  await mobile.click('#nav-music');
  await mobile.wait('musicList.children.length===1');
  await mobile.click('#musicToggle');
  await wait('tvVideo.paused');
  await mobile.evaluate(`(async()=>{
    const transfer = new DataTransfer();
    transfer.items.add(new File([await (await fetch('/sample.flac')).blob()],'手机上传.flac',{type:'audio/flac'}));
    musicFileInput.files=transfer.files;musicFileInput.dispatchEvent(new Event('change'));
  })()`);
  await mobile.wait('musicList.children.length===2 && musicCaption.textContent==="电脑正在播放"');
  await wait('!tvVideo.paused && tvVideo.currentTime>.2 && musicList.children.length===2');
  assert.notEqual(await evaluate('MobileTVPlayerState().metadata.music.id'),original.firstId);
  await mobile.evaluate('document.documentElement.dataset.theme="dark"');
  await mobile.wait('musicStatus.hidden');
  await shot(mobile,'mobile-dark');
  await mobile.click('#musicPrev');
  await wait('MobileTVPlayerState().metadata.music.id==='+JSON.stringify(original.firstId));
  await mobile.click('#musicMode');
  await wait('musicMode.classList.contains("single")');
  const beforeRepeat = await evaluate('MobileTVPlayerState().sessionId');
  await evaluate('tvVideo.currentTime=tvVideo.duration-.3');
  await wait('MobileTVPlayerState().sessionId > '+beforeRepeat+' && !tvVideo.paused && tvVideo.currentTime>.15',8000);
  assert.equal(await evaluate('MobileTVPlayerState().metadata.music.id'),original.firstId);
  await mobile.viewport(320,760);
  await mobile.evaluate('document.documentElement.dataset.theme="light"');
  await shot(mobile,'mobile-small');
  await mobile.click('#musicStop');
  await wait('!MobileTVPlayerState().url');
  await viewport(1280,800);
  const alac = path.join(sandbox, 'studio.m4a');
  execFileSync('ffmpeg',['-v','error','-i',file,'-c:a','alac','-sample_fmt','s32p',alac],{windowsHide:true});
  await server.music.addLocal([alac]);
  await wait('musicList.children.length===3');
  await click('.music-track:last-child .music-song');
  await wait('!tvVideo.paused && tvVideo.currentTime>.2 && musicQuality.textContent.includes("ALAC → FLAC")',8000);
  await click('#musicAdd');
  await evaluate("musicAddress.value=location.origin+'/hls/listen.m3u8'");
  await click('#musicSubmit');
  await wait('!musicDialog.open && musicList.children.length===1');
  await click('.music-song');
  await wait('!tvVideo.paused && tvVideo.currentTime>.2 && musicQuality.textContent==="HLS"',10000);
  await click('#musicStop');
  await wait('!MobileTVPlayerState().url');
  assert.deepEqual(fs.readdirSync(path.join(process.env.MOBILETV_DATA_DIR, 'music','compat')),[]);
  console.log('PASS: FLAC, ALAC, HLS, playlist advance and repeat, seek, error/retry, mini player, mobile import/remote and layouts');
}
main().catch(async error => {
  console.error(error);
  if (desktop) {
    console.error(await desktop.evaluate('({message:musicStatus.innerText,problem:musicFailure.innerText,title:musicNow.innerText,quality:musicQuality.innerText,form:musicFormError.textContent,video:tvVideo.error?.message})').catch(()=>null));
    await desktop.screenshot(path.resolve('data/ui-previews/music-debug.png')).catch(()=>{});
  }
  process.exitCode=1;
}).finally(async () => {
  await mobile?.close();
  await desktop?.close();
  await server?.close();
  const target = fs.realpathSync(sandbox);
  assert.equal(path.dirname(target), fs.realpathSync(os.tmpdir()));
  assert.ok(path.basename(target).startsWith('MobileTV music browser '));
  await fs.promises.rm(target,{recursive:true,force:true,maxRetries:6,retryDelay:200});
});
