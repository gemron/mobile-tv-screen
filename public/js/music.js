(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const root = $('musicView');
  const mobile = Boolean($('tab-music'));
  const icon = id => '<svg class="icon" aria-hidden="true"><use href="/icons.svg#' + id + '"/></svg>';
  const btn = (id, glyph, title) => '<button class="icon-btn" type="button" id="' + id + '" title="' + title + '" aria-label="' + title + '">' + icon(glyph) + '</button>';
  const title = (el, label) => { el.title = label; el.setAttribute('aria-label', label); };
  const text = (id, value) => { $(id).textContent = value; };
  const toast = message => window.MobileTVUI?.toast(message);
  const formats = '.mp3,.flac,.wav,.m4a,.aac,.alac,.ogg,.oga,.opus,.weba,.webm,.aiff,.aif,.ape,.mka,.wma';

  const shortcut = mobile ? '' : '<kbd class="field-shortcut" aria-hidden="true">/</kbd>';

  // Static template only. All user and subscription data below is inserted as text.
  root.innerHTML = `
    <div class="music-shell">
      <header class="music-heading">
        <h1 id="musicTitle" tabindex="-1">音乐</h1>
        <div class="music-actions">
          <button class="btn" id="musicFiles">${icon('file')}${mobile ? '手机选歌' : '选择文件'}</button>
          ${mobile ? '' : '<button class="btn" id="musicFolder">' + icon('folder') + '添加文件夹</button>'}
          <button class="btn btn-primary" id="musicAdd">${icon('link')}添加音乐源</button>
        </div>
        <input type="file" hidden id="musicFileInput" multiple accept="${formats},audio/*">
        <input type="file" hidden id="musicDirInput" webkitdirectory multiple>
      </header>
      <div class="music-grid">
        <section class="music-player" aria-label="音乐播放器">
          <div class="music-cover" aria-hidden="true"><div class="music-disc"><i></i></div><img id="musicArtwork" hidden alt="" referrerpolicy="no-referrer"></div>
          <div class="music-info" aria-live="polite">
            <div id="musicCaption">等待播放</div>
            <h2 id="musicNow">选择一首歌</h2>
            <p id="musicArtist">从本地或在线音乐源播放</p>
            <div id="musicQuality">原音播放 · 不二次压缩</div>
            <button type="button" id="musicRoute" hidden title="切换当前歌曲的音源和音质" aria-haspopup="dialog" aria-controls="lxDialog"><span></span>${icon('chevron')}</button>
          </div>
          <div class="music-transport">
            <div class="music-timeline">
              <span id="musicTime">00:00</span>
              <input id="musicSeek" aria-label="歌曲进度" type="range" min="0" max="1" step=".1" value="0" disabled>
              <span id="musicDuration">00:00</span>
            </div>
            <div class="music-controls">
              ${btn('musicMode','refresh','列表循环')}
              ${btn('musicPrev','previous','上一首')}
              ${btn('musicToggle','play','播放')}
              ${btn('musicNext','next','下一首')}
              ${btn('musicStop','stop','停止播放')}
            </div>
            <div class="music-volume">
              ${btn('musicMute','volume','静音')}
              <input id="musicLevel" type="range" aria-label="电脑音量" value="80" min="0" max="100">
              <span id="musicPercent">80%</span>
            </div>
          </div>
          <div id="musicFailure" role="alert" hidden><span></span><button class="text-button" id="musicRetry">重新播放</button></div>
        </section>
        <section class="music-library" aria-label="曲库">
          <div class="music-view-switch" role="group" aria-label="音乐浏览方式">
            <button type="button" id="musicShelf" aria-pressed="true">${icon('music')}我的曲库</button>
            <button type="button" id="musicOnline" aria-pressed="false">${icon('search')}在线搜歌</button>
          </div>
          <div class="music-tools" id="musicLocalTools">
            <div class="music-sources">
              <select id="musicSources" aria-label="选择音乐源"></select>
              ${btn('musicRefresh','refresh','刷新音乐源')}
              ${btn('musicRemove','remove','移除音乐源')}
            </div>
            <label class="music-search">${icon('search')}<input type="search" id="musicSearch" placeholder="搜索歌曲、歌手" aria-label="搜索当前歌单">${shortcut}</label>
          </div>
          <div id="musicOnlineTools" hidden>
            <form id="lxSearchForm" role="search">
              <div class="lx-input">
                <select id="lxPlatform" aria-label="歌曲平台"><option value="all">全部平台</option></select>
                <input id="lxKeyword" type="search" maxlength="100" placeholder="歌名、歌手或专辑" aria-label="在线搜索歌曲或歌手" enterkeyhint="search" required>${shortcut}
              </div>
              <button type="submit" class="btn btn-primary" id="lxSearch" aria-label="搜索歌曲">${icon('search')}<span>搜索</span></button>
            </form>
            <div class="lx-settings">
              <button type="button" id="lxSource" aria-haspopup="dialog" aria-controls="lxDialog">${icon('refresh')}<span>自动换源</span>${icon('chevron')}</button>
              <select id="lxQuality" aria-label="音质要求">
                <option value="auto">自动音质</option>
                <option value="flac24bit">24 位无损</option>
                <option value="flac">FLAC 无损</option>
                <option value="320k">320 kbps</option>
                <option value="128k">128 kbps</option>
              </select>
              <button type="button" id="lxQueue" class="text-button" hidden>播放队列</button>
            </div>
          </div>
          <div class="music-list-head"><h2 id="musicListTitle">本地音乐</h2><span id="musicCount"></span><button class="text-button" id="musicPlayAll">${icon('play')}播放全部</button></div>
          <div id="musicStatus" role="status" hidden><span></span>
            <button class="text-button" id="musicVerify" hidden>打开站点浏览器</button>
            <button class="text-button" id="musicReload" hidden>重试</button>
            <button class="text-button" id="lxAuto" hidden>自动换源</button>
            <button class="text-button" id="lxAbort" hidden>取消</button>
          </div>
          <div id="musicList" tabindex="-1"></div>
          <p id="lxNotice" role="status" hidden></p>
          <div id="musicEmpty" hidden>
            <span class="music-empty-icon">${icon('music')}</span>
            <h3></h3><p></p>
            <button class="btn" id="musicEmptyAction"></button>
          </div>
          <nav id="lxPages" aria-label="歌曲搜索翻页" hidden>
            <button type="button" class="text-button" id="lxPrevious">上一页</button>
            <span id="lxPage"></span>
            <button type="button" class="text-button" id="lxNext">下一页</button>
          </nav>
          <p id="musicHint"></p>
        </section>
      </div>
    </div>
    <dialog id="musicDialog" aria-labelledby="musicDialogTitle">
      <form id="musicForm">
        <div class="music-dialog-title"><h2 id="musicDialogTitle">添加音乐源</h2>${btn('musicCancel','close','关闭')}</div>
        <label>音乐源地址<input class="input-box" id="musicAddress" type="url" required placeholder="https://…" maxlength="8192"></label>
        <p>支持音频直链、M3U、M3U8、PLS、JSON 歌单和 pdone 仓库里的洛雪音源原始或加速链接。</p>
        <button type="button" id="musicOpenLX" class="text-button">${icon('grid')}从洛雪音源目录选择</button>
        <label id="musicNameField">名称（可选）<input class="input-box" id="musicName" maxlength="80" placeholder="例如，深夜爵士"></label>
        <div role="alert" id="musicFormError"></div>
        <button class="btn btn-primary" id="musicSubmit">添加到曲库</button>
      </form>
    </dialog>
    <dialog id="lxDialog" aria-labelledby="lxTitle">
      <header class="music-dialog-title"><div><h2 id="lxTitle">洛雪音源</h2><p id="lxCaption"></p></div>
        <select id="lxPickQuality" aria-label="选择音质并筛选音源"></select>${btn('lxClose','close','关闭')}</header>
      <div id="lxOptions" role="group" aria-label="选择洛雪音源"></div>
      <p id="lxPrivacy">脚本来自 pdone/lx-music-source，按需加载。解析时会将歌曲信息和目标音质发送给第三方服务。</p>
    </dialog>`;

  if (!mobile) {
    for (const input of [$('musicSearch'), $('lxKeyword')]) input.setAttribute('aria-keyshortcuts', '/');
    root.insertAdjacentHTML('afterend', `<aside id="musicMini" aria-label="音乐快控" hidden>
      <button id="musicReturn">${icon('music')}<span></span></button>
      ${btn('musicMiniToggle','pause','暂停')}${btn('musicMiniNext','next','下一首')}${btn('musicMiniStop','stop','停止播放')}
    </aside>`);
    $('musicReturn').onclick = () => document.querySelector('[data-library-nav="music"]').click();
    $('musicMiniToggle').onclick = () => toggle();
    $('musicMiniNext').onclick = () => step(1);
    $('musicMiniStop').onclick = () => control('stop');
  }

  const labels = { loop: '列表循环', one: '单曲循环', shuffle: '随机播放' };
  const visible = () => !(mobile ? $('tab-music') : root).hidden;
  let snap, active, error, loading, adjusting, seeking, recovering;
  let sources = [], sourceId = '', mode = 'loop', matches = [], page = 0;
  let read = 0, operation = 0, debounce, formController, firstOpen = true;
  let lx, results, previousSource = 'local', searchController, playController, changing = false, pendingSong;
  const online = () => sourceId === 'lx';
  const qualityNames = { auto: '自动音质', flac24bit: '24 位无损', flac: 'FLAC 无损', '320k': '320 kbps', '128k': '128 kbps' };
  const source = () => sources.find(item => item.id === sourceId);
  const time = value => {
    const seconds = Math.max(0, Math.floor(+value || 0));
    return [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
  };
  const quality = track => [
    track.compatible ? track.format + ' → FLAC' : track.format, track.bitDepth && track.bitDepth + ' bit',
    track.sampleRate && Number((track.sampleRate / 1000).toFixed(3)) + ' kHz',
    track.bitrate && Math.round(track.bitrate / 1000) + ' kbps',
  ].filter(Boolean).join(' · ');

  async function api(route, body, signal, preview) {
    const form = body instanceof FormData;
    const headers = form ? {} : { 'Content-Type': 'application/json' };
    if (preview && window.ReadableStream && window.TextDecoder) headers.Accept = 'application/x-ndjson';
    const response = await fetch(route === '/control' ? '/api/control' : '/api/music' + route, {
      ...(body && { method: 'POST', headers, body: form ? body : JSON.stringify(body) }), signal,
    });
    if (preview && response.headers.get('content-type')?.includes('application/x-ndjson')) {
      const reader = response.body.getReader(), decoder = new TextDecoder();
      let pending = '';
      try {
        while (!signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          pending += decoder.decode(value, { stream: true });
          if (pending.length > 1024 * 1024) throw new Error('搜索结果过大，请换个关键词');
          const lines = pending.split('\n');
          pending = lines.pop();
          for (const line of lines) {
            if (!line) continue;
            const result = JSON.parse(line);
            if (result.error) throw new Error(result.error);
            if (result.done) return result.queue;
            if (!signal.aborted) preview(result.queue);
          }
        }
        throw new Error('搜索连接中断，请重试');
      } finally { await reader.cancel().catch(() => {}); }
    }
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.error || '操作失败'), { status: response.status });
    return data;
  }
  function status(message = '', retry) {
    $('musicStatus').hidden = !message;
    $('musicStatus').querySelector('span').textContent = message;
    $('musicStatus').classList.toggle('problem', Boolean(retry));
    $('musicReload').hidden = !retry;
    $('musicReload').onclick = retry || null;
    $('musicVerify').hidden = true;
    $('lxAuto').hidden = true;
    $('lxAbort').hidden = true;
  }
  async function run(action, message = '') {
    const request = ++operation;
    status(message);
    try {
      const result = await action();
      if (request === operation) status();
      return result;
    } catch (err) {
      if (request === operation) {
        if (err.name === 'AbortError') return status();
        const problem = err.message === 'Failed to fetch' ? '大屏连接中断，请重新连接' : err.message;
        status(problem, () => run(action, message));
        if (online() && lx && lx.source !== 'auto' && err.status === 502) {
          $('lxAuto').hidden = false;
          $('lxAuto').onclick = async () => {
            if (await applyChoice('auto', lx.quality)) run(action, message);
          };
        }
        if (err.status === 428 && source()?.station) {
          const id = sourceId;
          const verify = $('musicVerify');
          verify.hidden = false;
          verify.onclick = async () => {
            verify.disabled = true;
            try {
              await api('/verify', { id });
              toast('请在电脑完成站点验证，再点击重试');
            } catch (reason) { toast(reason.message); }
            finally { verify.disabled = false; }
          };
        }
        if (!visible()) toast(problem);
      }
    }
  }
  async function load(selected) {
    const request = ++read;
    const data = await api('');
    if (request !== read) return;
    mode = data.mode;
    sources = data.sources;
    lx = data.lx;
    $('musicOnline').hidden = $('musicOpenLX').hidden = !lx;
    if (lx) syncOnline();
    if (firstOpen) selected ||= active?.sourceId;
    firstOpen = false;
    if (selected) sourceId = selected;
    if (!source() && !(online() && lx)) sourceId = sources[0].id;
    if (online() && !results && lx?.queue) useQueue(lx.queue);
    const selector = $('musicSources');
    selector.replaceChildren(...sources.map(item => new Option(
      item.name + (item.station ? ' · ' + item.provider : ''), item.id
    )));
    selector.value = online() ? previousSource : sourceId;
    if (data.error?.sessionId && data.error.sessionId === snap?.sessionId) error = data.error.message;
    render();
    player();
  }
  function refresh(id = sourceId) {
    const entry = sources.find(item => item.id === id);
    if (!entry || id === 'local') return run(() => load(), '正在读取曲库…');
    return run(async () => {
      await api(entry.station ? '/station' : '/source', { id });
      await load();
    }, '正在读取音乐源…');
  }
  function select(id) {
    searchController?.abort();
    playController?.abort();
    operation++;
    status();
    if (!online()) previousSource = sourceId;
    sourceId = id;
    page = 0;
    $('musicSearch').value = '';
    if (!online()) $('musicSources').value = id;
    else if (lx?.queue && !results) useQueue(lx.queue);
    render();
    if (source()?.station && !source().loaded) refresh();
  }

  function compatible(entry, platform, quality) {
    if (!entry?.platforms) return true;
    const keys = platform === 'all' ? Object.keys(entry.platforms) : [platform];
    return keys.some(key => entry.platforms[key] && (quality === 'auto' || entry.platforms[key].includes(quality)));
  }
  function syncOnline() {
    const entry = lx.catalogue.find(item => item.key === lx.source);
    const selector = $('lxPlatform');
    if (selector.options.length === 1) {
      for (const [key, value] of Object.entries(lx.platforms)) selector.add(new Option(value, key));
    }
    for (const option of selector.options) option.disabled = !compatible(entry, option.value, lx.quality);
    if (selector.selectedOptions[0]?.disabled) selector.value = 'all';
    for (const option of $('lxQuality').options) option.disabled = !compatible(entry, selector.value, option.value);
    $('lxQuality').value = lx.quality;
    $('lxSource').querySelector('span').textContent = entry?.name || '自动换源';
    title($('lxSource'), '播放音源 · ' + (entry?.name || '自动换源'));
    $('lxSource').classList.toggle('manual', !!entry);
    $('lxQueue').hidden = !lx.queue || results?.queueId === lx.queue.queueId;
  }
  function useQueue(queue, browsing = false) {
    if (!browsing || results?.queueId !== queue.queueId) page = 0;
    results = queue;
    if (!browsing) {
      $('lxKeyword').value = queue.keyword;
      $('lxPlatform').value = queue.platform;
    }
    syncOnline();
  }
  async function applyChoice(source, quality) {
    if (changing || !lx) return false;
    changing = true;
    $('lxSource').disabled = $('lxQuality').disabled = true;
    try {
      const saved = await api('/lx/settings', { source, quality });
      playController?.abort();
      searchController?.abort();
      operation++;
      status();
      Object.assign(lx, saved);
      syncOnline();
      render();
      return true;
    } catch (error) {
      syncOnline();
      toast(error.message);
      return false;
    } finally {
      changing = false;
      $('lxSource').disabled = $('lxQuality').disabled = false;
    }
  }
  function chooseSource({ currentTarget } = {}) {
    if (!lx) return;
    const target = currentTarget === $('musicRoute') && active?.lxKey ?
      { sessionId: snap.sessionId, id: active.id, platform: active.platform } : null;
    text('lxTitle', target ? '切换音源' : '洛雪音源');
    const choice = $('lxPickQuality');
    choice.replaceChildren(...Array.from($('lxQuality').options, opt => new Option(opt.text, opt.value)));
    choice.value = lx.quality;
    choice.onchange = () => sourceOptions(target);
    sourceOptions(target);
    $('lxDialog').showModal();
    $('lxOptions').scrollTop = 0;
    const selected = $('lxOptions').querySelector('[aria-pressed=true]');
    selected?.focus({ preventScroll: true });
    selected?.scrollIntoView({ block: 'nearest' });
  }
  function sourceOptions(target) {
    const quality = $('lxPickQuality').value;
    text('lxCaption', target ? '当前歌曲 · ' + lx.platforms[target.platform] : '共 ' + lx.catalogue.length + ' 个音源，按音质筛选');
    const list = $('lxOptions');
    list.replaceChildren();
    for (const entry of [{ key: 'auto', name: '自动换源' }, ...lx.catalogue]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.source = entry.key;
      button.setAttribute('aria-pressed', String(entry.key === lx.source));
      button.innerHTML = '<strong></strong><span></span><small></small>';
      button.querySelector('strong').textContent = entry.name;
      const keys = Object.keys(entry.platforms || {});
      const high = Object.values(entry.platforms || {}).flat();
      const best = ['flac24bit', 'flac', '320k', '128k'].find(q => high.includes(q));
      const label = entry.slug && entry.slug.toLowerCase() !== entry.name.toLowerCase() ? entry.slug + ' · ' : '';
      button.querySelector('span').textContent = entry.key === 'auto' ?
        (quality === 'auto' ? '优先无损，失败时尝试其他音源' : '只尝试符合所选音质的音源') :
        label + (entry.version || '');
      button.querySelector('small').textContent = entry.key === 'auto' ? '推荐' : keys.length ?
        keys.length + ' 个平台 · ' + (qualityNames[best] || '按需解析') : '需在线初始化';
      button.title = keys.map(key => lx.platforms[key]).join('、') || entry.name;
      button.disabled = !compatible(entry, target?.platform || 'all', quality);
      if (button.disabled) button.querySelector('small').textContent =
        target && !compatible(entry, target.platform, 'auto') ? '不支持当前平台' : '不支持所选音质';
      button.onclick = async () => {
        if (target && (snap?.sessionId !== target.sessionId || active?.id !== target.id)) {
          $('lxDialog').close();
          return toast('正在播放的歌曲已经切换');
        }
        if (!await applyChoice(entry.key, quality)) return;
        $('lxDialog').close();
        if (target) {
          return run(() => prepare(target.id, { sourceId: 'lx', id: target.id, resumeSession: target.sessionId }),
            '正在切换音源…');
        }
        if (!online()) select('lx');
        toast((active ? '下次播放使用' : '已选择') + entry.name + ' · ' + qualityNames[quality]);
      };
      list.append(button);
    }
  }
  function searching(busy) {
    if (busy) $('lxSearchForm').setAttribute('aria-busy', 'true');
    else $('lxSearchForm').removeAttribute('aria-busy');
    const button = $('lxSearch');
    title(button, busy ? '取消搜索' : '搜索歌曲');
    button.querySelector('span').textContent = busy ? '取消' : '搜索';
    button.querySelector('use').setAttribute('href', '/icons.svg#' + (busy ? 'close' : 'search'));
  }
  async function searchOnline(requestedPage = 1, refresh = false) {
    const keyword = $('lxKeyword').value.trim(), platform = $('lxPlatform').value;
    if (!keyword) { $('lxKeyword').focus(); return; }
    const request = ++operation;
    searchController?.abort();
    const controller = searchController = new AbortController();
    searching(true);
    if (!playController) status();
    $('lxNotice').hidden = true;
    const show = result => {
      if (controller.signal.aborted || !online()) return;
      const first = results?.queueId !== result.queueId;
      useQueue(result, true);
      render(!first);
      if (first) $('musicList').scrollTop = 0;
    };
    try {
      const result = await api('/lx/search', { keyword, platform, page: requestedPage, refresh }, controller.signal,
        platform === 'all' ? show : undefined);
      show(result);
    } catch (error) {
      if (request !== operation || controller.signal.aborted) return;
      status(error.message === 'Failed to fetch' ? '连接中断，请重试' : error.message, () => searchOnline(requestedPage, true));
    } finally {
      if (searchController === controller) {
        searchController = null;
        searching(false);
      }
    }
  }

  function render(extend = false) {
    const entry = source();
    const local = sourceId === 'local';
    const web = online();
    const query = web ? '' : $('musicSearch').value.trim().toLowerCase();
    $('musicLocalTools').hidden = web;
    $('musicOnlineTools').hidden = !web;
    $('musicShelf').setAttribute('aria-pressed', String(!web));
    $('musicOnline').setAttribute('aria-pressed', String(web));
    const previous = matches;
    const selected = web && lx?.catalogue.find(item => item.key === lx.source);
    matches = web ? (results?.tracks || []).filter(t => compatible(selected, t.platform, lx.quality)) :
      (entry?.tracks || []).filter(t => !query || [t.title,t.artist,t.album].some(v => v?.toLowerCase().includes(query)));
    text('musicListTitle', web ? results?.keyword || '在线搜歌' : entry?.name || '曲库');
    text('musicCount', web && !results ? '' : matches.length + ' 首');
    $('lxPages').hidden = !web || !results || (!results.more && results.page === 1);
    $('lxPrevious').disabled = !results || results.page <= 1;
    $('lxNext').disabled = !results?.more;
    text('lxPage', '第 ' + (results?.page || 1) + ' 页');
    $('lxNotice').hidden = !web || !results?.partial.length;
    if (!$('lxNotice').hidden) text('lxNotice', results.partial.join('、') + ' 暂时未响应，已显示其他平台的结果');
    $('musicRemove').hidden = local || Boolean(entry?.station);
    $('musicRefresh').hidden = local;
    $('musicPlayAll').hidden = !matches.length || !!query;
    $('musicToggle').disabled = !active && !matches.length;
    const list = $('musicList');
    const prevTop = list.scrollTop;
    const focus = document.activeElement?.closest('.music-track')?.dataset.key;
    const current = web && active ? matches.findIndex(item => item.id === active.id) : -1;
    const limit = Math.max(80, page, current + 1);
    if (!extend || !previous.every((track, i) => track.id === matches[i]?.id)) {
      page = 0;
      list.replaceChildren();
    }
    appendRows(limit - page);
    list.scrollTop = prevTop;
    if (focus) list.querySelector('[data-key="' + focus + '"] button')?.focus({ preventScroll: true });
    highlight();
    $('musicEmpty').hidden = !!matches.length;
    if (web) {
      const empty = $('musicEmpty');
      empty.querySelector('h3').textContent = !results ? '想听什么歌？' : results.tracks.length ? '当前音源不支持这些结果' : '没有搜到歌曲';
      empty.querySelector('p').textContent = !results ? '输入歌名或歌手，选择平台开始搜索。' :
        results.tracks.length ? '换个音源，或在支持的平台中重新搜索。' : '换个关键词，或试试其他平台。';
      const pick = Boolean(results?.tracks.length);
      text('musicEmptyAction', pick || !results ? '浏览音源' : '重新搜索');
      $('musicEmptyAction').onclick = () => { if (pick || !results) chooseSource(); else $('lxKeyword').select(); };
      text('musicHint', lx?.quality === 'auto' ? '优先尝试无损音质，实际格式以播放时的检测结果为准。' :
        '仅播放符合所选音质的音频。无法播放时，可切换平台或选择自动音质。');
      return;
    }
    $('musicEmpty').querySelector('h3').textContent = query ? '没有匹配的歌曲' : local ? '把喜欢的歌放进来' : '还没有加载歌曲';
    $('musicEmpty').querySelector('p').textContent = query ? '换个歌名或歌手试试' : local ?
      '支持 FLAC、WAV、MP3、AAC 等音频，也可以添加在线歌单。' : '请刷新音乐源，或选择其他歌单。';
    text('musicEmptyAction', query ? '清空搜索' : local ? '选择音乐' : '加载歌曲');
    $('musicEmptyAction').onclick = () => {
      if (query) { $('musicSearch').value = ''; render(); $('musicSearch').focus(); }
      else if (local) $('musicFiles').click();
      else refresh();
    };
    text('musicHint', local ? (mobile ? '手机选歌会在电脑保存副本，并从第一首歌开始播放。' :
      window.mobileTVChooseMusic ? '桌面选曲保留原文件。移除曲目不会删除原文件。' : '通过浏览器添加的文件会在电脑保存副本。') :
      '按音源提供的音质播放，实际音质取决于源文件和输出设备。');
  }

  function appendRows(limit = 80) {
    const list = $('musicList');
    list.querySelector('.music-more')?.remove();
    const fragment = document.createDocumentFragment();
    for (const t of matches.slice(page, page + limit)) {
      const row = document.createElement('div');
      row.className = 'music-track';
      row.dataset.key = t.id;
      row.innerHTML = '<button class="music-song"><span class="music-index"></span><span class="music-track-info"><strong></strong><small></small></span><span class="music-format"></span><span class="music-length"></span></button>';
      const song = row.firstChild;
      row.querySelector('.music-index').textContent = String(++page).padStart(2,'0');
      row.querySelector('strong').textContent = t.title;
      row.querySelector('small').textContent = [t.artist, t.album].filter(Boolean).join(' · ');
      row.querySelector('.music-format').textContent = t.provider || t.format || '';
      if (online()) {
        const thumb = document.createElement('span');
        thumb.className = 'lx-thumb';
        thumb.innerHTML = icon('music');
        if (t.cover) {
          const img = document.createElement('img');
          img.alt = '';
          img.loading = 'lazy';
          img.referrerPolicy = 'no-referrer';
          img.onerror = () => img.remove();
          img.src = t.cover;
          thumb.append(img);
        }
        song.insertBefore(thumb, row.querySelector('.music-track-info'));
      }
      row.querySelector('.music-length').textContent = t.isLive ? '直播' : t.duration ? time(t.duration) : '';
      song.title = [t.title, t.artist, quality(t)].filter(Boolean).join(' · ');
      song.onclick = () => play(t.id);
      if (sourceId === 'local') {
        const remove = document.createElement('button');
        remove.className = 'icon-btn';
        remove.innerHTML = icon('remove');
        title(remove, '移除 ' + t.title);
        remove.onclick = () => removeMusic(t);
        row.append(remove);
      }
      fragment.append(row);
    }
    if (page < matches.length) {
      const more = document.createElement('button');
      more.className = 'text-button music-more';
      more.textContent = '显示更多歌曲';
      more.onclick = () => { appendRows(); highlight(); };
      fragment.append(more);
    }
    list.append(fragment);
  }
  function highlight() {
    const list = $('musicList');
    const current = list.querySelector('.is-current');
    const selected = active && list.querySelector('[data-key="' + active.id + '"]');
    if (current === selected) return;
    current?.classList.remove('is-current');
    current?.firstChild.removeAttribute('aria-current');
    selected?.classList.add('is-current');
    selected?.firstChild.setAttribute('aria-current', 'true');
  }
  function removeMusic(track) {
    const id = sourceId;
    if (!confirm(track ? '移除《' + track.title + '》？如有上传副本也会删除，原文件保留。' :
      '从曲库移除“' + source().name + '”及其全部歌曲？')) return;
    run(async () => {
      await api('/remove', { id, trackId: track?.id });
      await load();
    });
  }

  function progress(position, duration) {
    if (!active) { position = duration = 0; }
    if (seeking) return;
    const slider = $('musicSeek');
    slider.disabled = !active || !duration || !!active.isLive;
    slider.max = duration || 1;
    slider.value = position || 0;
    text('musicTime', time(position));
    text('musicDuration', active?.isLive ? '直播' : time(duration));
  }
  function player() {
    const playing = active && snap.status === 'PLAYING' && !error;
    root.classList.toggle('music-playing', Boolean(playing && !loading));
    text('musicCaption', !active ? '等待播放' : recovering ? '正在自动换源…' : error ? '播放中断' :
      !playing ? '已暂停' : loading ? '正在加载…' : mobile ? '电脑正在播放' : '正在播放');
    text('musicNow', active?.title || '选择一首歌');
    $('musicNow').title = active?.title || '';
    text('musicArtist', active ? [active.artist, active.album].filter(Boolean).join(' · ') ||
      sources.find(s => s.id === active.sourceId)?.name || '原音播放' : '从本地或在线音乐源播放');
    text('musicQuality', active ? quality(active) || '原音播放' : '原音播放 · 不二次压缩');
    $('musicRoute').hidden = !active?.lxKey;
    if (active?.lxKey) $('musicRoute').querySelector('span').textContent =
      active.provider + ' · ' + active.lxName + (active.automatic ? ' · 自动' : '');
    const artwork = $('musicArtwork');
    if (artwork.dataset.cover !== (active?.cover || '')) {
      artwork.dataset.cover = active?.cover || '';
      artwork.hidden = true;
      if (active?.cover) artwork.src = active.cover;
      else artwork.removeAttribute('src');
    }
    $('musicMode').classList.toggle('single', mode === 'one');
    $('musicMode').classList.toggle('random', mode === 'shuffle');
    $('musicMode').innerHTML = mode === 'shuffle' ? icon('shuffle') : icon('refresh');
    title($('musicMode'), labels[mode] + '，点击切换模式');
    $('musicPrev').disabled = $('musicNext').disabled = $('musicStop').disabled = !active;
    $('musicToggle').disabled = !active && !matches.length;
    for (const id of mobile ? ['musicToggle'] : ['musicToggle','musicMiniToggle']) {
      $(id).innerHTML = icon(playing ? 'pause' : 'play');
      title($(id), playing ? '暂停' : error ? '重新播放' : '播放');
    }
    $('musicFailure').hidden = !error;
    $('musicFailure').querySelector('span').textContent = error || '';
    if (!adjusting) {
      $('musicLevel').value = snap?.volume ?? 80;
      text('musicPercent', $('musicLevel').value + '%');
    }
    $('musicMute').setAttribute('aria-pressed', String(Boolean(snap?.muted)));
    title($('musicMute'), snap?.muted ? '取消静音' : '静音');
    if (!mobile) {
      $('musicMini').hidden = !active;
      $('musicReturn').querySelector('span').textContent = (error ? '播放中断 · ' : '') + (active?.title || '');
    }
    highlight();
  }

  function update(state) {
    const changed = state.sessionId !== snap?.sessionId || !state.url;
    snap = state;
    active = state.protocol === 'Music' && state.url ? state.metadata?.music : null;
    if (state.url && !active) {
      if ($('musicDialog').open) $('musicDialog').close();
      if ($('lxDialog').open) $('lxDialog').close();
    }
    if (changed) {
      error = '';
      recovering = adjusting = seeking = false;
      loading = !!active && !mobile;
    }
    progress(state.position, state.duration);
    player();
  }
  function failure(session, message = '无法播放原音频，请检查音源或切换歌曲') {
    if (!active || session !== snap?.sessionId) return;
    recovering = false;
    error = message;
    player();
  }
  function message(event) {
    if (event.type === 'music-recovering' && event.data.sessionId === snap?.sessionId) {
      recovering = true;
      error = '';
      player();
    }
    if (event.type === 'music-resolving' && playController && !playController.signal.aborted &&
        (!pendingSong || event.data.id === pendingSong)) {
      const { attempt, source, type } = event.data;
      $('musicStatus').querySelector('span').textContent = (attempt > 1 ? '正在尝试' : '正在连接') + source + ' · ' + qualityNames[type] + '…';
      $('lxAbort').hidden = false;
    }
    if (event.type === 'music-changed' && visible()) {
      clearTimeout(debounce);
      debounce = setTimeout(() => load().catch(err => status(err.message, open)), 250);
    }
    if (event.type === 'music-error') failure(event.data.sessionId, event.data.message);
    if (event.type === 'progress' && active && event.data.sessionId === snap?.sessionId)
      progress(event.data.position, event.data.duration);
  }
  function open() {
    run(() => load(), sources.length ? '' : '正在读取曲库…');
  }
  window.MobileTVMusic = {
    open, update, message, failure,
    blocked: session => failure(session, '浏览器已阻止自动播放，请在电脑上点击播放'),
  };

  function control(action, options = {}) {
    if (!active && !['volume','mute'].includes(action)) return;
    const sessionId = snap?.sessionId;
    return api('/control', { action, sessionId, ...options }).catch(err => toast(err.message));
  }
  function prepare(id, body) {
    playController?.abort();
    const controller = playController = new AbortController();
    pendingSong = id;
    $('lxAbort').hidden = false;
    return api(body.direction ? '/step' : '/play', body, controller.signal).finally(() => {
      if (playController === controller) {
        playController = null;
        pendingSong = undefined;
        $('lxAbort').hidden = true;
      }
    });
  }
  function play(id, selected = sourceId, queueId = results?.queueId) {
    if (!id) return;
    if (selected === 'lx') {
      return run(() => prepare(id, { sourceId: 'lx', id, queueId }), '正在准备在线音频…');
    }
    return run(() => api('/play', { sourceId: selected, id }), '正在准备音频…');
  }
  function step(direction) {
    if (!active) return;
    const sessionId = snap.sessionId;
    return run(() => active?.sourceId === 'lx' ? prepare(null, { sessionId, direction }) :
      api('/step', { sessionId, direction }), '正在切换歌曲…');
  }
  function toggle() {
    if (!active) return play(matches[0]?.id);
    if (error) return play(active.id, active.sourceId, null);
    return control('toggle');
  }

  $('musicMode').onclick = () => {
    const next = ({loop:'one', one:'shuffle', shuffle:'loop'})[mode];
    run(async () => {
      await api('/mode', { mode: next });
      mode = next;
      player();
      toast(labels[mode]);
    });
  };
  $('musicStop').onclick = () => control('stop');
  $('musicToggle').onclick = $('musicRetry').onclick = toggle;
  $('musicNext').onclick = () => step(1);
  $('musicPrev').onclick = () => step(-1);
  $('musicPlayAll').onclick = () => play(matches[0]?.id);
  $('musicMute').onclick = () => control('mute', { muted: !snap?.muted });
  $('musicLevel').oninput = event => { adjusting = true; text('musicPercent', event.target.value + '%'); };
  $('musicLevel').onchange = event => {
    adjusting = false;
    control('volume', { volume: Number(event.target.value) });
  };
  $('musicSeek').oninput = event => { seeking = true; text('musicTime', time(event.target.value)); };
  $('musicSeek').onchange = event => {
    seeking = false;
    control('seek', { position: Number(event.target.value) });
  };
  $('musicSources').onchange = event => select(event.target.value);
  $('musicArtwork').onload = () => { $('musicArtwork').hidden = false; };
  $('musicArtwork').onerror = () => { $('musicArtwork').hidden = true; };
  $('musicOnline').onclick = () => { select('lx'); if (!mobile) $('lxKeyword').focus(); };
  $('musicShelf').onclick = () => {
    if (online()) select(sources.find(s => s.id === previousSource)?.id || 'local');
  };
  $('lxSource').onclick = $('musicRoute').onclick = chooseSource;
  $('lxClose').onclick = () => $('lxDialog').close();
  $('musicOpenLX').onclick = () => { $('musicDialog').close(); chooseSource(); };
  $('lxQuality').onchange = async event => {
    const value = event.target.value;
    if (await applyChoice(lx.source, value)) toast('下次播放使用' + qualityNames[value]);
  };
  $('lxPlatform').onchange = () => {
    syncOnline();
    if ($('lxKeyword').value.trim()) searchOnline();
  };
  $('lxSearchForm').onsubmit = event => { event.preventDefault(); searchOnline(); };
  $('lxKeyword').oninput = () => {
    searchController?.abort();
    if ($('lxKeyword').value.trim() !== results?.keyword) $('lxPages').hidden = true;
  };
  $('lxSearch').onclick = event => {
    if (!searchController || searchController.signal.aborted) return;
    event.preventDefault();
    searchController.abort();
    render();
  };
  $('lxPrevious').onclick = () => { if (results?.page > 1) searchOnline(results.page - 1); };
  $('lxNext').onclick = () => { if (results?.more) searchOnline(results.page + 1); };
  $('lxQueue').onclick = () => {
    if (!lx?.queue) return;
    searchController?.abort();
    useQueue(lx.queue);
    status();
    render();
    $('musicList').querySelector('.is-current')?.scrollIntoView({ block: 'nearest' });
  };
  $('lxAbort').onclick = () => {
    searchController?.abort();
    playController?.abort();
    operation++;
    status();
    render();
  };
  $('musicRefresh').onclick = () => refresh();
  $('musicSearch').oninput = () => { page = 0; render(); };
  $('musicRemove').onclick = () => removeMusic();
  if (!mobile) {
    const video = $('tvVideo');
    video.addEventListener('waiting', () => { if (active && !error) { loading = true; player(); } });
    video.addEventListener('playing', () => { if (active) { loading = false; error = ''; player(); } });
    document.addEventListener('keydown', event => {
      if (!active || !visible() || event.defaultPrevented || event.repeat || event.ctrlKey || event.metaKey ||
          event.altKey || event.isComposing || document.querySelector('dialog[open]') ||
          event.target.closest('input, textarea, select, [contenteditable]')) return;
      if (['n','p'].includes(event.key.toLowerCase())) {
        event.preventDefault();
        step(event.key.toLowerCase() === 'n' ? 1 : -1);
      }
    });
  }
  $('musicAdd').onclick = () => {
    text('musicFormError', '');
    updateImport();
    $('musicDialog').showModal();
    $('musicAddress').focus();
  };
  $('musicCancel').onclick = () => $('musicDialog').close();
  $('musicDialog').onclose = () => formController?.abort();
  function updateImport() {
    const isLX = /\/pdone\/lx-music-source(?:\/|$|\?)/i.test($('musicAddress').value.trim());
    $('musicNameField').hidden = isLX;
    if (!$('musicSubmit').disabled) text('musicSubmit', isLX ? '选用洛雪音源' : '添加到曲库');
  }
  $('musicAddress').oninput = () => {
    text('musicFormError', '');
    updateImport();
  };
  $('musicForm').onsubmit = async event => {
    event.preventDefault();
    const controller = formController = new AbortController();
    const submit = $('musicSubmit');
    submit.disabled = true;
    submit.textContent = '正在读取音乐源…';
    text('musicFormError', '');
    try {
      const result = await api('/source', { name: $('musicName').value.trim(), url: $('musicAddress').value.trim() }, controller.signal);
      $('musicForm').reset();
      $('musicDialog').close();
      $('musicSearch').value = '';
      if (result.lx) {
        await run(() => load('lx'));
        toast('已选择' + result.name + '，可在线搜歌');
        if (!mobile) $('lxKeyword').focus();
      } else {
        await run(() => load(result.id));
        toast('音乐源已添加，共 ' + result.count + ' 首');
      }
    } catch (err) {
      if (!controller.signal.aborted) text('musicFormError', err.message);
    } finally {
      submit.disabled = false;
      updateImport();
    }
  };

  async function picked(info) {
    if (info?.canceled) return;
    if (info?.error) throw new Error(info.error);
    if (!info?.count) throw new Error(info?.skipped ? '文件已在曲库中或不可读' : '没有找到支持的音频文件');
    $('musicSearch').value = '';
    await load('local');
    toast('已添加 ' + info.count + ' 首' + (info.skipped ? '，跳过 ' + info.skipped + ' 个文件' : ''));
  }
  function choose(kind) {
    const input = $(kind === 'folder' ? 'musicDirInput' : 'musicFileInput');
    if (mobile || !window.mobileTVChooseMusic) return input.click();
    run(async () => {
      const result = await window.mobileTVChooseMusic(kind);
      if (result?.fallback) input.click();
      else await picked(result);
    }, '正在选择音乐…');
  }
  $('musicFiles').onclick = () => choose('files');
  if (!mobile) $('musicFolder').onclick = () => choose('folder');

  async function upload(event) {
    const files = Array.from(event.target.files).filter(file => formats.split(',').some(ext => file.name.toLowerCase().endsWith(ext)));
    event.target.value = '';
    if (!files.length) return status('没有找到支持的音频文件，请重新选择');
    const buttons = [$('musicFiles'), $('musicFolder'), $('musicEmptyAction')].filter(Boolean);
    buttons.forEach(button => { button.disabled = true; });
    let count = 0, failed = '';
    try {
      for (const [index, file] of files.entries()) {
        status('正在保存到电脑 · ' + (index + 1) + ' / ' + files.length + ' · ' + file.name);
        const form = new FormData();
        form.set('file', file);
        try {
          const info = await api('/upload', form);
          if (!count && mobile) await play(info.firstId, 'local');
          count++;
        } catch (err) { failed = err.message; }
      }
      if (count) await picked({ count });
      status(failed ? (files.length - count) + ' 首未添加，' + failed : '');
    } catch (err) { status(err.message, open); }
    finally { buttons.forEach(button => { button.disabled = false; }); }
  }
  $('musicFileInput').onchange = $('musicDirInput').onchange = upload;
  player();
})();
