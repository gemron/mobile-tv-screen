(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const state = { config: null, mode: 'cast', site: '', category: '', keyword: '', filters: {}, filterDefinitions: {}, page: 1, pages: 1, detail: null, line: 0, channels: [], channelLimit: 300, liveSource: '', playback: null, request: 0, fetching: null };
  const toast = (message, error) => window.MobileTVUI?.toast(message, error?.domain || error?.redirects?.length ? error : undefined);
  const node = (tag, className, value) => { const element = document.createElement(tag); if (className) element.className = className; if (value != null) element.textContent = value; return element; };
  const option = (value, label, disabled = false) => { const element = node('option', '', label); element.value = value; element.disabled = disabled; return element; };
  const artworkUrl = value => window.MobileTVArtwork.url(value, location.href);
  const status = (message, error = false, details) => {
    $('libraryStatus').textContent = message;
    state.statusDetails = error ? details : undefined;
    if (error) $('libraryStatus').append(window.MobileTVUI.errorActions(message, details));
    $('libraryStatus').classList.toggle('error', error);
    $('libraryApiSearch').hidden = !error || !state.verifyUrl || state.mode !== 'vod';
    $('libraryVerify').hidden = !error || !state.verifyUrl;
    $('libraryVerifyRetry').hidden = !error;
  };
  state.shelf = 'browse'; state.collection = { history: [], favorites: [] };
  state.playerVisible = document.body.classList.contains('casting-active');
  function browseViewport() {
    if (state.mode === 'cast') return $('standbyView');
    if (state.mode === 'music') return $('musicView');
    if (state.shelf !== 'browse') return $('libraryCollectionScroll');
    return $(state.mode === 'live' ? 'libraryChannelScroll' : 'libraryResultsScroll');
  }
  function captureBrowseView(focus = document.activeElement) {
    const saved = {};
    for (const key of ['config', 'mode', 'shelf', 'site', 'category', 'keyword', 'filters', 'filterDefinitions', 'page', 'pages', 'liveSource', 'channels', 'channelLimit', 'drawerSource']) saved[key] = state[key];
    return { saved, scrollTop: browseViewport().scrollTop, libraryScrollTop: $('libraryView').scrollTop, focus, collectionId: focus?.dataset?.collectionId,
      channelId: focus?.closest?.('.live-channel-row')?.dataset.channel,
      search: $('librarySearch').value, all: $('librarySearchAll').checked,
      liveSearch: $('libraryLiveSearch').value, liveGroup: $('libraryLiveGroup').value,
      status: $('libraryStatus').firstChild?.textContent || '', statusError: $('libraryStatus').classList.contains('error'),
      details: state.statusDetails };
  }
  async function restoreBrowseView(view, epoch) {
    const current = () => !state.playerVisible && state.viewEpoch === epoch;
    // A fast return may beat the config fetch for a cross-subscription resume.
    const kind = view.playbackKind || sourceKind();
    const previousId = selectedSourceId(kind, view.saved.config);
    const sourceChanged = (view.playbackSource || selectedSourceId(kind)) !== previousId;
    if (sourceChanged && previousId) {
      $('libraryView').inert = true;
      try {
        const config = await api('/sources/select', { id: previousId, kind });
        if (!current()) return;
        renderConfig(config); view.saved.config = config;
      } catch (error) { if (current()) toast(error.message); return; }
      finally { $('libraryView').inert = false; }
    }
    if (!current()) return;
    Object.assign(state, view.saved);
    renderSourceControls();
    $('librarySite').value = state.site; $('libraryLiveSource').value = state.liveSource;
    $('librarySearch').value = view.search; $('librarySearchAll').checked = view.all;
    $('libraryLiveSearch').value = view.liveSearch; $('libraryLiveGroup').value = view.liveGroup;
    $('standbyView').hidden = state.mode !== 'cast'; $('libraryView').hidden = state.mode === 'cast' || state.mode === 'music';
    $('musicView').hidden = state.mode !== 'music';
    if (state.mode === 'music') window.MobileTVMusic?.open();
    window.MobileTVUI?.updateTitle?.({ section: ({ cast: '投屏', vod: '影视片库', live: '直播电视', music: '音乐' })[state.mode] });
    for (const button of document.querySelectorAll('[data-library-nav]')) { const active = button.dataset.libraryNav === state.mode; button.classList.toggle('active', active); button.setAttribute('aria-pressed', String(active)); }
    renderShelf(); syncSearchUi(); status(view.status, view.statusError, view.details);
    if (state.shelf !== 'browse') refreshCollection().catch(error => toast(error.message));
    requestAnimationFrame(() => {
      if (!current()) return;
      let focus = view.focus;
      if (!focus?.isConnected && view.collectionId) focus = [...$('libraryCollectionList').querySelectorAll('.collection-open')].find(button => button.dataset.collectionId === view.collectionId);
      if (!focus?.isConnected && view.channelId) focus = [...$('libraryChannelList').children].find(row => row.dataset.channel === view.channelId)?.querySelector('.live-channel');
      if (focus?.isConnected) focus.focus({ preventScroll: true });
      $('libraryView').scrollTop = view.libraryScrollTop;
      browseViewport().scrollTop = view.scrollTop;
    });
  }
  window.MobileTVLibraryView = {
    isSelectingEpisode() { return Boolean(state.episodeRequest || $('libraryDetail').open); },
    setPlaybackActive(active) {
      if (!active && state.playerVisible) cancelEpisodeRequest();
      if (active && currentPlayback()) updateControls();
      if (active === state.playerVisible) return;
      state.playerVisible = active; const epoch = state.viewEpoch = (state.viewEpoch || 0) + 1;
      if (active) { state.returnView = state.launchView || ($('libraryDetail').open && state.detailView) || (state.config ? captureBrowseView() : null); state.launchView = null; }
      else { const view = state.returnView; state.returnView = null; if (view) restoreBrowseView(view, epoch); }
    },
  };
  async function api(route, body, signal) {
    const response = await fetch('/api/library' + route, { ...(body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }), signal });
    const result = await response.json();
    signal?.throwIfAborted();
    if (!response.ok) {
      if (result.code === 'SOURCE_REGION_BLOCKED') state.verifyUrl = '';
      else if (result.verifyUrl && !route.startsWith('/accounts')) state.verifyUrl = result.verifyUrl;
      throw Object.assign(new Error(result.error || '操作失败，请重试'), {
        code: result.code, domain: result.domain, redirects: result.redirects, verifyUrl: result.verifyUrl, requiresSave: result.requiresSave,
        saveFile: result.saveFile, capacityLimited: result.capacityLimited,
      });
    }
    return result;
  }
  function begin() {
    cancelEpisodeRequest();
    state.fetching?.abort();
    $('libraryCancelSearch').hidden = true;
    state.fetching = new AbortController();
    return { id: ++state.request, signal: state.fetching.signal };
  }

  // Keep the space reserved for results, and skip the loading animation on cache hits.
  function startBrowse(message, live = false) {
    const request = begin();
    const grid = $(live ? 'libraryChannelList' : 'libraryResults');
    if (live) {
      state.channels = [];
      state.drawerSource = '';
      $('libraryMoreChannels').hidden = true;
      $('libraryLiveGroup').disabled = true;
      $('libraryLiveGroup').replaceChildren(option('', '全部分组'));
    } else {
      grid.classList.remove('is-schedule');
      $('libraryScheduleFilters').hidden = true;
      $('libraryPager').hidden = true;
    }
    grid.setAttribute('aria-busy', 'true');
    grid.replaceChildren();
    grid.parentElement.scrollTop = 0;
    status(message);
    const timer = setTimeout(() => {
      const skeletons = Array.from({ length: live ? 12 : 8 }, () => {
        const item = node('div', 'source-skeleton');
        item.setAttribute('aria-hidden', 'true');
        return item;
      });
      grid.replaceChildren(...skeletons);
    }, 140);
    request.finish = () => {
      clearTimeout(timer);
      grid.removeAttribute('aria-busy');
      if (live) $('libraryLiveGroup').disabled = false;
      request.signal.removeEventListener('abort', request.finish);
    };
    request.signal.addEventListener('abort', request.finish);
    return request;
  }

  function report(error) {
    if (error.name === 'AbortError') return;
    if (!error.verifyUrl) state.verifyUrl = '';
    status(error.message, true, error);
  }
  function placeholder(message) { $('libraryResults').classList.remove('is-schedule'); $('libraryScheduleFilters').hidden = true; $('libraryResults').replaceChildren(node('div', 'library-empty', message)); $('libraryPager').hidden = true; }
  function subscriptionPrompt(container, live = false) {
    const panel = node('div', 'library-empty library-setup');
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('class', 'icon');
    icon.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(icon.namespaceURI, 'use');
    use.setAttribute('href', '/icons.svg#' + (live ? 'screen' : 'play'));
    icon.append(use);
    const content = node('div', 'library-setup-content');
    const configured = Boolean(selectedSourceId(live ? 'live' : 'vod'));
    const other = live ? state.site : state.liveSource;
    const label = live ? '直播源' : '影视片源';
    content.append(icon, node('h2', '', configured ? '当前订阅没有可用的' + label : '添加' + label));
    if (configured) {
      const manage = node('button', 'btn', '管理订阅');
      manage.addEventListener('click', () => $('libraryManageSources').click());
      content.append(manage);
      if (other) {
        const switchMode = node('button', 'btn', live ? '浏览影视片库' : '查看直播频道');
        switchMode.addEventListener('click', () => navigateTo(live ? 'vod' : 'live'));
        content.append(switchMode);
      }
    } else {
      content.append(node('p', '', live ? '支持 M3U、TXT 和 JSON 直播列表。' : '导入 TVBox 或兼容订阅，即可浏览分类、搜索影片和选集。'));
      const form = node('form', 'subscription-entry');
      const input = node('input', 'input-box');
      input.type = 'url';
      input.required = true;
      input.autocomplete = 'off';
      input.placeholder = live ? '粘贴直播列表地址' : '粘贴影视订阅地址';
      input.setAttribute('aria-label', input.placeholder);
      const submit = node('button', 'btn btn-primary', '添加订阅');
      form.append(input, submit);
      form.addEventListener('submit', event => {
        event.preventDefault();
        importSource(input.value, '');
      });
      content.append(form);
    }
    panel.append(content);
    container.replaceChildren(panel);
  }
  function syncSearchUi() {
    const site = state.config?.sites.find(item => item.key === state.site);
    const scope = $('librarySearchAll');
    if (site?.discovery) scope.checked = true;
    scope.disabled = Boolean(site?.discovery);
    scope.parentElement.title = scope.disabled ? '片单只提供推荐，搜索会查找全部可用片源' : '关闭后只搜索当前片源';
    $('librarySite').title = site?.name || '';
    const hint = $('librarySearchHint');
    hint.textContent = state.keyword ? '“' + state.keyword + '” · ' + (scope.checked ? '全部片源' : site?.name || '当前片源') : '';
    hint.title = hint.textContent;
    $('libraryResetSearch').hidden = !state.keyword;
    $('libraryCategories').hidden = Boolean(state.keyword);
    if (state.keyword) $('libraryFilters').hidden = true;
  }

  function setMode(mode) {
    if (state.mode !== mode) {
      begin();
      $('librarySourceName').value = '';
    }
    state.mode = mode;
    window.MobileTVUI?.updateTitle?.({ section: ({ cast: '投屏', vod: '影视片库', live: '直播电视', music: '音乐' })[mode] || 'MobileTV' });
    $('standbyView').hidden = mode !== 'cast'; $('libraryView').hidden = mode === 'cast' || mode === 'music';
    $('musicView').hidden = mode !== 'music';
    if (mode === 'music') window.MobileTVMusic?.open();
    $('libraryVod').hidden = mode !== 'vod'; $('libraryLive').hidden = mode !== 'live';
    for (const button of document.querySelectorAll('[data-library-nav]')) { const active = button.dataset.libraryNav === mode; button.classList.toggle('active', active); button.setAttribute('aria-pressed', String(active)); }
    try { localStorage.setItem('mobiletv-section', mode); } catch {}
    state.shelf = 'browse'; renderShelf();
    if (mode === 'cast' || mode === 'music') return;
    $('libraryTitle').textContent = mode === 'live' ? '直播电视' : '影视片库';
    renderSourceControls();
    if (mode === 'live') loadChannels();
    else loadHome();
  }

  function sourceKind() { return state.mode === 'live' ? 'live' : 'vod'; }
  function selectedSourceId(kind = sourceKind(), config = state.config) {
    return kind === 'live' ? config?.liveId : config?.sourceId;
  }
  function savedSources(kind = sourceKind()) {
    return (kind === 'live' ? state.config?.liveSubscriptions : state.config?.sources) || [];
  }

  function renderSourceControls() {
    const config = state.config;
    if (!config) return;
    const live = sourceKind() === 'live', label = live ? '直播' : '点播';
    const sources = savedSources(), selector = $('librarySavedSource');
    const active = selectedSourceId();
    $('librarySourceLabel').textContent = label + '订阅';
    selector.setAttribute('aria-label', label + '订阅地址');
    selector.hidden = !sources.length;
    selector.replaceChildren(...sources.map(item => option(item.id, item.name)));
    selector.value = active || '';
    selector.title = selector.selectedOptions[0]?.textContent || '';
    const manage = $('libraryManageSources');
    manage.title = label + '订阅管理';
    manage.setAttribute('aria-label', manage.title);
    manage.querySelector('span').textContent = live ? '直播源管理' : '片源管理';
    $('librarySourcesTitle').textContent = manage.title;
    $('librarySourceScope').textContent = live ? '直播订阅和线路独立保存。' : '点播订阅和站点配置独立保存。';
    $('librarySourceUrl').value = sources.find(item => item.id === active)?.url || '';
    $('librarySourceUrl').placeholder = live ? 'M3U、TXT 或 JSON 直播订阅地址' : 'TVBox 或兼容点播订阅地址';
    $('librarySourceUrl').setAttribute('aria-label', label + '订阅网址');
    $('libraryExportFile').disabled = !sources.length;
    $('libraryVodActions').hidden = live;
    $('libraryCompatibilityDetails').hidden = live || !config.sites.some(site => !site.supported);
    $('libraryCompatibility').textContent = live
      ? (active ? '当前订阅有 ' + config.lives.length + ' 组直播源' : '支持 M3U、TXT 和 JSON 直播列表')
      : (active ? config.sites.length + ' 个站点 · ' + config.sites.filter(site => site.supported).length + ' 个已接入' : '支持 TVBox 配置和兼容点播接口');
    const repositories = live ? config.liveRepositories : config.repositories;
    $('libraryRepositories').replaceChildren();
    $('libraryRepositories').hidden = !repositories?.length;
    for (const item of repositories || []) {
      const button = node('button', 'btn', item.name);
      button.type = 'button';
      button.addEventListener('click', () => importSource(item.url));
      $('libraryRepositories').append(button);
    }
    renderSavedSources();
  }

  function renderConfig(config) {
    const liveChanged = state.config?.liveId !== config.liveId;
    const vodChanged = state.config?.sourceId !== config.sourceId;
    state.config = config;
    renderSourceControls();
    $('librarySiteSettings').disabled = $('librarySiteBrowser').disabled = !config.sites.some(site => site.supported);
    const supported = config.sites.filter(site => site.supported);
    const siteSelect = $('librarySite'); siteSelect.replaceChildren();
    for (const site of [...supported, ...config.sites.filter(item => !item.supported)]) siteSelect.append(option(site.key, site.name + (site.supported ? '' : '（待适配）'), !site.supported));
    state.site = !vodChanged && supported.some(item => item.key === state.site) ? state.site : supported[0]?.key || ''; siteSelect.value = state.site;
    if (vodChanged) $('librarySearchAll').checked = Boolean(supported.find(item => item.key === state.site)?.discovery);
    const liveSelect = $('libraryLiveSource'); liveSelect.replaceChildren();
    for (const source of config.lives) liveSelect.append(option(source.key, source.name + (source.supported ? '' : '（待适配）'), !source.supported));
    if (liveChanged) {
      state.liveSource = '';
      try { state.liveSource = localStorage.getItem('mobiletv-live-list-' + config.liveId) || ''; } catch {}
    }
    state.liveSource = config.lives.some(item => item.key === state.liveSource && item.supported) ? state.liveSource : config.lives.find(item => item.supported)?.key || ''; liveSelect.value = state.liveSource;
    updateLiveResume();
    $('libraryParser').replaceChildren(option('', '自动 / 直链播放'), ...config.parsers.map(item => option(item.key, item.name + (item.supported === false ? '（待移植）' : item.type === 0 ? '（网页）' : '（JSON）'),item.supported===false)));
    const pending = config.sites.filter(site => !site.supported);
    $('libraryUnsupported').replaceChildren(...pending.map(site => { const row = node('div', 'compatibility-row'); row.append(node('strong', '', site.name), node('span', '', site.reason)); return row; }));
  }

  function importSource(url, name = $('librarySourceName').value.trim()) {
    if (!url.trim()) { $('librarySourceUrl').focus(); return; }
    return changeSubscription('/config', { url: url.trim(), name }, '正在读取订阅…');
  }
  function switchSource(id) {
    return changeSubscription('/sources/select', { id }, '正在切换订阅…');
  }
  async function changeSubscription(route, body, message) {
    if (state.changingSubscription) return;
    state.changingSubscription = true;
    const dialog = $('librarySourcesDialog');
    const feedback = $('librarySourceStatus');
    const kind = sourceKind();
    const controls = [$('librarySavedSource'), $('libraryImport'), $('libraryImportFile'), $('libraryExportFile'),
      $('libraryConfirmRestore'), $('libraryCancelRestore'), ...document.querySelectorAll('.subscription-entry button')];
    for (const control of controls) control.disabled = true;
    $('librarySavedSources').inert = $('libraryRepositories').inert = true;
    const selecting = route === '/sources/select';
    if (selecting) $('libraryView').inert = true;
    feedback.classList.remove('error');
    feedback.textContent = message;
    if (!dialog.open) status(message);
    // Only lock the selector while the local configuration changes. A slow
    // upstream home page must remain interruptible by the next selection.
    try {
      const config = await api(route, { ...body, kind });
      renderConfig(config);
      resetSourceView(kind);
      if (dialog.open) dialog.close();
      if (route === '/sources/restore') toast((kind === 'live' ? '直播' : '点播') + '订阅已导入');
      if (state.mode === 'vod') loadHome();
      if (state.mode === 'live') loadChannels();
    } catch (error) {
      $('librarySavedSource').value = selectedSourceId() || '';
      feedback.classList.add('error');
      feedback.textContent = error.message;
      if (error.domain) feedback.append(window.MobileTVUI.errorActions(error.message, error));
      if (!dialog.open) {
        status(error.message);
        if (error.domain) {
          state.statusDetails = error;
          $('libraryStatus').append(window.MobileTVUI.errorActions(error.message, error));
        }
        $('libraryStatus').classList.add('error');
        if (state.mode === 'cast') toast(error.message, error);
      }
    } finally {
      if (selecting) $('libraryView').inert = false;
      state.changingSubscription = false;
      for (const control of controls) control.disabled = false;
      $('libraryExportFile').disabled = !savedSources().length;
      $('librarySavedSources').inert = $('libraryRepositories').inert = false;
    }
  }

  function resetSourceView(kind) {
    begin();
    $('librarySourceName').value = '';
    if (kind === 'live') {
      state.channels = [];
      state.drawerSource = $('libraryLiveSearch').value = '';
      state.liveFavorites = false;
      $('libraryLiveFavorites').setAttribute('aria-pressed', 'false');
      $('libraryChannelList').replaceChildren();
    } else {
      state.category = state.keyword = state.verifyUrl = '';
      state.filters = {};
      resetSearchView();
      $('librarySearch').value = '';
      $('libraryCategories').replaceChildren();
      $('libraryFilters').hidden = $('libraryScheduleFilters').hidden = $('libraryPager').hidden = true;
      $('libraryResults').replaceChildren();
    }
    state.shelf = 'browse';
    renderShelf();
  }

  function renderSavedSources() {
    $('librarySavedSources').replaceChildren();
    const kind = sourceKind();
    for (const source of savedSources(kind)) {
      const row = node('div', 'saved-source'), name = node('input', 'input-box'), meta = node('span', 'saved-source-url', source.url), actions = node('div', 'saved-source-actions');
      row.classList.toggle('current', source.id === selectedSourceId(kind));
      name.value = source.name; name.maxLength = 80; name.setAttribute('aria-label', '订阅名称：' + source.name); meta.title = source.url;
      const use = node('button', 'btn', source.id === selectedSourceId(kind) ? '使用中' : '切换'), save = node('button', 'btn', '改名'), remove = node('button', 'text-button', '移除');
      use.type = save.type = remove.type = 'button'; use.disabled = remove.disabled = source.id === selectedSourceId(kind);
      use.addEventListener('click', () => switchSource(source.id));
      save.addEventListener('click', async () => { try { renderConfig(await api('/sources/rename', { kind, id: source.id, name: name.value })); $('librarySourceStatus').textContent = '名称已保存'; } catch (error) { $('librarySourceStatus').textContent = error.message; } });
      remove.addEventListener('click', async () => { try { renderConfig(await api('/sources/remove', { kind, id: source.id })); } catch (error) { $('librarySourceStatus').textContent = error.message; } });
      actions.append(use, save, remove); row.append(name, meta, actions); $('librarySavedSources').append(row);
    }
  }
  async function refreshCollection() { state.collection = await api('/collection'); renderCollectionCounts(); if (state.shelf !== 'browse' && !state.playerVisible) renderCollection(); }
  function renderCollectionCounts() {
    $('libraryHistoryCount').textContent = state.collection.history.length; $('libraryFavoriteCount').textContent = state.collection.favorites.length;
    updateFavoriteButtons();
    updateLiveResume();
  }
  function lastLiveChannel() {
    return state.collection.history.find(item => item.kind === 'live' && item.sourceId === state.config?.liveId && item.sourceKey === state.liveSource &&
      state.config?.lives.some(src => src.supported && src.key === item.sourceKey));
  }
  function updateLiveResume() {
    const last = lastLiveChannel();
    $('libraryLiveResume').hidden = !state.liveSource;
    $('libraryLiveResume').textContent = last ? '继续观看 · ' + last.title : '播放第一台';
  }
  function renderShelf() {
    $('libraryVod').hidden = state.mode !== 'vod' || state.shelf !== 'browse'; $('libraryLive').hidden = state.mode !== 'live' || state.shelf !== 'browse'; $('libraryCollection').hidden = state.shelf === 'browse';
    // Keep the single live region beside the controls that triggered the request.
    if (!$('libraryVod').hidden) $('libraryResetSearch').before($('libraryStatusRow'));
    else $('libraryCollection').before($('libraryStatusRow'));
    for (const button of document.querySelectorAll('[data-library-shelf]')) { const active = button.dataset.libraryShelf === state.shelf; button.classList.toggle('active', active); button.setAttribute('aria-pressed', String(active)); }
    if (state.shelf !== 'browse') {
      status('');
      if (state.collectionShelf !== state.shelf) { state.collectionShelf = state.shelf; state.collectionQuery = ''; $('libraryCollectionSearch').value = ''; }
      renderCollection();
    }
  }
  const timeLabel = seconds => { seconds = Math.floor(Number(seconds) || 0); return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`; };
  function renderCollection() {
    const focusedId = document.activeElement?.dataset?.collectionId;
    const history = state.shelf === 'history', list = state.collection[history ? 'history' : 'favorites'];
    const rawQuery = String(state.collectionQuery || '').trim(), terms = rawQuery ? rawQuery.toLowerCase().split(/\s+/).filter(Boolean) : [];
    const searchInput = $('libraryCollectionSearch');
    searchInput.placeholder = history ? '搜索片名、集数或频道' : '搜索收藏的影片或频道';
    searchInput.hidden = !list.length && !rawQuery;
    const filtered = terms.length ? list.filter(item => {
      const source = savedSources(item.kind).find(s => s.id === item.sourceId);
      const site = state.config?.sites?.find(s => s.key === item.siteKey);
      const hay = [item.title, item.episode, item.lineName, item.group, site?.name, source?.name, item.kind === 'live' ? '直播' : ''].filter(Boolean).join(' ').toLowerCase();
      return terms.every(term => hay.includes(term));
    }) : list;
    $('libraryCollectionNote').textContent = terms.length
      ? `找到 ${filtered.length} / ${list.length} 条${history ? '播放记录' : '收藏'}`
      : history ? '保留最近 200 条记录 · 点击继续观看' : '影片与频道收藏 · 仅保存在本机';
    $('libraryClearHistory').hidden = !history || !list.length;
    $('libraryCollectionList').replaceChildren();
    if (!filtered.length) {
      $('libraryCollectionList').append(node('div', 'library-empty', terms.length
        ? `没有匹配“${rawQuery}”的${history ? '播放记录' : '收藏'}。`
        : history ? '还没有播放记录，开始观看后会自动保留进度。' : '还没有收藏，可在影片详情或频道旁点击 ☆。'));
      return;
    }
    for (const item of filtered) {
      const card = node('article', 'collection-card'), open = node('button', 'collection-open'), body = node('div', 'collection-info'), picture = artworkUrl(item.picture), poster = node('div', 'collection-poster', item.kind === 'live' ? 'TV' : '▶');
      open.type = 'button'; open.title = item.title; open.dataset.collectionId = item.id;
      if (picture) { const image = node('img'); image.alt = ''; image.loading = 'lazy'; image.referrerPolicy = 'no-referrer'; image.src = picture; image.addEventListener('error', () => { poster.textContent = item.kind === 'live' ? 'TV' : '▶'; }); poster.replaceChildren(image); }
      const source = savedSources(item.kind).find(source => source.id === item.sourceId);
      body.append(node('strong', '', item.title), node('span', '', [item.kind === 'live' ? '直播' : item.episode, source?.name || '订阅已移除'].filter(Boolean).join(' · ')));
      if (history && item.kind === 'vod') { body.append(node('small', '', item.duration > 0 && item.position >= item.duration - Math.min(20, item.duration * .05) ? '已看完 · 重新播放' : '看到 ' + timeLabel(item.position))); if (item.duration > 0) { const track = node('div', 'collection-progress'), fill = node('i'); fill.style.width = Math.min(100, 100 * item.position / item.duration) + '%'; track.append(fill); body.append(track); } }
      open.append(poster, body); open.disabled = !source; open.addEventListener('click', () => history || item.kind === 'live' ? resumeItem(item.id, !history, open) : openFavorite(item, open));
      const remove = node('button', 'collection-remove', '×'); remove.type = 'button'; remove.setAttribute('aria-label', (history ? '删除记录：' : '取消收藏：') + item.title);
      remove.addEventListener('click', async () => { try { state.collection = await api('/collection/remove', { kind: state.shelf, id: item.id }); renderCollectionCounts(); renderCollection(); } catch (error) { toast(error.message); } });
      card.append(open, remove); $('libraryCollectionList').append(card);
    }
    if (focusedId) [...$('libraryCollectionList').querySelectorAll('.collection-open')].find(button => button.dataset.collectionId === focusedId)?.focus({ preventScroll: true });
  }
  async function openFavorite(item, button) {
    const view = captureBrowseView(button);
    view.playbackKind = 'vod';
    button.disabled = true;
    try {
      if (item.sourceId !== state.config?.sourceId) renderConfig(await api('/sources/select', { kind: 'vod', id: item.sourceId }));
      await showDetail(item.vodId, false, item.title, item.siteKey, view);
    } catch (error) { report(error); toast(error.message); }
    finally { button.disabled = false; }
  }
  async function resumeItem(id, favorite = false, button) {
    cancelEpisodeRequest();
    const view = captureBrowseView(button); if (state.playerVisible) state.returnView = view; else state.launchView = view;
    const item = state.collection[favorite ? 'favorites' : 'history'].find(entry => entry.id === id);
    view.playbackSource = item?.sourceId;
    view.playbackKind = item?.kind;
    const result = await requestPlayback({
      button, title: [item?.title, item?.episode].filter(Boolean).join(' · ') || '继续观看',
      message: '正在读取播放地址', path: '/resume', body: { id, favorite },
      retry: () => resumeItem(id, favorite, button),
    });
    if (!result) return;
    try {
      if (result.playback.sourceId !== selectedSourceId(result.playback.kind)) {
        const config = await api('/config');
        if (view !== state.returnView && view !== state.launchView) return;
        state.channels = []; state.drawerSource = ''; renderConfig(config);
      }
      await refreshCollection();
    } catch (error) { report(error); }
  }
  function isFavorite(selection) { return state.collection.favorites.some(item => item.sourceId === (selection.sourceId || selectedSourceId(selection.kind)) && item.kind === selection.kind && (item.kind === 'live' ? item.sourceKey === selection.sourceKey && item.channelId === selection.channelId : item.siteKey === selection.siteKey && String(item.vodId) === String(selection.vodId))); }
  function updateFavoriteButtons() {
    const detail = { kind: 'vod', siteKey: state.detailSite || state.site, vodId: state.detail?.id };
    for (const [button, selection] of [[$('libraryDetailFavorite'), detail], [$('libraryPlayerFavorite'), currentPlayback()]]) if (selection) { const saved = isFavorite(selection); button.textContent = saved ? '★ 已收藏' : '☆ 收藏'; button.setAttribute('aria-pressed', String(saved)); }
  }
  async function toggleFavorite(selection, button) {
    if (!selection) return; if (button) button.disabled = true;
    try { state.collection = await api('/favorites', { ...selection, saved: !isFavorite(selection) }); renderCollectionCounts(); if (state.channels.length) renderChannels(); renderDrawer(); }
    catch (error) { toast(error.message); }
    finally { if (button) button.disabled = false; }
  }

  function renderCategories(classes) {
    $('libraryCategories').replaceChildren();
    for (const category of [{ id: '', name: '推荐' }, ...classes]) {
      const button = node('button', 'category-pill' + (state.category === category.id ? ' active' : ''), category.name); button.type = 'button';
      button.setAttribute('aria-pressed', String(state.category === category.id));
      button.title = category.name;
      button.addEventListener('click', () => {
        state.category = category.id;
        state.keyword = '';
        state.filters = {};
        renderFilters();
        $('librarySearch').value = '';
        for (const item of $('libraryCategories').children) {
          item.classList.toggle('active', item === button);
          item.setAttribute('aria-pressed', String(item === button));
        }
        if (!category.id) loadHome();
        else loadList(1);
      });
      $('libraryCategories').append(button);
    }
  }

  function renderFilters() {
    const definitions = state.filterDefinitions[state.category] || [];
    $('libraryFilters').replaceChildren(); $('libraryFilters').hidden = !definitions.length;
    for (const field of definitions.slice(0, 12)) {
      if (!field.key || !Array.isArray(field.value)) continue;
      const label = node('label', '', field.name || field.key), select = node('select', 'library-select');
      for (const choice of field.value.slice(0, 1000)) select.append(option(String(choice.v ?? ''), String(choice.n ?? choice.v ?? '全部')));
      select.value = state.filters[field.key] ?? select.options[0]?.value ?? ''; state.filters[field.key] = select.value;
      select.addEventListener('change', () => { state.filters[field.key] = select.value; loadList(1); }); label.append(select); $('libraryFilters').append(label);
    }
  }

  function renderVideos(data, append = false, matches = false) {
    if (!matches && data.list.some(item => item.schedule)) { renderEvents(data); return; }
    if(!matches){$('libraryScheduleFilters').hidden = true; $('libraryResults').classList.remove('is-schedule');state.page = data.page; state.pages = data.pageCount;}
    const container=$(matches?'libraryMatchesResults':'libraryResults'),focused=document.activeElement;
    if (!append) {
      container.replaceChildren();
      if (!matches) $('libraryResultsScroll').scrollTop = 0;
    }
    const existing = new Map([...container.querySelectorAll('.vod-card')].map(card => [card.dataset.key,card]));
    const retained=new Set();
    if (data.list.length) container.querySelectorAll('.library-empty').forEach(element => element.remove());
    let before=container.firstElementChild;
    if (!data.list.length && (!append || data.done)) {
      let message = data.notice || '没有找到影片，换个关键词或分类试试。';
      if (data.done) {
        message = data.errors?.length && data.errors.length === data.sources
          ? '所有片源均请求失败，请稍后重新搜索。'
          : '没有找到片源，可稍后重新搜索或试试其他推荐。';
      }
      if (matches) container.replaceChildren(node('div', 'library-empty', message));
      else placeholder(message);
    }
    else for (const video of data.list) {
      const key = JSON.stringify([video.siteKey || state.site, video.id]);
      retained.add(key);
      if (append && existing.has(key)) {
        const card=existing.get(key),label=card.querySelector('.vod-match');if(label){label.textContent=video.match?.label||'';label.hidden=!label.textContent;}
        if(card!==before){if(typeof container.moveBefore==='function')container.moveBefore(card,before);else container.insertBefore(card,before);}before=card.nextElementSibling;continue;
      }
      const card = node('button', 'vod-card'); card.type = 'button'; card.title = video.title;
      card.dataset.key = key;
      const artwork = node('div', 'vod-artwork');
      artwork.dataset.action = video.searchTitle ? '查找片源' : video.folder ? '浏览合集' : '查看详情';
      card.setAttribute('aria-description', artwork.dataset.action);
      const picture = artworkUrl(video.picture), fallback = node('span', 'vod-poster-placeholder', '暂无海报'); fallback.hidden = Boolean(picture); artwork.append(fallback);
      if (picture) { const img = node('img'); img.alt = ''; img.loading = 'lazy'; img.decoding = 'async'; img.referrerPolicy = 'no-referrer'; img.addEventListener('error', () => { img.hidden = true; fallback.textContent = '海报暂不可用'; fallback.hidden = false; }); img.src = picture; artwork.append(img); }
      if (video.remarks) artwork.append(node('span', 'vod-remark', video.remarks));
      card.append(artwork, node('strong', 'vod-title', video.title), node('span', 'vod-meta', [video.sourceName, video.year, video.area, video.category].filter(Boolean).join(' · ')));
      const label=node('span','vod-match',video.match?.label||'');label.hidden=!label.textContent;card.append(label);
      card.addEventListener('click', () => { if(video.searchTitle){openMatches(video,card);return;} if(matches){stopMatches();showDetail(video.id,false,video.title,video.siteKey||state.site,state.matchView);return;} if(video.folder){if(video.siteKey){state.site=video.siteKey;$('librarySite').value=video.siteKey;}state.category=video.id;loadList(1);}else showDetail(video.id,false,video.title,video.siteKey||state.site,captureBrowseView(card)); }); container.insertBefore(card,before);before=card.nextElementSibling;
    }
    if(append){for(const [key,card]of existing)if(!retained.has(key)&&!card.contains(focused))card.remove();if(focused?.isConnected&&document.activeElement!==focused)focused.focus({preventScroll:true});}
    if(matches){$('libraryMatchesStatus').textContent=data.notice||`${data.list.length} 个片源结果${data.done?'':' · 继续搜索中…'}`;return;}
    $('libraryPager').hidden = !data.list.length || data.pageCount <= 1;
    $('libraryPage').textContent = `${data.page} / ${data.pageCount}`;
    $('libraryPrevious').disabled = data.page <= 1; $('libraryMore').disabled = data.page >= data.pageCount;
    status(data.notice || `${data.list.length} 个结果${data.total ? ` · 共 ${data.total} 项` : ''}`);
  }

  function renderEvents(data) {
    if (state.events !== data) { const previous = $('libraryMatchDate').value; state.events = data; const days = [...new Set(data.list.map(item => item.schedule?.day).filter(Boolean))]; $('libraryMatchDate').replaceChildren(option('', '全部日期'), ...days.map(day => option(day, day))); if (days.includes(previous)) $('libraryMatchDate').value = previous; }
    const container = $('libraryResults'), day = $('libraryMatchDate').value, matchStatus = $('libraryMatchStatus').value;
    const items = data.list.filter(item => (!day || item.schedule?.day === day) && (!matchStatus || item.schedule?.status === matchStatus));
    container.classList.add('is-schedule'); container.replaceChildren(); $('libraryScheduleFilters').hidden = false; $('libraryPager').hidden = true;
    let previousDay = null;
    for (const item of items) {
      const match = item.schedule || {}, date = match.day || '日期待确认';
      if (date !== previousDay) { container.append(node('h3', 'schedule-day', date)); previousDay = date; }
      const row = node('button', 'schedule-match'); row.type = 'button';
      const info = node('div', 'schedule-match-info'); info.append(node('span', 'schedule-league', match.league || '赛事直播'));
      if(match.teams?.length===2){const teams=node('div','schedule-teams');match.teams.forEach((team,i)=>{if(i)teams.append(node('span','match-versus','VS'));teams.append(teamCard(team));});info.append(teams);}else{const entry=node('div','schedule-team');if(item.picture)entry.append(teamImage(item.picture,item.title));entry.append(node('strong','',item.title));info.append(entry);}
      const badge = node('span', 'schedule-status', match.statusLabel || '状态待确认'); badge.dataset.status = match.status;
      row.append(node('time', 'schedule-time', match.time || '--:--'), info, badge, node('span', 'schedule-watch', match.status === 'upcoming' ? '查看线路 →' : '观看 →'));
      row.addEventListener('click', () => { if (item.siteKey) state.site = item.siteKey; showDetail(item.id, false, item.title); }); container.append(row);
    }
    if (!items.length) container.append(node('div', 'library-empty', '此日期 / 状态下没有赛事'));
    status(`${items.length} 场赛事 · 按日期与状态排序`);
  }
  function teamImage(url,name) {
    const image=node('img');image.referrerPolicy='no-referrer';image.src=artworkUrl(url);image.alt=name+'队标';image.loading='lazy';image.decoding='async';image.addEventListener('error',()=>{image.hidden=true;});return image;
  }
  function teamCard(team) {
    const card=node('div','schedule-team');if(team.logo)card.append(teamImage(team.logo,team.name));else card.append(node('span','team-initial',Array.from(team.name||'球队').slice(0,2).join('')));card.append(node('strong','',team.name));return card;
  }

  async function streamSources(title,signal,current,render,scope) {
    let reader;
    let complete = false;
    try {
      const query = new URLSearchParams({ keyword: title });
      if (scope) query.set('scope', scope);
      const response = await fetch('/api/library/search/stream?' + query, { signal });
      if (!response.ok || !response.body) throw new Error('搜索服务暂时不可用，请重试');
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let pending = '';
      while (current()) {
        const chunk = await reader.read();
        if (chunk.done) break;
        pending += decoder.decode(chunk.value, { stream: true });
        let end;
        while ((end = pending.indexOf('\n\n')) >= 0) {
          if (end > 2 * 1024 * 1024) throw new Error('搜索结果过大，请缩小关键词范围');
          const event = pending.slice(0, end);
          pending = pending.slice(end + 2);
          const line = event.split('\n').find(value => value.startsWith('data: '));
          if (!line || !current()) continue;
          const data = JSON.parse(line.slice(6));
          if (data.error) throw Object.assign(new Error(data.error), { domain: data.domain, redirects: data.redirects });
          if (!signal.aborted) render(data);
          complete = Boolean(data.done);
        }
        if (pending.length > 2 * 1024 * 1024) throw new Error('搜索结果过大，请缩小关键词范围');
      }
      if (!complete && current() && !signal.aborted) throw new Error('搜索连接中断，请重试');
    } finally {
      try { await reader?.cancel(); } catch {}
    }
  }
  function stopMatches() {
    state.matchSearch?.controller.abort();$('libraryMatches').setAttribute('aria-busy','false');$('libraryMatchesCancel').hidden=true;
    const count=$('libraryMatchesResults').querySelectorAll('.vod-card').length;$('libraryMatchesStatus').textContent=`已停止搜索 · ${count} 个片源结果`;$('libraryMatchesRetry').hidden=false;
    if(!count)$('libraryMatchesResults').replaceChildren(node('div','library-empty','搜索已停止，可重新搜索，或关闭后查看其他推荐。'));
  }
  function resetSearchView(matches = false) {
    if (matches) {
      state.matchData = null;
      state.matchSourceTab = 'top1';
    } else {
      state.searchData = null;
      state.searchSourceTab = 'top1';
    }
    const tabs = $(matches ? 'libraryMatchesSources' : 'librarySearchSources');
    tabs.hidden = true;
    tabs.replaceChildren();
    $(matches ? 'libraryMatchesErrors' : 'librarySearchErrors')?.remove();
  }

  function renderSearchErrors(data, matches) {
    const errors = data.errors || [];
    if (!errors.length) return;
    const id = matches ? 'libraryMatchesErrors' : 'librarySearchErrors';
    let panel = $(id);
    if (!panel) {
      panel = node('details', 'search-errors');
      panel.id = id;
      panel.append(node('summary'), node('ul'));
      $(matches ? 'libraryMatchesResults' : 'libraryResults').before(panel);
    }
    panel.firstElementChild.textContent = errors.length + ' 个片源搜索失败';
    const list = panel.lastElementChild;
    // Progress snapshots append failures. Preserve focus and the expanded state.
    for (const item of errors.slice(list.childElementCount)) {
      const row = node('li');
      const source = item.name || item.siteKey;
      row.append(node('strong', '', source), node('span', '', item.error),
        window.MobileTVUI.errorActions(item.error, item, source));
      list.append(row);
    }
    if (data.done && !data.list.length) panel.open = true;
  }

  function applyMultiSourceView(data, matches = false) {
    renderSearchErrors(data, matches);
    if (matches) state.matchData = data; else state.searchData = data;
    const rawList = Array.isArray(data.list) ? data.list : [];
    const groupMap = new Map();
    for (const item of rawList) {
      const key = item.siteKey || '';
      let group = groupMap.get(key);
      if (!group) { group = { key, name: item.sourceName || key || '片源', items: [] }; groupMap.set(key, group); }
      group.items.push(item);
    }
    const groups = [...groupMap.values()];
    const top1 = groups.map(group => group.items[0]);
    let tab = matches ? (state.matchSourceTab || 'top1') : (state.searchSourceTab || 'top1');
    if (tab !== 'top1' && tab !== 'all' && !groupMap.has(tab)) tab = 'top1';
    if (matches) state.matchSourceTab = tab; else state.searchSourceTab = tab;
    const tabsEl = $(matches ? 'libraryMatchesSources' : 'librarySearchSources');
    const tabs = [
      { key: 'top1', label: `每源首条 (${top1.length})` },
      { key: 'all', label: `全部 (${rawList.length})` },
      ...groups.map(group => ({ key: group.key, label: `${group.name} (${group.items.length})` })),
    ];
    tabsEl.hidden = !groups.length;
    const buttons = new Map([...tabsEl.children].map(button => [button.dataset.sourceTab, button]));
    let before = tabsEl.firstElementChild;
    const focused = document.activeElement;
    for (const { key, label } of tabs) {
      let button = buttons.get(key);
      if (!button) {
        button = node('button', 'category-pill');
        button.type = 'button';
        button.dataset.sourceTab = key;
        button.addEventListener('click', () => {
          if (matches) state.matchSourceTab = key; else state.searchSourceTab = key;
          applyMultiSourceView(matches ? state.matchData : state.searchData, matches);
          $(matches ? 'libraryMatchesResults' : 'libraryResults').parentElement.scrollTop = 0;
        });
      }
      if (button.textContent !== label) button.textContent = label;
      button.classList.toggle('active', tab === key);
      button.setAttribute('aria-pressed', String(tab === key));
      if (button !== before) tabsEl.insertBefore(button, before);
      before = button.nextElementSibling;
      buttons.delete(key);
    }
    for (const button of buttons.values()) button.remove();
    if (tabsEl.contains(focused) && document.activeElement !== focused) focused.focus({ preventScroll: true });
    const activeGroup = groupMap.get(tab);
    const list = tab === 'top1' ? top1 : tab === 'all' ? rawList : (activeGroup?.items || top1);
    const progress = data.sources ? ` · ${data.completed}/${data.sources} 源` : '';
    const notice = tab === 'top1'
      ? `${data.done ? '搜索完成' : '并发搜索中'} · 聚合 ${top1.length} 个片源（每源前1，共 ${rawList.length} 条）${progress}`
      : tab === 'all'
        ? data.notice
        : `${activeGroup.name} · ${list.length} 个结果${data.done ? '' : progress}`;
    renderVideos({ ...data, list, notice }, true, matches);
  }
  async function openMatches(video,trigger=state.matchTrigger) {
    if (!$('libraryMatches').open) state.matchView = captureBrowseView(trigger);
    state.matchSearch?.controller.abort();state.matchVideo=video;state.matchTrigger=trigger;
    resetSearchView(true);
    const request=state.matchSearch={controller:new AbortController()},dialog=$('libraryMatches'),current=()=>state.matchSearch===request&&dialog.open&&!request.controller.signal.aborted;
    $('libraryMatchesTitle').textContent=video.searchTitle+(video.scope==='api'?' · 点播接口':' · 片源');$('libraryMatchesResults').replaceChildren(node('div','library-empty','正在查找可播放片源…'));
    $('libraryMatchesStatus').classList.remove('error');$('libraryMatchesStatus').textContent='多片源并发搜索中，有结果后即可选择。';$('libraryMatchesCancel').hidden=false;$('libraryMatchesRetry').hidden=true;dialog.setAttribute('aria-busy','true');if(!dialog.open)dialog.showModal();
    try{await streamSources(video.searchTitle,request.controller.signal,current,data=>{
      applyMultiSourceView(data,true);
      if (video.scope==='api' && data.done && !data.sources) $('libraryMatchesStatus').textContent='当前订阅没有可搜索的点播接口。';
    },video.scope);}
    catch (error) {
      if (current() && error.name !== 'AbortError') {
        const panel = $('libraryMatchesStatus');
        panel.textContent = error.message;
        panel.classList.add('error');
        panel.append(window.MobileTVUI.errorActions(error.message, error));
        if (!$('libraryMatchesResults').querySelector('.vod-card')) $('libraryMatchesResults').replaceChildren(node('div','library-empty','暂未取得片源，可重新搜索或关闭后查看其他推荐。'));
      }
    }
    finally{if(state.matchSearch===request){dialog.setAttribute('aria-busy','false');$('libraryMatchesCancel').hidden=true;$('libraryMatchesRetry').hidden=false;}}
  }
  async function searchSources(title) {
    title = String(title || '').trim(); if (!title) { $('librarySearch').focus(); return; }
    const request = begin(); state.keyword = title; state.category = ''; state.filters = {};
    $('libraryResultsScroll').scrollTop = 0;
    resetSearchView();
    $('librarySearch').value = title; $('librarySearchAll').checked = true; $('libraryFilters').hidden = true;
    syncSearchUi();
    placeholder('正在并发搜索多个片源…'); status('正在并发搜索片源，按片源聚合首条结果，也可按片源分开查看。'); $('libraryCancelSearch').hidden = false;
    try {
      await streamSources(title,request.signal,()=>request.id===state.request,data=>applyMultiSourceView(data,false));
    } catch (error) {
      if (request.id === state.request) {
        if (!$('libraryResults').querySelector('.vod-card')) placeholder('搜索中断，请重试或切换片源。');
        report(error);
      }
    } finally { if (request.id === state.request) $('libraryCancelSearch').hidden = true; }
  }

  async function loadHome(refresh = false) {
    state.keyword = state.category = '';
    state.page = 1;
    resetSearchView();
    $('libraryCategories').replaceChildren();
    state.filterDefinitions = {};
    state.filters = {};
    renderFilters();
    syncSearchUi();
    if (!state.site) {
      status('');
      $('libraryPager').hidden = true;
      subscriptionPrompt($('libraryResults'));
      return;
    }
    const request = startBrowse('正在加载影片…');
    try {
      const data = await api('/home?site=' + encodeURIComponent(state.site) + (refresh ? '&refresh=1' : ''), undefined, request.signal);
      if (request.id !== state.request) return;
      state.filterDefinitions = data.filters || {};
      renderCategories(data.classes);
      renderFilters();
      renderVideos(data);
    } catch (error) {
      if (request.id !== state.request || error.name === 'AbortError') return;
      placeholder(error.code === 'SOURCE_REGION_BLOCKED' ? '当前地区无法访问此站点，请切换其他片源。'
        : error.verifyUrl ? '请先打开验证页面，完成登录或验证后再重试。' : '站点暂时没有响应，可切换其他站点或重试。');
      report(error);
    } finally {
      if (request.id === state.request) request.finish();
    }
  }

  async function loadList(page, refresh = false) {
    resetSearchView();
    state.page = page;
    syncSearchUi();
    const request = startBrowse(state.keyword ? '正在搜索当前片源…' : '正在读取列表…');
    $('libraryCancelSearch').hidden = !state.keyword;
    try {
      const query = new URLSearchParams({ site: state.site, category: state.category, keyword: state.keyword, page: String(page), filters: JSON.stringify(state.filters), ...(refresh ? { refresh: '1' } : {}) });
      const data = await api('/list?' + query, undefined, request.signal);
      if (request.id === state.request) renderVideos(data);
    } catch (error) {
      if (request.id !== state.request || error.name === 'AbortError') return;
      placeholder(state.keyword ? '搜索失败，可重试或选择其他片源。' : '列表加载失败，可重试或选择其他片源。');
      report(error);
    } finally {
      if (request.id === state.request) {
        request.finish();
        $('libraryCancelSearch').hidden = true;
      }
    }
  }

  function detailLoading(loading) {
    clearInterval(state.detailWaitTimer);
    if (loading) {
      const start = performance.now();
      $('libraryEpisodeSummary').hidden = true;
      $('libraryDetailWait').textContent = '可随时关闭并返回';
      state.detailWaitTimer = setInterval(() => {
        $('libraryDetailWait').textContent = '已等待 ' + Math.floor((performance.now() - start) / 1000) + ' 秒 · 可随时关闭';
      }, 1000);
    }
    $('libraryDetail').classList.toggle('is-loading',loading);$('libraryDetail').setAttribute('aria-busy',String(loading));$('libraryDetailLoading').hidden=!loading;
    $('libraryLines').disabled=loading||!state.detail;$('libraryParser').disabled=loading;
  }
  async function showDetail(id, refresh = false, title = '', site = refresh ? state.detailSite || state.site : state.site, view = null) {
    if (view) { state.detailView = view; if (state.playerVisible) state.returnView = view; }
    else if (!$('libraryDetail').open && !state.playerVisible) state.detailView = captureBrowseView();
    const previousProvider = refresh ? state.detail?.lines[state.line]?.provider : '';
    title=title||(state.detail?.id===id?state.detail.title:'影片详情');
    const request = begin();state.detailRequest=request.id;state.detailSite=site;state.detail=null;status('正在读取影片详情…'); $('libraryDetailStatus').replaceChildren();
    $('libraryDetailTitle').textContent=title;for(const key of ['libraryDetailInfo','libraryDetailDescription','libraryDetailCast'])$(key).textContent='';
    $('libraryDetailPicture').hidden=true;$('libraryDetailPicture').removeAttribute('src');$('libraryMatchTeams').hidden=true;$('libraryMatchTeams').replaceChildren();$('libraryDetail').classList.remove('is-match');$('libraryLines').replaceChildren();$('libraryEpisodes').replaceChildren();
    $('libraryDetailFavorite').hidden = true; detailLoading(true);if(!$('libraryDetail').open)$('libraryDetail').showModal();
    try {
      const video = await api('/detail?' + new URLSearchParams({ site, id, ...(refresh ? {refresh:'1'} : {}) }), undefined, request.signal); if (request.id !== state.request) return;
      state.detail = video; state.line = 0; $('libraryDetailTitle').textContent = video.title; $('libraryDetailInfo').textContent = [video.year, video.area, video.category].filter(Boolean).join(' · ');
      const playing = currentPlayback();
      if (playing?.kind === 'vod' && playing.siteKey === site && playing.vodId === video.id && video.lines[playing.line]) state.line = playing.line;
      if (previousProvider) state.line = Math.max(0, video.lines.findIndex(line => line.provider === previousProvider));
      $('libraryDetailDescription').textContent = video.description || '暂无简介'; $('libraryDetailCast').textContent = [video.director && '导演：' + video.director, video.actor && '主演：' + video.actor].filter(Boolean).join('　');
      const picture = artworkUrl(video.picture); $('libraryDetailPicture').hidden = !picture; $('libraryDetailPicture').referrerPolicy = 'no-referrer'; if (picture) $('libraryDetailPicture').src = picture;
      const isMatch=Boolean(video.schedule);$('libraryDetail').classList.toggle('is-match',isMatch);
      if(video.schedule?.teams?.length===2){const container=$('libraryMatchTeams');container.hidden=false;video.schedule.teams.forEach((team,i)=>{if(i)container.append(node('span','match-versus','VS'));container.append(teamCard(team));});$('libraryDetailPicture').hidden=true;}
      const providers = { quark: '夸克', uc: 'UC', ali: '阿里', baidu: '百度' };
      $('libraryLines').replaceChildren(...video.lines.map((line, index) => {
        const labels = [providers[line.provider], line.name];
        if (line.notice && !line.episodes.length) labels.push(/已失效|文件不存在/.test(line.notice) ? '已失效' : '待验证');
        else if (!/\d+\s*\/\s*\d+\s*[集期]/.test(line.name)) labels.push(line.episodes.length + (isMatch ? ' 条' : ' 集'));
        return option(index, labels.filter(Boolean).join(' · '));
      }));
      $('libraryLines').value=String(state.line);
      $('libraryDetailFavorite').hidden = Boolean(video.searchTitle); updateFavoriteButtons(); renderEpisodes();status(isMatch?'选择一条直播线路；不可用时可尝试其他线路。':'选择剧集开始播放');
    } catch (error) {
      if(request.id===state.request&&error.name!=='AbortError'&&$('libraryDetail').open){
        report(error);$('libraryDetailStatus').textContent=error.message;
        if(error.verifyUrl){
          verificationButton($('libraryDetailStatus'),error.verifyUrl);
          if(title && title!=='影片详情'){
            const search=node('button','btn','用点播接口搜同名影片');search.type='button';
            search.addEventListener('click',()=>{
              $('libraryDetail').close();
              openMatches({searchTitle:title,scope:'api'},state.detailView?.focus);
            });
            $('libraryDetailStatus').append(search);
          }
        }
        const retry=node('button','btn','重试读取选集');retry.type='button';retry.addEventListener('click',()=>showDetail(id,true,title,site));$('libraryDetailStatus').append(retry);
        $('libraryDetailStatus').append(window.MobileTVUI.errorActions(error.message, error));
      }
    } finally {if(state.detailRequest===request.id){state.detailRequest=null;detailLoading(false);}}
  }
  function verificationButton(container, url, label='打开登录 / 验证页面') {
    const button = node('button', 'btn', label); button.type = 'button';
    button.addEventListener('click', async () => { try { await api('/browser/open', { siteKey: state.detailSite || state.site, verifyUrl: url }); toast('在已打开的官方页面完成操作后重试。'); } catch(error) { toast(error.message); } });
    container.append(button);
  }
  function officialPageButton(container, episode) {
    const button = node('button', 'btn', '打开官方播放页');
    button.type = 'button';
    button.addEventListener('click', async () => {
      if (state.episodeRequest) {
        cancelEpisodeRequest();
        $('libraryDetailStatus').classList.remove('is-resolving');
        $('libraryDetailStatus').replaceChildren();
      }
      button.disabled = true;
      try {
        await api('/browser/open', { siteKey: state.detailSite || state.site, verifyUrl: episode.id });
        toast('已在站点浏览器打开官方播放页');
      } catch (error) { toast(error.message); }
      finally { button.disabled = false; }
    });
    container.append(button);
  }
  function renderEpisodes() {
    cancelEpisodeRequest(); $('libraryDetailStatus').classList.remove('is-resolving');
    $('libraryDetailStatus').replaceChildren();
    $('libraryEpisodes').replaceChildren();
    const episodes = state.detail?.lines[state.line]?.episodes || [];
    const summary = $('libraryEpisodeSummary');
    summary.hidden = !episodes.length;
    summary.textContent = state.detail?.schedule ? '选择线路' : '选集 · 共 ' + episodes.length + ' 集';
    $('libraryEpisodes').classList.toggle('has-file-names', episodes.some(episode => String(episode.name || '').length > 24));
    if (!episodes.length) {
      const line = state.detail?.lines[state.line];
      if (line?.notice) {
        const panel=node('div','library-verification');panel.append(node('p', 'field-hint', line.notice));
        if(line.verifyUrl)verificationButton(panel,line.verifyUrl,/已失效|文件不存在/.test(line.notice)?'查看原分享':undefined);
        const retry=node('button','btn','重新读取线路');retry.type='button';retry.addEventListener('click',()=>showDetail(state.detail.id,true));panel.append(retry);$('libraryEpisodes').append(panel);
      } else if (state.detail?.searchTitle) {
        const button=node('button','btn btn-primary','查找片源');button.type='button';
        button.addEventListener('click', ()=>{const title=state.detail.searchTitle;$('libraryDetail').close();openMatches({searchTitle:title});});
        $('libraryEpisodes').append(button);
      } else $('libraryEpisodes').append(node('p', 'field-hint', '站点没有返回可选剧集')); return;
    }
    const items = document.createDocumentFragment();
    const playing = currentPlayback();
    for (let index = 0; index < episodes.length; index++) {
      const name = String(episodes[index].name || `第${index + 1}集`), button = node('button', 'episode-button');
      button.type = 'button'; button.title = name; button.setAttribute('aria-label', name);
      const code=/S\d{1,2}[\s._-]*E\d{1,3}/i.exec(name)?.[0]?.replace(/[\s._-]/g,'').toUpperCase();
      const number = node('span', 'episode-number', code || String(index + 1).padStart(2, '0')); number.setAttribute('aria-hidden', 'true');
      button.append(number, node('span', 'episode-label', name.replace(/[_\.](?=[^\d]|$)/g,' ')));
      if (playing?.siteKey === state.detailSite && playing?.vodId === state.detail.id && playing?.line === state.line && playing?.index === index) { button.classList.add('active'); button.setAttribute('aria-current', 'true'); }
      button.dataset.episodeIndex = index;
      items.append(button);
    }
    const grid = $('libraryEpisodes');
    grid.append(items);
    const active = grid.querySelector('[aria-current]');
    if (active) {
      requestAnimationFrame(() => {
        if (active.isConnected && $('libraryDetail').open) grid.scrollTop = active.offsetTop - grid.offsetTop - (grid.clientHeight - active.offsetHeight) / 2;
      });
    } else grid.scrollTop = 0;
    if (episodes.length === 1 && episodes[0].officialPage) officialPageButton($('libraryEpisodes'), episodes[0]);
  }
  $('libraryEpisodes').addEventListener('click', event => {
    const button = event.target.closest('button[data-episode-index]');
    if (button && !button.disabled) playEpisode(Number(button.dataset.episodeIndex), button);
  });

  async function playEpisode(index, button, saveToDrive=false) {
    cancelEpisodeRequest();
    const selection={siteKey:state.detailSite || state.site,vodId:state.detail?.id,line:state.line,index};
    const detail = state.detail, selected=()=>state.detailSite===selection.siteKey&&state.detail===detail&&state.line===selection.line&&$('libraryDetail').open;
    const episode = state.detail?.lines[state.line]?.episodes[index];
    if (episode?.id.startsWith('magnet:?')) { $('libraryDetail').close(); await showDetail(episode.id,false,'',selection.siteKey); return; }
    const playing = currentPlayback();
    if (playing?.kind === 'vod' && state.playerVisible && !window.MobileTVPlayerState()?.output) {
      const parserKey = $('libraryParser').value;
      $('libraryDetail').close();
      $('playerStage').focus({ preventScroll: true });
      const result = await requestPlayback({
        button, title: '正在切换 · ' + (episode.name || '第 ' + (index + 1) + ' 集'),
        message: saveToDrive ? '正在转存本集' : '正在解析播放地址',
        path: '/play', body: { ...selection, parserKey, saveToDrive, sessionId: playing.sessionId },
        retry: () => { if (playing === currentPlayback()) playEpisode(index, button, saveToDrive); },
        onDetailError: (error, message) => {
          if (playing !== currentPlayback() || detail !== state.detail) return;
          $('libraryDetail').showModal();
          showEpisodeError(error, message, { detail, episode, index, selected, saveToDrive });
        },
      });
      if (result) refreshCollection().catch(() => {});
      return;
    }
    const elapsed = node('span', 'play-elapsed');
    elapsed.setAttribute('aria-hidden', 'true');
    const attempt = startEpisodeRequest(button, elapsed, true);
    const current = () => state.episodeRequest === attempt && selected();
    const panel = $('libraryDetailStatus'), spinner = node('span', 'detail-spinner');
    const action = saveToDrive ? '正在转存' : state.playerVisible ? '正在切换' : '正在解析';
    const text = node('span', 'episode-target', action + ' · ' + (episode.name || '播放地址'));
    text.title = text.textContent;
    const cancel = node('button', 'btn episode-cancel', '取消');
    cancel.type = 'button';
    spinner.setAttribute('aria-hidden', 'true');
    panel.classList.add('is-resolving');
    panel.replaceChildren(spinner, text, elapsed, cancel);
    if (episode.officialPage && detail.lines[state.line].episodes.length > 1) officialPageButton(panel, episode);
    cancel.addEventListener('click', () => {
      if (!current()) return;
      cancelEpisodeRequest();
      panel.replaceChildren();
      if (button.isConnected) button.focus({ preventScroll: true });
    });
    try {
      const result = await api('/play', { ...selection, parserKey: $('libraryParser').value,saveToDrive }, attempt.controller.signal);
      if(!current())return;
      state.playback = result.playback; finishEpisodeRequest(attempt); $('libraryDetail').close();if($('libraryMatches').open)$('libraryMatches').close();panel.textContent = ''; updateControls(); refreshCollection().catch(() => {});
    }
    catch (error) {
      if(!current())return;
      const message = attempt.timedOut ? '解析等待超时，请重试或更换线路。' : error.message;
      showEpisodeError(error, message, { detail, episode, index, selected, saveToDrive });
    } finally { finishEpisodeRequest(attempt); }
  }
  function showEpisodeError(error, message, { detail, episode, index, selected, saveToDrive }) {
    const panel = $('libraryDetailStatus');
    panel.classList.remove('is-resolving');
    panel.textContent = message;
    if(error.requiresSave){
      const file=error.saveFile||{},size=file.size>0?'（约 '+(file.size/1024**3).toFixed(1)+' GiB）':'';
      const temporary=file.cleanupMode&&file.cleanupMode!=='off',rule=({both:'播完／换集后或空间不足时自动清理',space:'空间不足时自动清理',playback:'播完／换集后自动清理'})[file.cleanupMode]||'文件保留在你的网盘中';
      panel.append(node('span','field-hint','仅转存这一集到'+(temporary?'MobileTV 临时播放目录':'夸克网盘根目录')+'：'+(file.name||episode.name)+size+'。'+rule+'。'));
      const save=node('button','btn btn-primary','保存这一集并播放');save.type='button';save.addEventListener('click',()=>{if(selected())playEpisode(index,save,true);});panel.append(save);
    }
    if (episode.officialPage) {
      if (detail.lines[state.line].episodes.length > 1) officialPageButton(panel, episode);
    } else if(error.verifyUrl)verificationButton(panel,error.verifyUrl,error.requiresSave?'打开官方分享页':'打开登录 / 验证页面');
    if(error.capacityLimited){const clean=node('button','btn','清理转存并重试');clean.type='button';clean.addEventListener('click',async()=>{clean.disabled=true;try{const result=await api('/quark/cleanup',{});if(!selected())return;if(result.removed>0){toast(`已清理 ${result.removed} 集，正在重试`);playEpisode(index,clean,saveToDrive);}else toast(result.message||'没有可清理的转存剧集；正在播放的文件会保留。');}catch(e){toast(e.message);}finally{clean.disabled=false;}});panel.append(clean);}
    if(!error.requiresSave){const retry=node('button','btn',detail.schedule?'重试线路':'重试本集');retry.type='button';retry.addEventListener('click',()=>{if(selected())playEpisode(index,retry,saveToDrive);});panel.append(retry);}
    if(detail.schedule){const refresh=node('button','btn','刷新赛事线路');refresh.type='button';refresh.addEventListener('click',()=>{if(selected())showDetail(detail.id,true,detail.title);});panel.append(refresh);}
    if (!error.requiresSave) panel.append(window.MobileTVUI.errorActions(message, error));
  }

  // Only one episode selection may own the busy controls, timeout and cancel action.
  function startEpisodeRequest(button, elapsed, inline = false) {
    cancelEpisodeRequest();
    const request = { button, inline, controller: new AbortController(), started: performance.now() };
    state.episodeRequest = request;
    button.setAttribute('aria-busy', 'true');
    button.disabled = true;
    elapsed.textContent = '';
    request.timer = setInterval(() => {
      const seconds = Math.floor((performance.now() - request.started) / 1000);
      elapsed.textContent = seconds > 0 ? seconds + ' 秒' : '';
    }, 1000);
    request.timeout = setTimeout(() => {
      request.timedOut = true;
      request.controller.abort();
    }, 45000);
    return request;
  }

  function finishEpisodeRequest(request) {
    if (state.episodeRequest !== request) return;
    state.episodeRequest = null;
    clearInterval(request.timer);
    clearTimeout(request.timeout);
    request.button.removeAttribute('aria-busy');
    request.button.disabled = false;
    if (request.inline) $('libraryDetailStatus').classList.remove('is-resolving');
    else {
      $('libraryPlayNotice').hidden = true;
      updateControls();
    }
  }

  function cancelEpisodeRequest() {
    const request = state.episodeRequest;
    if (request) {
      finishEpisodeRequest(request);
      request.controller.abort();
      if (!request.inline && !state.playerVisible) state.launchView = null;
    }
    dismissPlayNotice();
  }

  function dismissPlayNotice() {
    $('libraryPlayNotice').hidden = true;
    $('libraryPlayRetry').onclick = null;
  }

  // History, transport controls and quality changes don't have an open detail dialog.
  async function requestPlayback({ button, title, message, path, body, retry, onDetailError }) {
    if (state.episodeRequest?.button === button) return;
    const notice = $('libraryPlayNotice'), target = $('libraryPlayTarget');
    const request = startEpisodeRequest(button, $('libraryPlayElapsed'));
    target.title = target.textContent = title;
    notice.classList.remove('is-error');
    $('libraryPlayMessage').textContent = message;
    $('libraryPlayRetry').hidden = true;
    $('libraryPlayCancel').textContent = '取消';
    notice.hidden = false;
    try {
      const result = await api(path, body, request.controller.signal);
      if (state.episodeRequest !== request) return;
      state.playback = result.playback;
      finishEpisodeRequest(request);
      return result;
    } catch (error) {
      if (state.episodeRequest !== request) return;
      finishEpisodeRequest(request);
      state.launchView = null;
      const reason = request.timedOut ? '解析超时，请重试或更换线路。' : error.message;
      if (onDetailError && (error.requiresSave || error.capacityLimited || error.verifyUrl)) {
        onDetailError(error, reason);
        return;
      }
      notice.classList.add('is-error');
      target.title = target.textContent = '加载失败 · ' + title.replace(/^正在切换 · |^即将播放 · /, '');
      $('libraryPlayMessage').textContent = reason;
      $('libraryPlayElapsed').textContent = '';
      $('libraryPlayCancel').textContent = '关闭';
      const again = $('libraryPlayRetry');
      again.hidden = false;
      again.onclick = () => { dismissPlayNotice(); retry(); };
      notice.hidden = false;
    }
  }

  function cancelFromNotice() {
    const button = state.episodeRequest?.button;
    cancelEpisodeRequest();
    (button?.getClientRects().length && !button.disabled ? button : $('playerStage')).focus({ preventScroll: true });
  }
  $('libraryPlayCancel').addEventListener('click', cancelFromNotice);
  $('btnStopCast').addEventListener('click', cancelEpisodeRequest);
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || $('libraryPlayNotice').hidden || document.querySelector('dialog[open], #logDrawer.open, #playerOptions[open], #playerRate[open]')) return;
    event.preventDefault();
    cancelFromNotice();
  });

  async function enterTelevision() {
    const epoch = state.request, sourceId = state.config?.liveId;
    if (!state.config) return;
    await refreshCollection().catch(() => {});
    if (state.mode !== 'live' || state.playerVisible || state.shelf !== 'browse' ||
        epoch !== state.request || state.config?.liveId !== sourceId) return;
    const last = lastLiveChannel();
    const channels = await loadChannels();
    if (!channels?.length || state.playerVisible || state.mode !== 'live' || state.shelf !== 'browse') return;
    const channel = channels.find(c => c.id === last?.channelId) ||
      channels.find(c => c.name === last?.title && c.group === last?.group) || channels[0];
    state.launchView = captureBrowseView();
    state.launchView.channelId = channel.id;
    await playChannel(channel.id);
  }
  async function loadChannels(refresh = false) {
    if (!state.liveSource) {
      status('');
      state.channels = [];
      renderChannels();
      return;
    }
    const previousGroup = state.drawerSource === state.liveSource ? $('libraryLiveGroup').value : '';
    const request = startBrowse('正在读取直播频道…', true);
    try {
      const data = await api('/channels?' + new URLSearchParams({ source: state.liveSource, refresh: refresh ? '1' : '0' }), undefined, request.signal);
      if (request.id !== state.request) return;
      state.channels = data.channels;
      state.channelLimit = 300;
      const groups = [...new Set(data.channels.map(channel => channel.group).filter(Boolean))];
      $('libraryLiveGroup').replaceChildren(option('', '全部分组'), ...groups.map(group => option(group, group)));
      if (groups.includes(previousGroup)) $('libraryLiveGroup').value = previousGroup;
      state.drawerSource = state.liveSource;
      request.finish();
      renderChannels();
      renderDrawer();
      $('libraryLiveSource').title = $('libraryLiveSource').selectedOptions[0]?.textContent || '';
      return data.channels;
    } catch (error) {
      if (request.id !== state.request) return;
      request.finish();
      $('libraryChannelList').replaceChildren(node('p', 'library-empty', '频道加载失败，请重试或切换直播源。'));
      report(error);
    }
  }
  function renderChannels() {
    if ($('libraryChannelList').hasAttribute('aria-busy')) return;
    const focusedRow = document.activeElement?.closest?.('.live-channel-row'), focusedChannel = focusedRow?.dataset.channel, focusedFavorite = document.activeElement?.classList.contains('live-favorite');
    const group = $('libraryLiveGroup').value, keyword = $('libraryLiveSearch').value.toLowerCase().trim();
    const channelNumber = /^\d+$/.test(keyword) ? Number(keyword) : null;
    const channels = [];
    for (const [index, channel] of state.channels.entries()) {
      if (group && group !== channel.group) continue;
      if (keyword && !channel.name.toLowerCase().includes(keyword) && channelNumber !== index + 1) continue;
      if (state.liveFavorites && !isFavorite({ kind: 'live', sourceKey: state.liveSource, channelId: channel.id })) continue;
      channels.push({ channel, index });
    }
    $('libraryChannelList').replaceChildren();
    $('libraryMoreChannels').hidden = channels.length <= state.channelLimit;
    if (state.mode === 'live' && state.shelf === 'browse' && state.liveSource && !state.playerVisible) {
      status((group || keyword || state.liveFavorites) ? '匹配 ' + channels.length + ' / ' + state.channels.length + ' 个频道' : '共 ' + state.channels.length + ' 个频道');
    }
    if (!channels.length) {
      if (!state.liveSource) subscriptionPrompt($('libraryChannelList'), true);
      else {
        const empty = node('div', 'library-empty');
        empty.append(node('p', '', state.channels.length ? '没有匹配的频道' : '当前直播源没有可用频道'));
        if (group || keyword || state.liveFavorites) {
          const reset = node('button', 'btn', '查看全部频道');
          reset.type = 'button';
          reset.addEventListener('click', () => {
            state.liveFavorites = false;
            $('libraryLiveFavorites').setAttribute('aria-pressed', 'false');
            $('libraryLiveSearch').value = $('libraryLiveGroup').value = '';
            renderChannels();
            $('libraryLiveSearch').focus();
          });
          empty.append(reset);
        }
        $('libraryChannelList').append(empty);
      }
      return;
    }
    for (const { channel, index } of channels.slice(0, state.channelLimit)) {
      const row = node('article', 'live-channel-row'), button = node('button', 'live-channel'), info = node('div'), number = node('span', 'live-channel-number', String(index + 1).padStart(2, '0'));
      row.dataset.channel = channel.id;
      button.title = channel.name;
      button.type = 'button'; info.append(node('strong', '', channel.name), node('span', '', `${channel.group}${channel.lines > 1 ? ` · ${channel.lines} 条线路` : ''}`)); button.append(number, info);
      button.classList.toggle('active', currentPlayback()?.channelId === channel.id);
      const selection = { kind: 'live', sourceKey: state.liveSource, channelId: channel.id }, saved = isFavorite(selection), favorite = node('button', 'live-favorite', saved ? '★' : '☆'); favorite.type = 'button'; favorite.setAttribute('aria-label', '收藏频道：' + channel.name); favorite.setAttribute('aria-pressed', String(saved));
      favorite.addEventListener('click', () => toggleFavorite(selection, favorite));
      button.addEventListener('click', () => { const view = captureBrowseView(button); if (state.playerVisible) state.returnView = view; else state.launchView = view; playChannel(channel.id, 0, button); }); row.append(button, favorite); $('libraryChannelList').append(row);
    }
    $('libraryMoreChannels').hidden = channels.length <= state.channelLimit;
    $('libraryMoreChannels').textContent = `再显示更多频道（${Math.min(state.channelLimit, channels.length)} / ${channels.length}）`;
    if (focusedChannel) [...$('libraryChannelList').children].find(row => row.dataset.channel === focusedChannel)?.querySelector(focusedFavorite ? '.live-favorite' : '.live-channel')?.focus({ preventScroll: true });
  }
  async function playChannel(channelId, line = 0, button) {
    clearTimeout(state.digitTimer); state.channelDigits = '';
    if (button) button.disabled = true; status('正在连接频道…');
    try {
      const result = await api('/live/play', { sourceKey: state.liveSource, channelId, line });
      state.playback = result.playback;
      updateControls();
      showChannelOsd();
      if ($('libraryChannelDrawer').hidden) $('playerStage').focus({ preventScroll: true });
      refreshCollection().catch(() => {});
    }
    catch (error) { state.launchView = null; report(error); toast(error.message, state.playerVisible && error); }
    finally { if (button) button.disabled = false; }
  }

  function showChannelOsd(text) {
    const current = currentPlayback();
    if (current?.kind !== 'live') return;
    const index = current.channels.findIndex(c => c.id === current.channelId);
    const channel = current.channels[index], osd = $('libraryChannelOsd');
    osd.replaceChildren();
    if (text) osd.append(node('strong', '', text));
    else {
      const info = node('div');
      info.append(node('strong', '', current.title),
        node('span', '', [channel?.group, channel?.lines > 1 ? '线路 ' + (current.channelLine + 1) + ' / ' + channel.lines : '', '↑ ↓ 换台', '确定键打开频道表'].filter(Boolean).join('  ·  ')));
      osd.append(node('b', '', String(index + 1).padStart(2, '0')), info);
    }
    osd.hidden = false;
    clearTimeout(state.osdTimer);
    state.osdTimer = setTimeout(() => { osd.hidden = true; }, 3000);
  }

  function focusGuideChannel() {
    const list = $('libraryDrawerList');
    const target = list.querySelector('.active') || list.querySelector('.live-drawer-channel');
    if (target) {
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: 'center' });
    } else $('libraryDrawerSearch').focus();
  }

  function renderDrawer() {
    const current = currentPlayback();
    if (current?.kind !== 'live' || $('libraryChannelDrawer').hidden) return;
    const channels = current.channels;
    const favorites = new Set(state.collection.favorites.filter(f => f.kind === 'live' &&
      f.sourceId === current.sourceId && f.sourceKey === current.sourceKey).map(f => f.channelId));
    const groups = [...new Set(channels.map(c => c.group).filter(Boolean))];
    const rail = $('libraryDrawerGroup'), list = $('libraryDrawerList');
    const query = $('libraryDrawerSearch').value.trim().toLowerCase();
    const focused = document.activeElement?.closest('.live-guide-row');
    const fromStar = document.activeElement?.classList.contains('live-guide-star');
    const prevScroll = list.scrollTop;
    const group = state.guideGroup ?? '';
    const signature = JSON.stringify([groups, state.guideGroup]);
    if (rail.dataset.signature !== signature) {
      rail.dataset.signature = signature;
      rail.replaceChildren();
      for (const [key, label] of [['', '全部频道'], [null, '我的收藏'], ...groups.map(g => [g, g])]) {
        const tab = node('button', 'live-guide-group', label);
        tab.type = 'button';
        tab.setAttribute('aria-pressed', String(key === (state.guideGroup === null ? null : group)));
        tab.addEventListener('click', () => {
          state.guideGroup = key;
          renderDrawer();
          list.scrollTop = 0;
          rail.querySelector('[aria-pressed=true]')?.focus({ preventScroll: true });
        });
        rail.append(tab);
      }
    }
    const fragment = document.createDocumentFragment();
    let total = 0;
    for (const [index, channel] of channels.entries()) {
      const saved = favorites.has(channel.id);
      if (state.guideGroup === null ? !saved : group && group !== channel.group) continue;
      if (query && !channel.name.toLowerCase().includes(query) && Number(query) !== index + 1) continue;
      total++;
      const active = channel.id === current.channelId;
      const row = node('div', 'live-guide-row');
      row.dataset.channel = channel.id;
      const button = node('button', 'live-drawer-channel' + (active ? ' active' : ''));
      button.type = 'button';
      button.dataset.channel = channel.id;
      button.setAttribute('aria-current', String(active));
      button.append(node('span', 'live-guide-number', String(index + 1).padStart(2, '0')), node('span', 'live-guide-name', channel.name));
      if (active) {
        const bars = node('span', 'live-on-air');
        bars.setAttribute('aria-label', '正在播放');
        bars.append(node('i'), node('i'), node('i'));
        button.append(bars);
      }
      button.addEventListener('click', async () => {
        if (active) return toggleChannels(false);
        state.liveSource = current.sourceKey;
        await playChannel(channel.id, 0, button);
        if (state.playback?.channelId === channel.id) toggleChannels(false);
      });
      const star = node('button', 'live-guide-star', saved ? '★' : '☆');
      star.type = 'button';
      star.setAttribute('aria-label', (saved ? '取消收藏' : '收藏') + channel.name);
      star.setAttribute('aria-pressed', String(saved));
      star.addEventListener('click', () => toggleFavorite({ kind: 'live', sourceKey: current.sourceKey, channelId: channel.id }, star));
      row.append(button, star);
      fragment.append(row);
    }
    $('liveDrawerCount').textContent = total + ' 个频道';
    list.replaceChildren(fragment);
    if (!total) list.append(node('p', 'live-guide-empty', query ? '没有匹配的频道，试试其他名称或台号' : '还没有收藏，点频道旁的星标即可添加'));
    if (focused) {
      list.scrollTop = prevScroll;
      const row = [...list.children].find(item => item.dataset.channel === focused.dataset.channel);
      if (row) row.querySelector(fromStar ? '.live-guide-star' : '.live-drawer-channel').focus({ preventScroll: true });
      else focusGuideChannel();
    }
  }
  function toggleChannels(open = $('libraryChannelDrawer').hidden) {
    const drawer = $('libraryChannelDrawer');
    if (open && currentPlayback()?.kind !== 'live') return;
    drawer.hidden = !open;
    $('libraryChannelToggle').setAttribute('aria-expanded', String(open));
    if (open) {
      clearTimeout(state.digitTimer);
      state.channelDigits = '';
      $('libraryChannelOsd').hidden = true;
      state.guideGroup = '';
      $('libraryDrawerSearch').value = '';
      renderDrawer();
      $('libraryDrawerGroup').scrollTop = 0;
      focusGuideChannel();
    } else $('playerStage').focus({ preventScroll: true });
  }

  function currentPlayback() { const current = window.MobileTVPlayerState?.(); return current && state.playback?.sessionId === current.sessionId && ['Library', 'Live'].includes(current.protocol) && !['IDLE', 'STOPPED'].includes(current.status) ? state.playback : null; }
  window.MobileTVLibraryPlayback=currentPlayback;
  window.MobileTVRecoverEpisode = async (sessionId, position, manual, signal) => {
    const result = await api('/recover', { sessionId, position, manual }, signal);
    const active = window.MobileTVPlayerState()?.sessionId;
    if (active !== sessionId && active !== result.playback.sessionId) return;
    state.playback = result.playback;
    updateControls();
    refreshCollection().catch(() => {});
  };
  window.MobileTVLibrarySkipNext=async()=>{const current=currentPlayback();return current?.kind==='vod'&&current.index<current.episodes.length-1&&$('libraryAutoNext').checked&&!window.MobileTVPlayerState?.()?.metadata?.isLive?next(1,true):false;};
  function updateControls() {
    window.MobileTVSkips?.setState(window.MobileTVPlayerState?.());
    const playback = currentPlayback(); $('libraryPlayerTools').hidden = !playback;
    if (!playback) {
      $('libraryPlayerPrevious').hidden = $('libraryPlayerNext').hidden = true;
      $('libraryChannelDrawer').hidden = $('libraryChannelOsd').hidden = true;
      $('libraryChannelToggle').setAttribute('aria-expanded', 'false');
      return;
    }
    const vod = playback.kind === 'vod';
    $('libraryPlayerTitle').textContent = vod ? `${playback.index + 1} / ${playback.episodes.length} 集` : playback.title;
    const liveEvent=vod&&Boolean(window.MobileTVPlayerState?.()?.metadata?.isLive),multiple=vod&&!liveEvent&&playback.episodes.length>1;
    for(const [id,name,key]of [['libraryPlayerPrevious',vod?'上一集':'上一台','P'],['libraryPlayerNext',vod?'下一集':'下一台','N']]){const button=$(id);button.hidden=vod&&!multiple;button.setAttribute('aria-label',name);button.title=`${name} (${key})`;}
    const busy = state.episodeRequest?.button;
    $('libraryPlayerPrevious').disabled = busy === $('libraryPlayerPrevious') || (vod && playback.index === 0);
    $('libraryPlayerNext').disabled = busy === $('libraryPlayerNext') || (vod && playback.index >= playback.episodes.length - 1);
    $('libraryChooseEpisode').hidden = !vod; $('libraryChooseEpisode').textContent=liveEvent?`线路 ${playback.index+1} / ${playback.episodes.length}`:multiple?`选集 ${playback.index+1} / ${playback.episodes.length}`:'播放线路'; $('libraryAutoNextLabel').hidden = !multiple;
    $('libraryChannelToggle').hidden = vod; updateFavoriteButtons();
    if (vod) $('libraryChannelDrawer').hidden = true;
    $('libraryQualityLabel').hidden = !vod || !playback.qualities || playback.qualities.length <= 1;
    if(vod&&playback.qualities?.length){const signature=JSON.stringify(playback.qualities);if($('libraryQuality').dataset.choices!==signature){$('libraryQuality').replaceChildren(...playback.qualities.map((name,index)=>option(index,name)));$('libraryQuality').dataset.choices=signature;}if (busy !== $('libraryQuality')) $('libraryQuality').value=String(playback.quality||0);}
    const channel = !vod && playback.channels?.find(value => value.id === playback.channelId);
    $('librarySwitchLine').hidden = vod || !channel || channel.lines <= 1;
    if (channel?.lines > 1) $('librarySwitchLine').textContent = `换线 ${playback.channelLine + 1}/${channel.lines}`;
  }
  async function next(direction, automatic = false) {
    clearTimeout(state.digitTimer); state.channelDigits = '';
    const playback = currentPlayback(); if (!playback) return;
    if (playback.kind === 'vod') {
      // An ending must never replace a selection the viewer is already making.
      if (automatic && window.MobileTVLibraryView.isSelectingEpisode()) return false;
      const index = playback.index + direction;
      if (index < 0 || index >= playback.episodes.length) return false;
      const episode = playback.episodes[index] || '第 ' + (index + 1) + ' 集';
      const result = await requestPlayback({
        button: $(direction > 0 ? 'libraryPlayerNext' : 'libraryPlayerPrevious'),
        title: (automatic ? '即将播放' : '正在切换') + ' · ' + episode,
        message: '正在解析播放地址', path: '/next', body: { direction, sessionId: playback.sessionId },
        retry: () => { if (currentPlayback() === playback) next(direction); },
      });
      if (result) refreshCollection().catch(() => {});
      return Boolean(result);
    }
    try { const result = await api('/next', { direction, sessionId: playback.sessionId }); state.playback = result.playback; updateControls(); showChannelOsd(); renderDrawer(); refreshCollection().catch(() => {});return true; }
    catch (error) { if (!automatic || !/边界/.test(error.message)) toast(error.message, error); return false; }
  }

  function navigateTo(mode) {
    setMode(mode);
    $('libraryView').scrollTop = 0;
    browseViewport().scrollTop = 0;
    $(mode === 'cast' ? 'castTitle' : mode === 'music' ? 'musicTitle' : 'libraryTitle').focus({ preventScroll: true });
  }
  for (const button of document.querySelectorAll('[data-library-nav]')) {
    button.addEventListener('click', () => navigateTo(button.dataset.libraryNav));
  }
  $('openFilmLibrary').addEventListener('click', () => navigateTo('vod'));
  $('brandHome').addEventListener('click', event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    navigateTo('cast');
  });
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.key !== '/' || event.isComposing || event.ctrlKey || event.metaKey || event.altKey ||
        state.mode === 'cast' || state.playerVisible || document.querySelector('dialog[open], #logDrawer.open') ||
        event.target.closest?.('input, select, textarea, [contenteditable]')) return;
    const search = state.mode === 'music' ? $($('musicOnlineTools').hidden ? 'musicSearch' : 'lxKeyword')
      : state.shelf !== 'browse' ? $('libraryCollectionSearch')
      : $(state.mode === 'live' ? 'libraryLiveSearch' : 'librarySearch');
    const target = search?.getClientRects().length ? search : browseViewport().querySelector('.subscription-entry input');
    if (!target) return;
    event.preventDefault();
    target.focus();
  });
  for (const button of document.querySelectorAll('[data-library-shelf]')) button.addEventListener('click', () => { begin(); state.shelf = button.dataset.libraryShelf; renderShelf(); if (state.shelf !== 'browse') refreshCollection().catch(report); else if (state.mode === 'live') loadChannels(); else loadHome(); });
  $('librarySavedSource').addEventListener('change', async event => {
    const selector = event.target;
    await switchSource(selector.value);
    if (document.activeElement === document.body && !state.playerVisible && state.mode !== 'cast') selector.focus({ preventScroll: true });
  });
  $('libraryManageSources').addEventListener('click', () => {
    if (!state.changingSubscription) backupStatus('');
    $('librarySourcesDialog').showModal();
    if (!savedSources().length) $('librarySourceUrl').focus();
  });
  $('libraryCloseSources').addEventListener('click', () => $('librarySourcesDialog').close());
  let pendingBackup;
  const backupStatus = (message, error = false) => {
    const feedback = $('librarySourceStatus');
    feedback.textContent = message;
    feedback.classList.toggle('error', error);
    if (error) feedback.scrollIntoView({ block: 'nearest' });
  };
  function cancelRestore() {
    pendingBackup = null;
    $('libraryBackupPreview').hidden = true;
    $('libraryBackupFile').value = '';
  }
  $('librarySourcesDialog').addEventListener('close', cancelRestore);
  $('libraryImportFile').addEventListener('click', () => $('libraryBackupFile').click());
  $('libraryBackupFile').addEventListener('change', async event => {
    const file = event.target.files[0];
    if (!file) return;
    cancelRestore();
    const kind = sourceKind();
    const request = pendingBackup = { kind };
    backupStatus('正在读取备份…');
    try {
      if (file.size > 16 * 1024 * 1024) throw new Error('请选择不超过 16 MiB 的 JSON 备份。');
      const data = JSON.parse((await file.text()).replace(/^\uFEFF/, ''));
      if (pendingBackup !== request) return;
      if (data?.format !== 'MobileTV-subscriptions' || data.version !== 1 || !Array.isArray(data.sources) || !data.sources.length) {
        throw new Error('请选择由 MobileTV 导出的订阅备份。');
      }
      if (data.kind !== kind) throw new Error(kind === 'live' ? '请选择直播备份。点播备份请在影视片库导入。' : '请选择点播备份。直播备份请在直播电视导入。');
      const active = data.sources.find(item => item?.id === data.activeId);
      if (!active) throw new Error('备份缺少当前订阅，请检查文件。');
      request.file = data;
      const label = kind === 'live' ? '直播' : '点播';
      $('libraryBackupDetails').textContent = '将导入 ' + data.sources.length + ' 个' + label + '订阅，选中「' +
        String(active.name || '').slice(0, 80) + '」。相同地址将更新，其他订阅会保留。';
      backupStatus('');
      $('libraryBackupPreview').hidden = false;
      $('libraryCancelRestore').focus();
    } catch (error) {
      if (pendingBackup !== request) return;
      cancelRestore();
      backupStatus(error instanceof SyntaxError ? '文件不是有效的 JSON，请重新选择。' : error.message, true);
    }
  });
  $('libraryCancelRestore').addEventListener('click', () => {
    cancelRestore();
    backupStatus('');
    $('libraryImportFile').focus();
  });
  $('libraryConfirmRestore').addEventListener('click', () => {
    if (pendingBackup?.kind === sourceKind() && pendingBackup.file) {
      changeSubscription('/sources/restore', { file: pendingBackup.file }, '正在校验并导入订阅…');
    }
  });
  $('libraryExportFile').addEventListener('click', async () => {
    const kind = sourceKind(), button = $('libraryExportFile');
    button.disabled = true;
    backupStatus('正在生成备份…');
    try {
      const file = await api('/sources/export', { kind });
      const blob = new Blob([JSON.stringify(file)], { type: 'application/json' });
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = 'MobileTV-' + (kind === 'live' ? '直播' : '点播') + '订阅-' + new Date().toISOString().slice(0, 10) + '.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 30000);
      backupStatus('已生成 ' + file.sources.length + ' 个订阅的备份，请查看下载列表。');
    } catch (error) { backupStatus(error.message, true); }
    finally { button.disabled = state.changingSubscription || !savedSources().length; }
  });
  const retryCurrentView = () => {
    if (state.shelf !== 'browse') return refreshCollection().catch(report);
    if (state.mode === 'live') return loadChannels(true);
    if (state.keyword) return $('librarySearchAll').checked ? searchSources(state.keyword) : loadList(state.page || 1, true);
    if (state.category) return loadList(state.page || 1, true);
    return loadHome(true);
  };
  $('libraryVerify').addEventListener('click', async () => { try { await api('/browser/open', { siteKey: state.site, verifyUrl: state.verifyUrl }); toast('完成验证或登录后，点击“重试”。'); } catch (error) { toast(error.message); } });
  $('libraryVerifyRetry').addEventListener('click', retryCurrentView);
  $('libraryApiSearch').addEventListener('click', event => {
    const title=$('librarySearch').value.trim() || state.keyword;
    if (!title) { $('librarySearch').focus(); toast('请输入要在点播接口搜索的片名。'); return; }
    openMatches({searchTitle:title,scope:'api'},event.currentTarget);
  });
  $('libraryClearHistory').addEventListener('click', () => {
    $('libraryClearTitle').textContent = '清空全部 ' + state.collection.history.length + ' 条播放记录？';
    $('libraryClearDialog').showModal();
  });
  $('libraryClearCancel').addEventListener('click', () => $('libraryClearDialog').close());
  $('libraryClearConfirm').addEventListener('click', async () => {
    $('libraryClearDialog').close();
    $('libraryClearHistory').disabled = true;
    try {
      state.collection = await api('/collection/remove', { kind: 'history', clear: true });
      renderCollectionCounts();
      if (state.shelf === 'history') {
        state.collectionQuery = '';
        $('libraryCollectionSearch').value = '';
        renderCollection();
        document.querySelector('[data-library-shelf="history"]').focus({ preventScroll: true });
      }
      toast('已清空播放历史');
    } catch (error) { toast(error.message); }
    finally { $('libraryClearHistory').disabled = false; }
  });
  $('libraryDetailFavorite').addEventListener('click', event => toggleFavorite({ kind: 'vod', siteKey: state.detailSite || state.site, vodId: state.detail?.id }, event.currentTarget));
  $('libraryPlayerFavorite').addEventListener('click', event => toggleFavorite(currentPlayback(), event.currentTarget));
  $('libraryLiveFavorites').addEventListener('click', () => { state.liveFavorites = !state.liveFavorites; $('libraryLiveFavorites').setAttribute('aria-pressed', String(state.liveFavorites)); renderChannels(); });
  $('libraryLiveResume').addEventListener('click', enterTelevision);
  $('libraryChannelToggle').addEventListener('click', () => toggleChannels()); $('libraryCloseChannels').addEventListener('click', () => toggleChannels(false));
  $('libraryDrawerSearch').addEventListener('input', renderDrawer);
  window.addEventListener('resize', () => {
    if (!$('libraryChannelDrawer').hidden && document.activeElement?.closest('.live-guide-row, .live-guide-group')) {
      document.activeElement.scrollIntoView({ block: 'center' });
    }
  });
  $('liveGuideBack').addEventListener('click', () => { toggleChannels(false); $('btnStopCast').click(); });
  $('libraryChannelDrawer').addEventListener('keydown', event => {
    if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target, key = event.key;
    const inSearch = target === $('libraryDrawerSearch');
    if (key === 'Escape' || (!inSearch && key.toLowerCase() === 'c')) {
      event.preventDefault();
      if (inSearch && target.value) { target.value = ''; renderDrawer(); }
      else toggleChannels(false);
      return;
    }
    const group = target.closest('.live-guide-group'), row = target.closest('.live-guide-row');
    if (inSearch) {
      if (key === 'ArrowDown' || key === 'Enter') { event.preventDefault(); focusGuideChannel(); }
      return;
    }
    if (key === 'Enter' && (group || row)) {
      event.preventDefault();
      if (!event.repeat) {
        target.click();
        if (group) focusGuideChannel();
      }
      return;
    }
    if (key === 'ArrowLeft' || key === 'ArrowRight') {
      event.preventDefault();
      if (key === 'ArrowLeft') {
        if (target.matches('.live-guide-star')) row.querySelector('.live-drawer-channel').focus();
        else $('libraryDrawerGroup').querySelector('[aria-pressed=true]')?.focus();
      } else if (group) { group.click(); focusGuideChannel(); }
      else if (row) row.querySelector('.live-guide-star').focus();
      return;
    }
    if (!['ArrowUp', 'ArrowDown'].includes(key)) return;
    event.preventDefault();
    const buttons = [...document.querySelectorAll(group ? '.live-guide-group' : '.live-drawer-channel')];
    const index = buttons.indexOf(group || row?.querySelector('.live-drawer-channel'));
    const selected = buttons[(index + (key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length];
    if (selected) {
      if (group) selected.click();
      else selected.focus();
      document.activeElement.scrollIntoView({ block: 'nearest' });
    }
  });
  document.addEventListener('pointerdown', event => { if (!$('libraryChannelDrawer').hidden && !event.target.closest('#libraryChannelDrawer, #libraryChannelToggle')) toggleChannels(false); });
  $('librarySourceForm').addEventListener('submit', event => { event.preventDefault(); importSource($('librarySourceUrl').value); });
  $('libraryRetry').addEventListener('click', retryCurrentView);
  $('librarySiteBrowser').addEventListener('click', async () => { if (!state.site) return; try { await api('/browser/open', { siteKey: state.site, verifyUrl:state.verifyUrl||'' }); status('已打开独立站点浏览器，完成验证或登录后点击“重试”。'); } catch(error) { report(error); } });
  $('librarySiteSettings').addEventListener('click', async () => {
    if (!state.site) return;
    try { const value = await api('/site/settings?site=' + encodeURIComponent(state.site)); $('librarySettingsTitle').textContent = value.name; $('libraryEndpoint').value = /^https?:/.test(value.endpoint) ? value.endpoint : ''; $('libraryCookie').value = ''; $('libraryRemoveCookie').checked = false; $('libraryAccountStatus').textContent = value.hasCookie ? '已保存账号，留空不会覆盖。站点浏览器使用独立的本机登录状态。' : '尚未手动保存账号。可粘贴自己的 Cookie，或使用站点浏览器完成登录。'; $('librarySettingsStatus').textContent = ''; $('librarySettingsDialog').showModal(); } catch(error) { report(error); }
  });
  $('libraryCloseSettings').addEventListener('click', () => $('librarySettingsDialog').close());
  let accounts = [];
  async function renderCleanup() {
    $('libraryQuarkCleanup').hidden=$('libraryAccountProvider').value!=='quark';
    if($('libraryQuarkCleanup').hidden)return;
    try{const data=await api('/quark/cleanup');$('libraryCleanupMode').value=data.mode;$('libraryCleanupStatus').textContent=data.last?`最近清理 ${data.last.removed} 集 · ${(data.last.bytes/1024**3).toFixed(2)} GiB`:`已记录 ${data.tracked} 集转存；当前播放不会被清理。`;}catch(e){$('libraryCleanupStatus').textContent=e.message;}
  }
  $('libraryCleanupMode').addEventListener('change',async event=>{event.target.disabled=true;try{await api('/quark/cleanup/settings',{mode:event.target.value});toast('自动清理设置已保存');}catch(e){toast(e.message);}finally{event.target.disabled=false;renderCleanup();}});
  $('libraryCleanupNow').addEventListener('click',async event=>{const button=event.currentTarget;button.disabled=true;$('libraryCleanupStatus').textContent='正在核对文件归属并清理…';try{const data=await api('/quark/cleanup',{});$('libraryCleanupStatus').textContent=data.message||`已清理 ${data.removed} 集 · ${(data.bytes/1024**3).toFixed(2)} GiB，文件已进入夸克回收站。`;}catch(e){$('libraryCleanupStatus').textContent=e.message;}finally{button.disabled=false;}});
  function renderAccount() {
    const provider = $('libraryAccountProvider').value, account = accounts.find(a => a.provider === provider);
    $('libraryAliTokens').hidden = provider !== 'ali'; $('libraryAccountCookie').value = ''; $('libraryAccessToken').value = ''; $('libraryRefreshToken').value = ''; $('libraryClearAccount').checked = false;
    $('libraryAccountSummary').textContent = !account?.configured ? '尚未保存账号，可在官方页面登录后保存浏览器登录状态。' : account.status==='verified' ? '上次会话检查通过：'+new Date(account.checkedAt).toLocaleString() : account.status==='expired' ? '登录已失效，请重新登录并同步。' : account.status==='unavailable' ? '账号资料已保存，最近一次检查未完成，请检查网络后重试。' : '账号资料已保存，尚未验证登录；留空不会覆盖已有配置。';
    $('libraryAccountMessage').textContent = '';
    renderCleanup();
  }
  $('libraryAccounts').addEventListener('click', async () => { try { accounts = (await api('/accounts')).accounts; renderAccount(); $('libraryAccountsDialog').showModal(); } catch(error) { report(error); } });
  document.addEventListener('mobiletv-accounts',async event=>{try{accounts=(await api('/accounts')).accounts;if(event.detail?.provider)$('libraryAccountProvider').value=event.detail.provider;renderAccount();if(!$('libraryAccountsDialog').open)$('libraryAccountsDialog').showModal();}catch(error){toast(error.message);}});
  $('libraryCloseAccounts').addEventListener('click', () => $('libraryAccountsDialog').close());
  $('libraryAccountProvider').addEventListener('change', renderAccount);
  $('libraryAccountLogin').addEventListener('click', async () => { try { await api('/accounts/login', {provider:$('libraryAccountProvider').value}); $('libraryAccountMessage').textContent = '在已打开的官方页面完成登录，再点击“保存浏览器登录状态”。'; } catch(error) { $('libraryAccountMessage').textContent = error.message; } });
  async function accountAction(route,message,button){const provider=$('libraryAccountProvider').value;button.disabled=true;try{accounts=(await api('/accounts/'+route,{provider})).accounts;if($('libraryAccountProvider').value===provider){renderAccount();$('libraryAccountMessage').textContent=message;}}catch(error){try{accounts=(await api('/accounts')).accounts;}catch{}if($('libraryAccountProvider').value===provider){renderAccount();$('libraryAccountMessage').textContent=error.message;}}finally{button.disabled=false;}}
  $('libraryAccountSync').addEventListener('click',event=>accountAction('sync','浏览器登录状态已验证并保存。',event.currentTarget));
  $('libraryAccountCheck').addEventListener('click',event=>accountAction('check','登录检查通过。',event.currentTarget));
  $('libraryAccountLogout').addEventListener('click',event=>accountAction('logout','当前账号已退出，保存的凭据及独立浏览器会话已清除。',event.currentTarget));
  $('libraryAccountForm').addEventListener('submit', async event => {
    event.preventDefault(); const body = {provider:$('libraryAccountProvider').value};
    if ($('libraryClearAccount').checked) Object.assign(body,{cookie:'',accessToken:'',refreshToken:''});
    else { if($('libraryAccountCookie').value.trim())body.cookie=$('libraryAccountCookie').value.trim(); if($('libraryAccessToken').value.trim())body.accessToken=$('libraryAccessToken').value.trim(); if($('libraryRefreshToken').value.trim())body.refreshToken=$('libraryRefreshToken').value.trim(); }
    try { accounts = (await api('/accounts',body)).accounts; renderAccount(); $('libraryAccountMessage').textContent = '账号已保存到本机。'; } catch(error) { $('libraryAccountMessage').textContent = error.message; }
  });
  $('librarySettingsForm').addEventListener('submit', async event => {
    event.preventDefault(); const body = { siteKey: state.site, endpoint: $('libraryEndpoint').value.trim() }; if ($('libraryRemoveCookie').checked) body.cookie = ''; else if ($('libraryCookie').value.trim()) body.cookie = $('libraryCookie').value.trim();
    try { await api('/site/settings', body); $('librarySettingsDialog').close(); status('设置已保存'); loadHome(); } catch(error) { $('librarySettingsStatus').textContent = error.message; }
  });
  const SEARCH_HISTORY_KEY = 'mobiletv-search-history';
  function loadSearchHistory() {
    try { const parsed = JSON.parse(localStorage.getItem(SEARCH_HISTORY_KEY) || '[]'); return Array.isArray(parsed) ? parsed.filter(v => typeof v === 'string' && v.trim()).slice(0, 16) : []; }
    catch { return []; }
  }
  function saveSearchHistory(items) {
    state.searchHistory = items.slice(0, 16);
    try { localStorage.setItem(SEARCH_HISTORY_KEY, JSON.stringify(state.searchHistory)); } catch {}
    renderSearchHistory();
  }
  function recordSearchHistory(keyword) {
    const term = String(keyword || '').trim().slice(0, 80);
    if (!term) return;
    const list = (state.searchHistory || loadSearchHistory()).filter(item => item.toLowerCase() !== term.toLowerCase());
    list.unshift(term);
    saveSearchHistory(list);
  }
  const historyRow = $('librarySearchHistory');
  const historyList = $('librarySearchHistoryList');
  const historyToggle = $('libraryExpandSearchHistory');
  let historyExpanded = false;

  // Measure actual line breaks, including translated text, font scaling and the clear action.
  // Hidden items must also leave the tab order. Reserve the toggle only when it is needed.
  function fitSearchHistory() {
    if (!historyRow.clientWidth) return;
    const focused = document.activeElement;
    const items = [...historyList.children];
    for (const item of items) item.hidden = false;
    historyToggle.hidden = true;
    const overflow = items.length > 1 && items.at(-1).offsetTop !== items[0].offsetTop;
    historyExpanded = historyExpanded && overflow;
    historyToggle.querySelector('span').textContent = historyExpanded ? '收起' : '展开';
    historyToggle.setAttribute('aria-expanded', String(historyExpanded));
    historyToggle.hidden = !overflow;
    if (overflow && !historyExpanded) {
      const top = items[0].offsetTop;
      const extra = items.filter(item => item.offsetTop !== top);
      for (const item of extra) item.hidden = true;
      if (extra.some(item => item.contains(focused))) historyToggle.focus({ preventScroll: true });
    }
    if (focused === historyToggle) {
      (overflow ? historyToggle : items[0]?.firstElementChild)?.focus({ preventScroll: true });
    }
  }
  let historyWidth = 0;
  new ResizeObserver(([entry]) => {
    if (historyWidth === entry.contentRect.width) return;
    historyWidth = entry.contentRect.width;
    fitSearchHistory();
  }).observe(historyRow);

  function renderSearchHistory() {
    const list = state.searchHistory;
    historyRow.hidden = !list.length;
    historyList.replaceChildren();
    for (const [index, term] of list.entries()) {
      const chip = node('span', 'search-history-item');
      const use = node('button', 'search-history-term', term);
      use.type = 'button';
      use.title = '搜索：' + term;
      use.addEventListener('click', () => {
        $('librarySearch').value = term;
        submitSearch();
        $('librarySearch').focus({ preventScroll: true });
      });
      const del = node('button', 'search-history-del', '×');
      del.type = 'button';
      del.title = '删除搜索记录';
      del.setAttribute('aria-label', '删除搜索记录：' + term);
      del.addEventListener('click', () => {
        saveSearchHistory(list.filter((_, i) => i !== index));
        const visible = historyList.querySelectorAll('.search-history-item:not([hidden]) .search-history-del');
        (visible[Math.min(index, visible.length - 1)] || $('librarySearch')).focus({ preventScroll: true });
      });
      chip.append(use, del);
      historyList.append(chip);
    }
    fitSearchHistory();
  }
  state.searchHistory = loadSearchHistory();
  renderSearchHistory();
  historyToggle.addEventListener('click', () => {
    const firstHidden = historyList.querySelector('[hidden]');
    historyExpanded = !historyExpanded;
    fitSearchHistory();
    if (historyExpanded && historyToggle.matches(':focus-visible')) firstHidden?.firstElementChild.focus({ preventScroll: true });
  });
  historyRow.addEventListener('keydown', event => {
    if (event.key === 'Escape' && historyExpanded) {
      event.preventDefault();
      historyExpanded = false;
      fitSearchHistory();
      historyToggle.focus();
    }
  });

  let clearedSearches, undoTimer;
  function dismissUndo() {
    clearTimeout(undoTimer);
    clearedSearches = null;
    $('librarySearchUndo').hidden = true;
  }
  $('libraryClearSearchHistory').addEventListener('click', () => {
    clearedSearches = state.searchHistory;
    historyExpanded = false;
    saveSearchHistory([]);
    $('librarySearchUndo').hidden = false;
    $('libraryUndoClearSearch').focus({ preventScroll: true });
    undoTimer = setTimeout(() => {
      if (document.activeElement === $('libraryUndoClearSearch')) $('librarySearch').focus({ preventScroll: true });
      dismissUndo();
    }, 8000);
  });
  $('libraryUndoClearSearch').addEventListener('click', () => {
    if (clearedSearches) saveSearchHistory(clearedSearches);
    dismissUndo();
    $('librarySearch').focus({ preventScroll: true });
  });
  $('libraryCollectionSearch').addEventListener('input', event => { state.collectionQuery = event.target.value; renderCollection(); });
  $('libraryCollectionSearch').addEventListener('search', event => { state.collectionQuery = event.target.value; renderCollection(); });
  function submitSearch() {
    if(!state.site)return;state.keyword=$('librarySearch').value.trim();state.category='';state.filters={};renderFilters();syncSearchUi();
    if(!state.keyword){loadHome();return;}
    dismissUndo();
    historyExpanded = false;
    recordSearchHistory(state.keyword);
    if($('librarySearchAll').checked)searchSources(state.keyword);else loadList(1);
  }
  $('librarySite').addEventListener('change', () => { const searching=Boolean(state.keyword);state.site = $('librarySite').value;state.verifyUrl='';$('librarySearchAll').checked=Boolean(state.config?.sites.find(item=>item.key===state.site)?.discovery);syncSearchUi();if(searching)submitSearch();else loadHome(); });
  $('librarySearchForm').addEventListener('submit', event => { event.preventDefault();submitSearch(); });
  $('librarySearchAll').addEventListener('change',()=>{syncSearchUi();if(state.keyword)submitSearch();});
  $('libraryResetSearch').addEventListener('click',()=>{$('librarySearch').value='';loadHome();});
  $('librarySearch').addEventListener('search',()=>{if(!$('librarySearch').value.trim()&&state.keyword)loadHome();});
  $('libraryCancelSearch').addEventListener('click', () => { state.fetching?.abort(); state.request++; $('libraryCancelSearch').hidden = true; const count=$('libraryResults').querySelectorAll('.vod-card').length;if(!count)placeholder('搜索已停止，可修改关键词后重试。');status(`已停止搜索 · ${count} 个结果`); });
  $('libraryPrevious').addEventListener('click', () => loadList(state.page - 1)); $('libraryMore').addEventListener('click', () => loadList(state.page + 1));
  $('libraryMatchDate').addEventListener('change', () => { if (state.events) renderEvents(state.events); }); $('libraryMatchStatus').addEventListener('change', () => { if (state.events) renderEvents(state.events); });
  $('libraryCloseDetail').addEventListener('click', () => $('libraryDetail').close()); $('libraryLines').addEventListener('change', () => { state.line = Number($('libraryLines').value); renderEpisodes(); });
  $('libraryCloseMatches').addEventListener('click',()=>$('libraryMatches').close());$('libraryMatchesCancel').addEventListener('click',stopMatches);$('libraryMatchesRetry').addEventListener('click',()=>{if(state.matchVideo)openMatches(state.matchVideo);});
  $('libraryMatches').addEventListener('close',()=>{if($('libraryMatches').open)return;state.matchSearch?.controller.abort();state.matchSearch=null;$('libraryMatches').setAttribute('aria-busy','false');state.matchTrigger?.focus({preventScroll:true});});
  $('libraryDetail').addEventListener('close',()=>{if(!$('libraryDetail').open){if(state.episodeRequest?.inline)cancelEpisodeRequest();$('libraryDetailStatus').classList.remove('is-resolving');if(state.detailRequest!=null){if(state.detailRequest===state.request){state.fetching?.abort();state.request++;status('已取消读取选集');}state.detailRequest=null;detailLoading(false);}}});
  $('libraryDetailPicture').addEventListener('error', () => { $('libraryDetailPicture').hidden = true; });
  $('libraryLiveSource').addEventListener('change', () => {
    state.liveSource = $('libraryLiveSource').value;
    try { localStorage.setItem('mobiletv-live-list-' + state.config.liveId, state.liveSource); } catch {}
    updateLiveResume();
    loadChannels();
  });
  $('libraryLiveGroup').addEventListener('change', () => { state.channelLimit = 300; renderChannels(); }); $('libraryLiveSearch').addEventListener('input', () => { state.channelLimit = 300; renderChannels(); });
  $('libraryMoreChannels').addEventListener('click', () => { state.channelLimit += 300; renderChannels(); });
  $('libraryPlayerPrevious').addEventListener('click', () => next(-1)); $('libraryPlayerNext').addEventListener('click', () => next(1));
  function changeQuality(quality) {
    const current = currentPlayback(), button = $('libraryQuality');
    if (current?.kind !== 'vod') return;
    button.value = String(quality);
    return requestPlayback({
      button, title: '正在切换 · ' + current.qualities[quality], message: '正在读取新画质',
      path: '/play', body: { ...current, quality, resumePosition: window.MobileTVPlaybackPosition?.() || 0 },
      retry: () => { if (currentPlayback() === current) changeQuality(quality); },
    });
  }
  $('libraryQuality').addEventListener('change', event => changeQuality(Number(event.target.value)));
  $('libraryChooseEpisode').addEventListener('click', () => { const current = currentPlayback(); if (!current || current.kind !== 'vod') return; showDetail(current.vodId,false,current.title,current.siteKey); });
  $('librarySwitchLine').addEventListener('click', () => { const current = currentPlayback(); if (!current || current.kind !== 'live') return; const channel = current.channels.find(value => value.id === current.channelId); state.liveSource = current.sourceKey; playChannel(current.channelId, (current.channelLine + 1) % channel.lines); });
  try { $('libraryAutoNext').checked = localStorage.getItem('mobiletv-auto-next') !== 'off'; } catch {}
  $('libraryAutoNext').addEventListener('change', () => { try { localStorage.setItem('mobiletv-auto-next', $('libraryAutoNext').checked ? 'on' : 'off'); } catch {} });
  function playNextOnEnd() {
    const current = currentPlayback();
    if (current?.kind === 'vod' && !window.MobileTVPlayerState?.()?.metadata?.isLive &&
        current.episodes.length > 1 && $('libraryAutoNext').checked) next(1, true);
  }
  $('tvVideo').addEventListener('ended', () => { if (!window.MobileTVPlayerState?.()?.output) playNextOnEnd(); });
  window.addEventListener('mobiletv-media-ended', () => { if (!window.MobileTVPlayerState?.()?.output) playNextOnEnd(); });
  window.addEventListener('mobiletv-output-ended', playNextOnEnd);
  setInterval(updateControls, 800);
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.isComposing || event.repeat || /^(INPUT|TEXTAREA|SELECT)$/.test(event.target?.tagName || '') || event.target?.isContentEditable || document.querySelector('dialog[open]') || $('logDrawer')?.classList.contains('open')) return;
    const current = currentPlayback();
    if (current?.kind === 'live') {
      if (event.key.toLowerCase() === 'c') { event.preventDefault(); toggleChannels(); return; }
      if (['PageUp', 'PageDown'].includes(event.key)) { event.preventDefault(); next(event.key === 'PageUp' ? -1 : 1); return; }
      if (/^\d$/.test(event.key)) {
        event.preventDefault(); state.digitSession = current.sessionId; state.channelDigits = ((state.channelDigits || '') + event.key).slice(-4); showChannelOsd('选台 ' + state.channelDigits + ' · Enter 确认');
        clearTimeout(state.digitTimer); state.digitTimer = setTimeout(tuneNumber, 1400); return;
      }
      if (event.key === 'Enter' && state.channelDigits) { event.preventDefault(); clearTimeout(state.digitTimer); tuneNumber(); return; }
      if (window.MobileTVPlayerState?.()?.output || !$('libraryChannelDrawer').hidden ||
          document.querySelector('#playerOptions[open], #playerRate[open]')) return;
      if (event.key === 'Enter' && !event.target.closest?.('button, summary, a')) {
        event.preventDefault();
        toggleChannels(true);
        return;
      }
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
        event.preventDefault();
        if (state.tuning) return;
        state.tuning = true;
        next(event.key === 'ArrowUp' ? -1 : 1).finally(() => { state.tuning = false; });
        return;
      }
    }
    if (current && ['n', 'p'].includes(event.key.toLowerCase())) { event.preventDefault(); next(event.key.toLowerCase() === 'n' ? 1 : -1); }
  });
  function tuneNumber() { const current = currentPlayback(), digits = Number(state.channelDigits); state.channelDigits = ''; if (current?.kind !== 'live' || current.sessionId !== state.digitSession) return; const channel = current.channels[digits - 1]; if (channel) { state.liveSource = current.sourceKey; playChannel(channel.id); } else showChannelOsd('没有这个频道'); }
  (async () => {
    let mode = 'cast';
    try { mode = localStorage.getItem('mobiletv-section') || 'cast'; } catch {}
    try {
      const config = await api('/config');
      if (state.config || state.changingSubscription) return;
      renderConfig(config);
      // Browsing can start as soon as configuration arrives, independently of history and playback.
      if (state.request === 0) setMode(['cast', 'vod', 'live', 'music'].includes(mode) ? mode : 'cast');
      else if (state.shelf === 'browse') setMode(state.mode);
    } catch (error) {
      status(error.message, true);
    } finally {
      refreshCollection().catch(() => toast('暂时无法读取历史和收藏'));
      api('/playback').then(result => {
        if (!state.playback) state.playback = result.playback;
        updateControls();
      }).catch(() => {});
    }
  })();
})();
