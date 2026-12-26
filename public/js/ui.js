(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const bind = (id, handler) => $(id)?.addEventListener('click', handler);
  bind('btnClosePlayerOptions',()=>{const settings=$('playerOptions');if(settings){settings.open=false;settings.querySelector('summary')?.focus({preventScroll:true});}});
  let toastTimer;
  let logTrigger;
  document.documentElement.dataset.inputMode='pointer';
  document.addEventListener('pointerdown',()=>{document.documentElement.dataset.inputMode='pointer';},{capture:true,passive:true});
  document.addEventListener('keydown',event=>{if(event.key==='Tab'&&!event.ctrlKey&&!event.metaKey&&!event.altKey)document.documentElement.dataset.inputMode='keyboard';},true);

  function placeToast(element) {
    const focused=document.activeElement?.closest('dialog[open]');
    const dialog=focused||[...document.querySelectorAll('dialog[open]')].at(-1);
    const parent=dialog||document.body;
    if(element.parentElement!==parent)parent.append(element);
    if(typeof element.showPopover==='function'){
      element.popover='manual';
      if(element.matches(':popover-open'))element.hidePopover();
      element.showPopover();
    }
  }

  function toast(message, details) {
    const element = $('toast');
    if (!element) return;
    element.textContent = message;
    if (details) element.append(errorActions(message, details));
    placeToast(element);
    element.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      element.classList.remove('show');
      if (typeof element.hidePopover === 'function' && element.matches(':popover-open')) element.hidePopover();
      element.querySelector('.error-actions')?.remove();
    }, details ? 10000 : 2600);
  }
  document.addEventListener('close',event=>{const element=$('toast');if(event.target.tagName==='DIALOG'&&element?.classList.contains('show'))placeToast(element);},true);
  let titleSection = '投屏', titleMedia = '', darkFrame;
  const windowControls = navigator.windowControlsOverlay;
  const customWindowControls = window.mobileTVWindowControls || null;
  let customMaxBtn = null;
  if (customWindowControls) {
    const bar = document.createElement('div');
    bar.className = 'window-controls';
    bar.setAttribute('aria-label', '窗口控制');
    const makeBtn = (cls, label, svgPath, handler) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'window-control-btn ' + cls;
      btn.setAttribute('aria-label', label);
      btn.title = label;
      btn.innerHTML = `<svg viewBox="0 0 12 12" aria-hidden="true">${svgPath}</svg>`;
      btn.addEventListener('click', handler);
      return btn;
    };
    const minBtn = makeBtn('is-minimize', '最小化', '<path d="M2 6h8"/>', () => customWindowControls.minimize());
    customMaxBtn = makeBtn('is-maximize', '最大化', '<rect x="2" y="2" width="8" height="8" rx="1"/>', () => customWindowControls.toggleMaximize());
    const closeBtn = makeBtn('is-close', '关闭', '<path d="M2.5 2.5l7 7M9.5 2.5l-7 7"/>', () => customWindowControls.close());
    bar.append(minBtn, customMaxBtn, closeBtn);
    document.body.append(bar);
    customWindowControls.onMaximized(maximized => {
      document.documentElement.toggleAttribute('data-window-maximized', maximized);
      if (customMaxBtn) {
        const label = maximized ? '还原' : '最大化';
        customMaxBtn.setAttribute('aria-label', label);
        customMaxBtn.title = label;
        customMaxBtn.innerHTML = maximized
          ? '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M3.5 3.5V2h6.5v6.5H8.5"/><rect x="2" y="3.5" width="6.5" height="6.5" rx=".8"/></svg>'
          : '<svg viewBox="0 0 12 12" aria-hidden="true"><rect x="2" y="2" width="8" height="8" rx="1"/></svg>';
      }
    });
  }
  function syncWindowControls() {
    const active = Boolean((windowControls?.visible || customWindowControls) && !document.fullscreenElement);
    document.documentElement.toggleAttribute('data-window-controls', active);
    document.documentElement.toggleAttribute('data-custom-window-controls', Boolean(customWindowControls && !document.fullscreenElement));
  }
  windowControls?.addEventListener('geometrychange', syncWindowControls);
  document.addEventListener('fullscreenchange', syncWindowControls);
  syncWindowControls();
  function updateTitle({ section, media } = {}) {
    if (section !== undefined) titleSection = section;
    if (media !== undefined) titleMedia = String(media || '').trim();
    document.title = [...(titleMedia || titleSection)].slice(0, 90).join('') + ' · MobileTV';
    syncFrameColor();
  }
  function syncFrameColor() {
    const dark = document.documentElement.dataset.theme === 'dark' || document.body.classList.contains('casting-active');
    if (dark === darkFrame) return;
    darkFrame = dark;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#0b1120' : '#ffffff');
    window.mobileTVSetWindowControlsDark?.(dark);
  }
  window.MobileTVUI = { toast, updateTitle, errorActions };

  try {
    document.documentElement.dataset.theme = localStorage.getItem('mobiletv-theme') === 'dark' ? 'dark' : 'light';
  } catch {}
  syncFrameColor();
  bind('btnTheme', () => {
    const theme = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = theme;
    syncFrameColor();
    try { localStorage.setItem('mobiletv-theme', theme); } catch {}
  });

  const openDialog = (id) => {
    const dialog = $(id);
    if (dialog && !dialog.open) dialog.showModal();
  };
  let biliToggle,biliHint,biliEnabled=false;
  const tests=$('settingsDialog')?.querySelector('.settings-tests');
  if(tests){
    const section=document.createElement('div'),label=document.createElement('label');section.className='settings-protocol';label.className='protocol-toggle';
    biliToggle=document.createElement('input');biliToggle.type='checkbox';biliToggle.id='bilibiliCastEnabled';biliToggle.disabled=true;label.append(biliToggle,document.createTextNode('B站专用投屏（实验）'));
    biliHint=document.createElement('p');biliHint.className='field-hint';biliHint.id='bilibiliCastHint';biliHint.textContent='支持画质切换、弹幕和分集连播；可用画质取决于视频和账号权限。';const login=document.createElement('button');login.type='button';login.className='btn';login.id='bilibiliAccount';login.textContent='B站账号';login.addEventListener('click',()=>{$('settingsDialog').close();document.dispatchEvent(new CustomEvent('mobiletv-accounts',{detail:{provider:'bili'}}));});section.append(label,biliHint,login);tests.before(section);
    biliToggle.addEventListener('change',async()=>{biliToggle.disabled=true;try{const response=await fetch('/api/bilibili-cast',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({enabled:biliToggle.checked})}),value=await response.json();if(!response.ok)throw new Error(value.error||'未能修改接收设置');biliEnabled=value.enabled;biliHint.textContent=value.active?'接收已开启，在B站投屏列表查找“我的小电视”。支持画质切换、弹幕和分集连播。':'实验接收已关闭。';}catch(error){biliToggle.checked=biliEnabled;biliHint.textContent=error.message;}finally{biliToggle.disabled=false;}});
  }
  bind('btnSettings', async() => {openDialog('settingsDialog');if(biliToggle)try{const response=await fetch('/api/bilibili-cast');if(!response.ok)throw new Error('重启 MobileTV 后可使用该功能');const value=await response.json();biliEnabled=value.enabled;biliToggle.checked=biliEnabled;biliToggle.disabled=false;biliHint.textContent=value.lastError?'实验接收未就绪：'+value.lastError:value.active?'接收已开启，在B站查找“我的小电视”。画质取决于视频和账号权限。':'支持画质切换、弹幕和分集连播；按需开启。';}catch(error){biliHint.textContent=error.message;}});
  bind('btnCloseSettings', () => $('settingsDialog').close());
  bind('changeNetwork', () => {
    $('btnSettings').click();
    $('ipSelect').focus();
  });
  bind('openCastGuide', () => openDialog('castGuide'));
  bind('closeCastGuide', () => $('castGuide').close());
  bind('expandQr', () => openDialog('qrDialog'));
  bind('closeQr', () => $('qrDialog').close());
  bind('clearQuickUrl', () => {
    const input = $('quickUrlInput');
    input.value = '';
    input.dispatchEvent(new Event('input'));
    input.focus();
  });
  bind('btnKeyboardHelp', () => openDialog('keyboardDialog'));
  bind('btnCloseKeyboard', () => $('keyboardDialog').close());
  for (const id of ['btnTestDlna', 'btnTestAirplay']) bind(id, () => $('settingsDialog')?.close());

  document.querySelectorAll('dialog').forEach((dialog) => {
    let startedOutside = false;
    const outside = event => { const bounds = dialog.getBoundingClientRect(); return event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom; };
    dialog.addEventListener('pointerdown', event => { startedOutside = event.target === dialog && outside(event); });
    dialog.addEventListener('click', (event) => {
      if (event.target !== dialog) return;
      if (startedOutside && outside(event)) dialog.close(); startedOutside = false;
    });
  });
  document.addEventListener('pointerdown', event => { const settings = $('playerOptions'); if (settings?.open && !settings.contains(event.target)) settings.open = false; });

  function setLogsOpen(open, trigger) {
    const drawer = $('logDrawer');
    if (!drawer) return;
    drawer.classList.toggle('open', open);
    drawer.setAttribute('aria-hidden', String(!open));
    $('logBackdrop').hidden = !open;
    for (const element of [$('standbyView'), $('libraryView'), $('playerStage'), document.querySelector('.topbar')]) {
      if (element) element.inert = open;
    }
    if (open) {
      logTrigger = trigger || document.activeElement;
      requestAnimationFrame(() => {
        if (drawer.classList.contains('open')) $('btnCloseLogs').focus();
      });
    } else logTrigger?.focus();
  }
  bind('btnOpenLogs', (event) => setLogsOpen(true, event.currentTarget));
  bind('btnHudLogs', (event) => setLogsOpen(true, event.currentTarget));
  bind('btnCloseLogs', () => setLogsOpen(false));
  bind('logBackdrop', () => setLogsOpen(false));

  async function copyText(text, label, trigger) {
    function copied() {
      if (!trigger.closest('.toast')) return toast(label + '已复制');
      // Leave the other domains available for copying from the same toast.
      trigger.textContent = '已复制';
      clearTimeout(trigger.copyTimer);
      trigger.copyTimer = setTimeout(() => { trigger.textContent = '复制' + label; }, 1500);
    }
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        copied();
        return;
      }
    } catch { /* Some embedded browsers only support selection-based copying. */ }
    const input = document.createElement('textarea');
    input.value = text;
    input.readOnly = true;
    input.style.cssText = 'position:fixed;left:-9999px;top:0';
    (trigger.closest('dialog[open]') || document.body).append(input);
    try {
      input.select();
      if (!document.execCommand('copy')) throw new Error('Copy unavailable');
      copied();
    } catch { toast('复制未成功，可选中文字手动复制'); }
    finally { input.remove(); trigger.focus({ preventScroll: true }); }
  }

  function errorActions(message, details, source) {
    const domain = typeof details === 'string' ? details : details?.domain;
    const actions = document.createElement('span');
    actions.className = 'error-actions';
    function button(label, value, parent = actions) {
      const control = document.createElement('button');
      control.type = 'button';
      control.className = 'text-button';
      control.textContent = '复制' + label;
      control.addEventListener('click', () => copyText(value, label, control));
      if (label === '域名') control.setAttribute('aria-label', '复制域名 ' + value);
      parent.append(control);
    }
    const hosts = new Map();
    for (const hop of details?.redirects || []) {
      if (!hosts.has(hop.from)) hosts.set(hop.from, '请求域名');
      hosts.set(hop.to, hop.status + ' 跳转');
    }
    if (domain && !hosts.has(domain)) hosts.set(domain, '失败域名');
    const lines = [source, message];
    const multiple = hosts.size > 1;
    for (const [name, label] of hosts) {
      let row = actions;
      if (multiple) {
        row = document.createElement('span');
        row.className = 'error-host';
        const role = document.createElement('span');
        role.className = 'error-host-label';
        role.textContent = label;
        row.append(role);
        actions.append(row);
      }
      const host = document.createElement('code');
      host.textContent = name;
      row.append(host);
      const failed = multiple && name === domain && label !== '失败域名';
      if (failed) {
        const badge = document.createElement('span');
        badge.className = 'error-host-failed';
        badge.textContent = '失败';
        row.append(badge);
      }
      button('域名', name, row);
      lines.push(multiple ? label + '  ' + name + (failed ? '（失败）' : '') : name);
    }
    if (multiple) button('全部域名', [...hosts.keys()].join('\n'));
    button('错误信息', lines.filter(Boolean).join('\n'));
    return actions;
  }

  bind('btnCopyUrl', event => {
    const text = $('mobileUrlText').textContent;
    if (!text.startsWith('http')) return toast('连接地址还未就绪');
    copyText(text, '连接地址', event.currentTarget);
  });

  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
    const editable = /^(INPUT|TEXTAREA|SELECT)$/.test(event.target?.tagName || '') || event.target?.isContentEditable;
    if (event.key === 'Escape') {
      const dialog = [...document.querySelectorAll('dialog[open]')].at(-1);
      if (dialog) { dialog.close(); event.preventDefault(); }
      else if ($('logDrawer')?.classList.contains('open')) { setLogsOpen(false); event.preventDefault(); }
      else if ($('playerOptions')?.open) { $('btnClosePlayerOptions').click(); event.preventDefault(); }
      return;
    }
    if (event.key === 'Tab' && $('logDrawer')?.classList.contains('open')) {
      const controls = [...$('logDrawer').querySelectorAll('button:not(:disabled), a[href], input, select')];
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (!$('logDrawer').contains(document.activeElement) || (event.shiftKey && document.activeElement === first) || (!event.shiftKey && document.activeElement === last)) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    }
    if (!editable && event.key === '?' && !event.repeat && $('keyboardDialog')) {
      if ($('settingsDialog')?.open || $('logDrawer')?.classList.contains('open')) return;
      openDialog('keyboardDialog');
      event.preventDefault();
    }
    if (!editable && event.key === '/' && !$('standbyView')?.hidden && !document.body.classList.contains('casting-active') &&
        !document.querySelector('dialog[open], #logDrawer.open') && $('quickUrlInput')) {
      event.preventDefault();
      $('quickUrlInput').focus();
    }
    if (event.key === 'Enter' && event.target === $('quickUrlInput')) { event.preventDefault(); $('btnQuickCast').click(); }
    if (event.key === 'Enter' && event.target === $('deviceNameInput')) { event.preventDefault(); $('btnSaveName').click(); }
  });
})();
