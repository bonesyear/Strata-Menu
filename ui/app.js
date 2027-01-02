(() => {
  const { invoke } = window.__TAURI__.core;
  const { listen } = window.__TAURI__.event;
  const { LINE_ICONS, STRATA_GLYPH } = window.StrataIcons;

  const DEPTH_COLORS = ['#1D4E89', '#2A7B78', '#C0802A', '#5B6E83'];
  const CARD_W = 252;
  const GAP = 24;
  const FLYOUT_SLIDE_PX = 16;
  const ROOT_ORDER_KEY = '_root';
  const RAIL_ORDER_KEY = '_rail';

  const SYSTEM_RAIL = [
    { sys: 'pc', name: '此电脑', aliases: '我的电脑 电脑 explorer', icon: LINE_ICONS.pc },
    { sys: 'control', name: '控制面板', aliases: 'control panel', icon: LINE_ICONS.control },
    { sys: 'settings', name: 'Windows 设置', aliases: '系统设置 设置 settings', icon: LINE_ICONS.gear },
  ];

  let status = null;
  let lib = { rootDir: '', rootExists: false, scannedAtMs: 0, totalItems: 0, nonLnkCount: 0, lnkCount: 0, folderCount: 0, folderIcon: '', railFiles: [], folders: [], looseFiles: [] };
  let chain = [];
  let chainBaseDepth = 1;
  let renderedCardKeys = [];
  let connectorRects = [];
  let lastCardMetrics = [];
  let lastLinkSvgHtml = '';
  let lastSyncCardsKey = null;
  let backdropTrackRaf = 0;
  let backdropFrameInFlight = false;
  let enterPrepToken = 0;
  let prepEnterIndices = null;
  let pendingDeferBackdropIndices = [];
  let scanning = false;
  let drawerOpen = false;
  let folderMap = new Map();
  let monitors = [];
  let searchItems = [];
  let searchSel = 0;
  let lastErrorToast = '';
  let bannerCache = { path: '', url: '' };
  let lastBannerWarnPath = '';
  let bannerLoadToken = 0;
  let clearOrderTimer = null;
  let settingsSyncBusy = false;

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  function rebuildFolderMap() {
    folderMap = new Map();
    const walk = (node) => {
      folderMap.set(node.key, node);
      for (const sub of node.folders || []) walk(sub);
    };
    for (const f of lib.folders || []) walk(f);
  }

  function reconcileChain() {
    for (let i = 0; i < chain.length; i++) {
      const node = folderMap.get(chain[i]);
      if (!node || node.depth !== chainBaseDepth + i) {
        chain = chain.slice(0, i);
        break;
      }
    }
    if (!chain.length) chainBaseDepth = 1;
  }

  function rightLimitCss() {
    const dpr = window.devicePixelRatio || 1;
    const winLeft = status && status.winRect ? status.winRect[0] : 0;
    const waRightVp = status && status.workArea ? (status.workArea[2] - winLeft) / dpr : window.screen.availWidth;
    return Math.max((status?.panelWidth || 300) + GAP + CARD_W, waRightVp - 8);
  }

  function ensureChainFits() {
    const panelW = status?.panelWidth || 300;
    const fits = (n) => panelW + GAP + (n - 1) * (CARD_W + GAP) + CARD_W <= rightLimitCss();
    while (chain.length > 1 && !fits(chain.length)) {
      chain = chain.slice(1);
      chainBaseDepth += 1;
    }
    if (!chain.length) chainBaseDepth = 1;
  }

  function showToast(message, type = 'info', duration = 3400) {
    const layer = $('#toast-layer');
    const el = document.createElement('div');
    el.className = 'toast-item' + (type !== 'info' ? ' ' + type : '');
    el.innerHTML = `<span class="toast-dot"></span><div>${esc(message)}</div>`;
    layer.appendChild(el);
    while (layer.children.length > 2) layer.removeChild(layer.firstChild);
    setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, duration);
  }

  function fmtTime(ms) {
    if (!ms) return '尚未完成扫描';
    const d = new Date(ms);
    const p = n => String(n).padStart(2, '0');
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function iconImgHtml(item, cls = '') {
    if (item.icon) return `<img src="${item.icon}" class="${cls}" alt="" draggable="false"/>`;
    return item.ext === 'pdf' ? LINE_ICONS.filePdf : LINE_ICONS.fileTxt;
  }

  function folderIconHtml() {
    if (lib.folderIcon) return `<img src="${lib.folderIcon}" class="folder-png" alt="" draggable="false"/>`;
    return LINE_ICONS.folder;
  }

  // ---------- Brand ----------
  function defaultBrandHtml() {
    const sub = lib.rootDir ? lib.rootDir.replace(/\\/g, '/') : '桌面层级快捷方式库';
    return `<div style="display:flex;align-items:center;width:100%;min-width:0;">
      <div class="brand-mark">${LINE_ICONS.logo}</div>
      <div class="brand-text">
        <div class="brand-name">Strata-Menu<span class="brand-cn">层阶</span></div>
        <div class="brand-root-sub" title="${esc(lib.rootDir)}">${esc(sub)}</div>
      </div>
    </div>`;
  }

  function renderBrand() {
    const mast = $('#masthead');
    const area = $('#brand-area');
    const mode = status?.brandMode || 'logo';
    if (mode === 'hidden') {
      mast.style.display = 'none';
      return;
    }
    mast.style.display = 'flex';
    if (mode === 'banner' && status.bannerPath) {
      if (bannerCache.path === status.bannerPath && bannerCache.url) {
        area.innerHTML = `<div class="brand-banner-wrap" style="width:100%"><img class="brand-banner-img" src="${bannerCache.url}" alt="Banner"/></div>`;
        const img = $('img', area);
        img.onerror = () => fallbackBrandImage('Banner 图片加载失败，已回退到默认 Logo');
        return;
      }
      area.innerHTML = defaultBrandHtml();
      loadBannerImage(status.bannerPath);
      return;
    }
    area.innerHTML = defaultBrandHtml();
  }

  async function loadBannerImage(path) {
    const token = ++bannerLoadToken;
    try {
      const url = await invoke('read_image_data_url', { path });
      if (token !== bannerLoadToken || status.brandMode !== 'banner' || status.bannerPath !== path) return;
      bannerCache = { path, url };
      $('#brand-area').innerHTML = `<div class="brand-banner-wrap"><img class="brand-banner-img" src="${url}" alt="Banner"/></div>`;
      const img = $('#brand-area img');
      img.onerror = () => fallbackBrandImage('Banner 图片损坏或无法解码，已回退到默认 Logo');
    } catch (err) {
      if (token !== bannerLoadToken) return;
      fallbackBrandImage(`Banner 图片加载失败，已回退到默认 Logo（${String(err)}）`);
    }
  }

  function fallbackBrandImage(msg) {
    $('#brand-area').innerHTML = defaultBrandHtml();
    const p = status?.bannerPath || '';
    if (p !== lastBannerWarnPath) {
      lastBannerWarnPath = p;
      showToast(msg, 'warn', 4200);
    }
  }

  // ---------- Icon rail ----------
  function renderRail() {
    $$('.rail-sys-btn').forEach(b => {
      const s = SYSTEM_RAIL.find(x => x.sys === b.dataset.sys);
      b.innerHTML = s ? s.icon : '';
    });
    $('#btn-rail-add').innerHTML = LINE_ICONS.plus;
    const box = $('#rail-custom');
    box.innerHTML = (lib.railFiles || []).map(f => `
      <button class="rail-btn rail-custom-item ${f.broken ? 'is-broken' : ''}" data-rail-key="${esc(f.key)}" data-drag-key="${esc(f.key)}" data-parent-key="${RAIL_ORDER_KEY}" data-kind="rail" title="${esc(f.name)}${f.broken ? '（目标已失效）' : ''}\n${esc(f.relPath)}">${iconImgHtml(f, 'rail-png')}</button>
    `).join('');
  }

  // ---------- L1 list ----------
  function renderL1() {
    const folders = lib.folders || [];
    const loose = lib.looseFiles || [];
    $('#l1-count').textContent = folders.length;
    $('#l1-folders').innerHTML = folders.map(f => `
      <div class="l1-row" data-l1-key="${esc(f.key)}" data-drag-key="${esc(f.key)}" data-parent-key="${ROOT_ORDER_KEY}" data-kind="folder" title="${esc(f.name)}（1 级目录）">
        <span class="l1-ic">${folderIconHtml()}</span>
        <span class="l1-label" style="overflow:hidden;text-overflow:ellipsis;">${esc(f.name)}</span>
        <span class="l1-count">${f.itemCount}</span>
        <span class="l1-chev">${LINE_ICONS.chevron}</span>
      </div>`).join('');

    $('#loose-sec').style.display = loose.length ? '' : 'none';
    $('#loose-count').textContent = loose.length;
    $('#loose-files').innerHTML = loose.map(f => `
      <div class="l1-file ${f.broken ? 'is-broken' : ''}" data-file-key="${esc(f.key)}" data-drag-key="${esc(f.key)}" data-parent-key="${ROOT_ORDER_KEY}" data-kind="file" title="${esc(f.relPath)}${f.broken ? '\n（快捷方式目标已不存在）' : ''}">
        <span class="l1-ic">${iconImgHtml(f)}</span>
        <span class="l1-file-label">${esc(f.name)}</span>
        ${f.broken ? `<span class="broken-badge" style="margin-right:2px;">${LINE_ICONS.broken}</span>` : ''}
      </div>`).join('');

    const empty = $('#root-empty');
    if (!lib.rootDir) {
      empty.textContent = '尚未设置根目录。请点击右上角齿轮进入设置选择文件夹，或使用欢迎引导。';
    } else if (!lib.rootExists) {
      empty.textContent = '根目录当前不存在或无法访问，请检查路径后手动刷新，或在设置中更换目录。';
    } else if (!folders.length && !loose.length) {
      empty.textContent = '该根目录下暂无可显示的目录或文件。';
    } else {
      empty.textContent = '';
    }
    renderL1Selected();
  }

  function renderL1Selected() {
    const rootSelKey = chain.length ? chain[0].split('/')[0] : null;
    $$('#l1-folders .l1-row').forEach(el => {
      el.classList.toggle('is-selected', rootSelKey === el.dataset.l1Key);
    });
  }

  // ---------- Footer ----------
  function renderFoot() {
    $('#search-ic').innerHTML = LINE_ICONS.search;
    $('#btn-refresh').innerHTML = LINE_ICONS.refresh;
    $('#btn-settings').innerHTML = LINE_ICONS.gear;
    const dot = $('#scan-dot');
    dot.classList.toggle('is-scanning', scanning);
    dot.title = scanning ? '正在后台扫描目录…' : '扫描空闲（仅启动/手动/换根目录时扫描）';
    const countEl = $('#item-count');
    if (scanning) {
      countEl.innerHTML = '扫描中…';
    } else {
      countEl.innerHTML = `${lib.totalItems} 项<span class="dim"> · 非lnk </span>${lib.nonLnkCount}`;
    }
    $('#status-subrow').textContent = scanning
      ? '正在后台扫描目录…'
      : `最近扫描 ${fmtTime(lib.scannedAtMs)} · ${lib.scannedAtMs ? (lib.rootExists ? '正常' : '目录不可用') : '未扫描'}`;
    countEl.title = `项目总数：${lib.totalItems}（1–4 级及根目录散文件、_常用）\n非快捷方式文件：${lib.nonLnkCount}，快捷方式：${lib.lnkCount}，文件夹：${lib.folderCount}\n最近扫描：${fmtTime(lib.scannedAtMs)}${scanning ? '\n当前状态：扫描中' : '\n当前状态：已同步（手动/启动扫描模式）'}`;

    const mode = status?.sortMode || 'custom';
    $$('#sort-seg .seg-item').forEach(el => el.classList.toggle('is-active', el.dataset.sort === mode));
  }

  // ---------- Flyouts ----------
  function findFileByKey(key) {
    for (const f of lib.railFiles || []) if (f.key === key) return f;
    for (const f of lib.looseFiles || []) if (f.key === key) return f;
    for (const node of folderMap.values()) {
      for (const f of node.files || []) if (f.key === key) return f;
    }
    return null;
  }

  function fileRowHtml(f, cardIdx, color, parentKey) {
    return `<div class="row row-file ${f.broken ? 'is-broken' : ''}" style="--dc:${color}" data-card="${cardIdx}" data-file-key="${esc(f.key)}" data-drag-key="${esc(f.key)}" data-parent-key="${esc(parentKey)}" data-kind="file" title="${esc(f.relPath)}${f.broken ? '\n快捷方式目标已不存在，可在右键菜单中打开所在位置' : ''}">
      <span class="row-ic">${iconImgHtml(f)}</span>
      <span class="row-label">${esc(f.name)}</span>
      ${f.broken ? `<span class="broken-badge">${LINE_ICONS.broken}</span>` : ''}
    </div>`;
  }

  function renderFlyouts(animate = true) {
    const layer = $('#flyout-layer');
    const linksSvg = $('#flyout-links');
    closeContextMenu(false);
    reconcileChain();
    const prevKeys = renderedCardKeys;
    const prevPending = prepEnterIndices || [];
    const token = ++enterPrepToken;
    prepEnterIndices = null;
    pendingDeferBackdropIndices = [];
    if (!chain.length || drawerOpen) {
      layer.innerHTML = '';
      if (linksSvg && lastLinkSvgHtml !== '') {
        linksSvg.innerHTML = '';
        lastLinkSvgHtml = '';
      }
      renderedCardKeys = [];
      connectorRects = [];
      lastCardMetrics = [];
      renderL1Selected();
      syncWindowWithFlyouts();
      return;
    }

    let html = '';
    for (let i = 0; i < chain.length && i < 4; i++) {
      const node = folderMap.get(chain[i]);
      if (!node) break;
      const color = DEPTH_COLORS[(node.depth - 1) % DEPTH_COLORS.length];
      const subFolders = node.depth < 4 ? (node.folders || []) : [];
      const files = node.files || [];
      let body = '';
      if (subFolders.length) {
        body += `<div class="flyout-sec-label">子目录</div><div class="flyout-rows" data-list-parent="${esc(node.key)}" data-list-kind="folder">` +
          subFolders.map(f => folderRowHtmlInCard(f, i, color, chain[i + 1] === f.key, node.key)).join('') + `</div>`;
      }
      if (files.length) {
        if (subFolders.length) body += `<div class="flyout-sep"></div>`;
        body += `<div class="flyout-sec-label">${node.depth >= 4 ? '文件（4 级封顶）' : '文件'}</div>`;
        body += `<div class="flyout-rows" data-list-parent="${esc(node.key)}" data-list-kind="file">` +
          files.map(f => fileRowHtml(f, i, color, node.key)).join('') + `</div>`;
      }
      if (!subFolders.length && !files.length) {
        body = `<div class="flyout-empty">${i === 3 ? '该 4 级文件夹内暂无文件（第 5 级目录不显示）' : '该文件夹内暂无子目录或文件'}</div>`;
      }
      html += `<div class="flyout" data-card-idx="${i}" data-node-key="${esc(node.key)}" style="--dc:${color};left:${status.panelWidth + GAP + i * (CARD_W + GAP)}px;top:0px;">
        <div class="flyout-topbar"></div>
        <div class="flyout-head">
          <div class="flyout-head-left">${STRATA_GLYPH(color)}<span class="flyout-title" title="${esc(node.name)}">${esc(node.name)}</span></div>
          <div class="flyout-head-right">
            <span class="flyout-count">${node.itemCount}</span>
            <button class="flyout-close" data-close-card="${i}" title="关闭此层及右侧浮层">${LINE_ICONS.close}</button>
          </div>
        </div>
        <div class="ruler-div"></div>
        <div class="flyout-body">${body}</div>
      </div>`;
    }
    layer.innerHTML = html;
    renderedCardKeys = cardsRenderedKeys();
    const acOn = status ? status.acrylicEnabled !== false : true;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const cardEls = $$('#flyout-layer .flyout');
    const enterIndices = [];
    cardEls.forEach((el, i) => {
      if (prevKeys[i] !== el.dataset.nodeKey || prevPending.includes(i)) enterIndices.push(i);
    });
    // Hide entering DOM + its native glass until WebView2 has painted a warm frame, then reveal both on one tick.
    const deferPrep = animate && acOn && !reduce && enterIndices.length > 0;
    if (deferPrep) {
      prepEnterIndices = enterIndices.slice();
      pendingDeferBackdropIndices = enterIndices.slice();
      enterIndices.forEach(i => { cardEls[i].style.visibility = 'hidden'; });
    }
    positionFlyouts();
    if (deferPrep) {
      enterIndices.forEach(i => {
        const g = $(`#flyout-links g[data-link-idx="${i}"]`);
        if (g) g.style.visibility = 'hidden';
      });
    }
    renderL1Selected();
    if (deferPrep) {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (token !== enterPrepToken) return;
        prepEnterIndices = null;
        const els = $$('#flyout-layer .flyout');
        enterIndices.forEach(i => {
          if (els[i]) els[i].style.visibility = '';
          const g = $(`#flyout-links g[data-link-idx="${i}"]`);
          if (g) g.style.visibility = '';
        });
        animateNewFlyouts(prevKeys, enterIndices, false);
        // Let the visible card DOM commit & present one frame before showing native glass HWNDs, so glass never leads content.
        void layer.offsetHeight;
        requestAnimationFrame(() => {
          if (token !== enterPrepToken) return;
          pendingDeferBackdropIndices = [];
          trackBackdropMotion();
        });
      }));
    } else if (animate) {
      animateNewFlyouts(prevKeys, null, true);
    }
  }

  function cardsRenderedKeys() {
    return $$('#flyout-layer .flyout').map(el => el.dataset.nodeKey);
  }

  function animateNewFlyouts(prevKeys, onlyIndices = null, trackBackdrops = true) {
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const easeOut = getComputedStyle(document.documentElement).getPropertyValue('--ease-flyout').trim();
    const cards = $$('#flyout-layer .flyout');
    let seq = 0;
    cards.forEach((card, i) => {
      if (onlyIndices && !onlyIndices.includes(i)) return;
      if (!onlyIndices && prevKeys[i] === card.dataset.nodeKey) return;
      const m = lastCardMetrics[i];
      if (!m) return;
      const stagger = seq++ * 30;
      card.style.transformOrigin = `0px ${m.titleOffsetY}px`;
      const timing = { duration: reduce ? 300 : 500, delay: stagger, easing: easeOut, fill: 'backwards' };
      // Native glass backdrop stays fully opaque so its blur is real; move glass and content together via transform only.
      if (!reduce) {
        card.animate(
          [{ transform: `translateX(-${FLYOUT_SLIDE_PX}px) scale(0.96)` }, { transform: 'translateX(0px) scale(1)' }],
          timing
        );
      }

      const linkGroup = $(`#flyout-links g[data-link-idx="${i}"]`);
      if (linkGroup) {
        linkGroup.animate([{ opacity: 0 }, { opacity: 1 }], timing);
        if (!reduce) {
          const line = linkGroup.querySelector('line');
          const dot = linkGroup.querySelector('circle');
          const len = m.x2 - m.x1;
          if (line && len >= 4) {
            const s0 = Math.max(0.2, (len - FLYOUT_SLIDE_PX) / len);
            line.style.transformBox = 'view-box';
            line.style.transformOrigin = `${m.x1}px ${m.srcCenter}px`;
            line.animate([{ transform: `scaleX(${s0})` }, { transform: 'scaleX(1)' }], timing);
          }
          if (dot) dot.animate([{ transform: `translateX(-${FLYOUT_SLIDE_PX}px)` }, { transform: 'translateX(0px)' }], timing);
        }
      }
    });
    if (trackBackdrops) trackBackdropMotion();
  }

  // Keep card glass backdrop HWNDs on the card's live animated rect (translate + scale) during entrance.
  function trackBackdropMotion() {
    if (!(status ? status.acrylicEnabled !== false : true)) return;
    cancelAnimationFrame(backdropTrackRaf);
    let settleFrames = 0;
    const step = () => {
      const els = $$('#flyout-layer .flyout');
      if (!els.length) {
        backdropTrackRaf = 0;
        return;
      }
      let anyRunning = false;
      const frames = els.map((el, idx) => {
        if (pendingDeferBackdropIndices.includes(idx)) return [];
        const r = el.getBoundingClientRect();
        if (el.getAnimations().some(a => a.playState === 'running')) anyRunning = true;
        return [r.left, r.top, r.width, r.height];
      });
      if (!backdropFrameInFlight) {
        backdropFrameInFlight = true;
        invoke('sync_backdrop_frames', { frames }).finally(() => { backdropFrameInFlight = false; });
      }
      if (anyRunning || settleFrames < 3 || backdropFrameInFlight) {
        settleFrames = anyRunning ? 0 : settleFrames + 1;
        backdropTrackRaf = requestAnimationFrame(step);
      } else {
        backdropTrackRaf = 0;
      }
    };
    step();
  }

  function folderRowHtmlInCard(f, cardIdx, color, selected, parentKey) {
    return `<div class="row row-folder ${selected ? 'is-selected' : ''}" style="--dc:${color}" data-card="${cardIdx}" data-folder-key="${esc(f.key)}" data-drag-key="${esc(f.key)}" data-parent-key="${esc(parentKey)}" data-kind="folder" title="${esc(f.relPath)}">
      <span class="row-ic">${folderIconHtml()}</span>
      <span class="row-label">${esc(f.name)}</span>
      <span class="row-count">${f.itemCount}</span>
      <span class="row-chev">${LINE_ICONS.chevron}</span>
    </div>`;
  }

  function positionFlyouts() {
    const cards = $$('#flyout-layer .flyout');
    const linksSvg = $('#flyout-links');
    connectorRects = [];
    lastCardMetrics = [];
    if (!cards.length) {
      if (linksSvg && lastLinkSvgHtml !== '') {
        linksSvg.innerHTML = '';
        lastLinkSvgHtml = '';
      }
      return;
    }
    const maxCardH = Math.max(200, window.innerHeight - 16);
    cards.forEach(c => {
      c.style.maxHeight = maxCardH + 'px';
    });

    const rightLimit = rightLimitCss();
    const panelW = status.panelWidth;
    const placed = [];
    let svgHtml = '';

    cards.forEach((card, i) => {
      const ch = card.getBoundingClientRect().height;
      const cw = card.offsetWidth || CARD_W;
      const titleEl = $('.flyout-title', card);
      const tr = titleEl ? titleEl.getBoundingClientRect() : { top: 0, height: 20 };
      const cardRect = card.getBoundingClientRect();
      const titleOffset = (tr.top - cardRect.top) + tr.height / 2;

      let parentCenterY;
      let parentRight;
      if (i === 0) {
        const rootL1Key = chain[0].split('/')[0];
        const l1El = $$('#l1-folders .l1-row').find(el => el.dataset.l1Key === rootL1Key);
        parentCenterY = l1El ? l1El.getBoundingClientRect().top + l1El.getBoundingClientRect().height / 2 : (window.innerHeight * 0.3);
        const listEl = l1El ? l1El.closest('.dir-list') : null;
        if (listEl) {
          const lr = listEl.getBoundingClientRect();
          parentCenterY = Math.max(lr.top + 14, Math.min(parentCenterY, lr.bottom - 14));
        }
        parentRight = $('#panel-slot .panel') ? $('#panel-slot .panel').getBoundingClientRect().right : panelW;
      } else {
        const prevCard = cards[i - 1];
        const selRow = $$('.row-folder', prevCard).find(r => r.dataset.folderKey === chain[i]);
        const anchor = selRow || prevCard;
        const ar = anchor.getBoundingClientRect();
        parentCenterY = selRow ? ar.top + ar.height / 2 : (ar.top + 90);
        const prevBody = $('.flyout-body', prevCard);
        if (prevBody) {
          const br = prevBody.getBoundingClientRect();
          parentCenterY = Math.max(br.top + 12, Math.min(parentCenterY, br.bottom - 12));
        }
        parentRight = placed[i - 1].x + cw;
      }

      const naturalX = panelW + GAP + i * (CARD_W + GAP);
      const x = Math.round(Math.max(panelW + GAP, Math.min(naturalX, Math.max(panelW + GAP, rightLimit - CARD_W))));
      const y = Math.max(8, Math.min(parentCenterY - titleOffset, Math.max(8, window.innerHeight - ch - 8)));
      card.style.left = x + 'px';
      card.style.top = y + 'px';
      card.style.zIndex = String(20 + i);
      placed.push({ x, y, w: cw });

      const x1 = Math.round(parentRight);
      const x2 = x;
      const color = card.style.getPropertyValue('--dc').trim() || '#1D4E89';
      if (x2 - x1 >= 4) {
        svgHtml += `<g data-link-idx="${i}"><line x1="${x1}" y1="${parentCenterY}" x2="${x2}" y2="${parentCenterY}" stroke="${color}" stroke-width="2.2" opacity="0.95"/><circle cx="${x2}" cy="${parentCenterY}" r="2.8" fill="${color}"/></g>`;
        connectorRects.push([x1, parentCenterY - 5, x2 + 5, parentCenterY + 5]);
      }
      lastCardMetrics.push({ titleOffsetY: titleOffset, x1, x2, srcCenter: parentCenterY });
    });

    if (linksSvg && lastLinkSvgHtml !== svgHtml) {
      linksSvg.innerHTML = svgHtml;
      lastLinkSvgHtml = svgHtml;
    }
    syncWindowWithFlyouts();
  }

  function currentFlyoutCardRects() {
    return $$('#flyout-layer .flyout').map(el => {
      const x = parseFloat(el.style.left) || 0;
      const y = parseFloat(el.style.top) || 0;
      return [x, y, x + el.offsetWidth, y + el.offsetHeight];
    });
  }

  function syncWindowWithFlyouts(extraRects = []) {
    const flyoutActive = chain.length > 0;
    const acOn = status ? status.acrylicEnabled !== false : true;
    const dark = document.body.classList.contains('theme-dark');
    const flyoutPanelBg = acOn
      ? (dark ? 'rgba(19, 26, 36, 0.06)' : 'rgba(238, 241, 246, 0.06)')
      : (dark ? '#131A24' : '#EDF0F5');
    const flyoutCardBg = acOn
      ? (dark ? 'rgba(24, 33, 45, 0.22)' : 'rgba(250, 251, 253, 0.24)')
      : (dark ? '#1C2532' : '#FAFBFD');
    document.body.style.setProperty('--flyout-panel-bg', flyoutPanelBg);
    document.body.style.setProperty('--flyout-card-bg', flyoutCardBg);
    document.body.classList.toggle('has-flyouts', flyoutActive);
    document.body.classList.toggle('flyout-glass', flyoutActive && acOn);
    const cardEls = flyoutActive ? $$('#flyout-layer .flyout') : [];
    const cardRects = cardEls.map(el => {
      const x = parseFloat(el.style.left) || 0;
      const y = parseFloat(el.style.top) || 0;
      return [x, y, x + el.offsetWidth, y + el.offsetHeight];
    });
    const bridgeRects = flyoutActive ? [...connectorRects, ...extraRects] : [];
    const deferBackdrops = pendingDeferBackdropIndices;
    const key = JSON.stringify([cardRects, bridgeRects, deferBackdrops]);
    if (key === lastSyncCardsKey) return;
    lastSyncCardsKey = key;
    invoke('sync_flyout_window', { cards: cardRects, connectors: bridgeRects, deferBackdrops }).catch(() => {});
  }

  function toggleL1Folder(key, animate = true) {
    if (drawerOpen) closeDrawer();
    setSearchQuery('');
    if (chainBaseDepth === 1 && chain[0] === key) {
      chain = [];
      chainBaseDepth = 1;
    } else {
      chain = [key];
      chainBaseDepth = 1;
    }
    renderFlyouts(animate);
  }

  function toggleChildFolder(cardIdx, folderKey, animate = true) {
    if (drawerOpen) closeDrawer();
    const parentNode = folderMap.get(chain[cardIdx]);
    if (!parentNode || parentNode.depth >= 4) return;
    if (chain[cardIdx + 1] === folderKey) {
      chain = chain.slice(0, cardIdx + 1);
    } else {
      chain = [...chain.slice(0, cardIdx + 1), folderKey].slice(0, 4);
    }
    ensureChainFits();
    renderFlyouts(animate);
  }

  function closeAllFlyouts() {
    chain = [];
    chainBaseDepth = 1;
    renderFlyouts();
  }

  // ---------- Launch & actions ----------
  async function launchFile(item, runAsAdmin = false) {
    if (item.broken) {
      showToast(`快捷方式「${item.name}」的目标已不存在。可在右键菜单选择「打开文件所在位置」进行清理或修复。`, 'warn', 3800);
      return;
    }
    try {
      await invoke('launch_item', { path: item.absPath, runAsAdmin: !!runAsAdmin });
    } catch (e) {
      showToast(String(e), 'error', 4000);
    }
  }

  async function safeAction(fn, okMsg) {
    try {
      await fn();
      if (okMsg) showToast(okMsg, 'info', 2200);
    } catch (e) {
      showToast(String(e), 'error', 4000);
    }
  }

  // ---------- Context menu ----------
  let ctxOpen = false;

  function openContextMenu(clientX, clientY, target) {
    const menu = $('#ctx-menu');
    const items = [];
    if (target.kind === 'file') {
      const f = target.item;
      items.push({ label: '打开', run: () => launchFile(f, false) });
      if (f.isLnk || ['exe', 'bat', 'cmd'].includes(f.ext)) {
        items.push({ label: '以管理员身份运行', run: () => f.isLnk || f.ext === 'exe' || f.ext === 'bat' || f.ext === 'cmd' ? launchFile(f, true) : Promise.resolve() });
      }
      items.push({ sep: true });
      items.push({ label: '打开文件所在位置', run: () => safeAction(() => invoke('open_location', { path: f.absPath })) });
    } else if (target.kind === 'folder') {
      const folder = target.item;
      items.push({ label: '在资源管理器中打开', run: () => safeAction(() => invoke('open_folder', { path: folder.absPath })) });
      items.push({ label: '收起浮层', disabled: chain.length === 0, run: () => closeAllFlyouts() });
    }

    menu.innerHTML = items.map((it, idx) => it.sep
      ? '<div class="ctx-sep"></div>'
      : `<div class="ctx-item ${it.disabled ? 'is-disabled' : ''}" data-ctx-idx="${idx}"><span>${esc(it.label)}</span></div>`).join('');
    menu.style.display = 'block';
    ctxOpen = true;

    menu.onclick = (ev) => {
      const row = ev.target.closest('[data-ctx-idx]');
      if (!row || row.classList.contains('is-disabled')) return;
      const item = items[Number(row.dataset.ctxIdx)];
      closeContextMenu();
      if (item && item.run) item.run();
    };

    const mr = menu.getBoundingClientRect();
    const cardRects = $$('#flyout-layer .flyout').map(c => c.getBoundingClientRect());
    const maxRight = Math.max(status.panelWidth, ...cardRects.map(r => r.right));
    const x = Math.max(4, Math.min(clientX, Math.min(maxRight, window.innerWidth) - mr.width - 6));
    const y = Math.max(4, Math.min(clientY, window.innerHeight - mr.height - 6));
    menu.style.left = Math.round(x) + 'px';
    menu.style.top = Math.round(y) + 'px';
    syncWindowWithFlyouts([[x, y, x + mr.width, y + mr.height]]);
  }

  function closeContextMenu(sync = true) {
    if (!ctxOpen) return;
    ctxOpen = false;
    const menu = $('#ctx-menu');
    menu.style.display = 'none';
    if (sync) syncWindowWithFlyouts();
  }

  // ---------- Search ----------
  function chainForFolder(folderKey) {
    const chainKeys = [];
    let cur = folderMap.get(folderKey);
    while (cur && chainKeys.length < 4) {
      chainKeys.unshift(cur.key);
      const parentRel = cur.relPath.includes('/') ? cur.relPath.split('/').slice(0, -1).join('/') : null;
      cur = parentRel ? folderMap.get(parentRel) : null;
    }
    return chainKeys;
  }

  function runSearch(q) {
    const ql = q.toLowerCase();
    const common = [];
    const items = [];

    for (const s of SYSTEM_RAIL) {
      if (s.name.toLowerCase().includes(ql) || s.aliases.toLowerCase().includes(ql)) {
        common.push({ group: 'common', type: 'sys', name: s.name, sub: '系统入口（左侧图标轨）', iconHtml: s.icon, run: () => invoke('open_system_entry', { kind: s.sys }).catch(e => showToast(String(e), 'error')) });
      }
    }
    for (const f of lib.railFiles || []) {
      if (f.name.toLowerCase().includes(ql) || f.relPath.toLowerCase().includes(ql)) {
        common.push({ group: 'common', type: 'file', file: f, name: f.name, sub: `_常用 · ${f.relPath}`, iconHtml: iconImgHtml(f), broken: f.broken, run: () => launchFile(f, false) });
      }
    }

    for (const f of lib.looseFiles || []) {
      if (f.name.toLowerCase().includes(ql) || f.relPath.toLowerCase().includes(ql)) {
        items.push({ group: 'lib', type: 'file', file: f, name: f.name, sub: `根目录散放文件 · ${f.relPath}`, iconHtml: iconImgHtml(f), broken: f.broken, run: () => launchFile(f, false) });
      }
    }
    const walk = (node) => {
      if (node.name.toLowerCase().includes(ql) || node.relPath.toLowerCase().includes(ql)) {
        items.push({ group: 'lib', type: 'folder', folder: node, name: node.name, sub: `目录（${node.depth} 级）· ${node.relPath}`, iconHtml: folderIconHtml(), run: (animate = true) => openFolderFromSearch(node.key, animate) });
      }
      for (const f of node.files || []) {
        if (f.name.toLowerCase().includes(ql) || f.relPath.toLowerCase().includes(ql)) {
          items.push({ group: 'lib', type: 'file', file: f, name: f.name, sub: `位于 ${node.relPath}`, iconHtml: iconImgHtml(f), broken: f.broken, run: () => launchFile(f, false) });
        }
      }
      for (const sub of node.folders || []) walk(sub);
    };
    for (const n of lib.folders || []) walk(n);

    return [...common.slice(0, 50), ...items.slice(0, 200)];
  }

  function openFolderFromSearch(folderKey, animate = true) {
    const c = chainForFolder(folderKey);
    setSearchQuery('');
    chain = c;
    chainBaseDepth = 1;
    ensureChainFits();
    renderFlyouts(animate);
  }

  function renderSearch() {
    const input = $('#search-input');
    const q = input.value.trim();
    const sView = $('#search-view');
    const bView = $('#browse-view');
    if (!q) {
      searchItems = [];
      sView.style.display = 'none';
      bView.style.display = '';
      return;
    }
    bView.style.display = 'none';
    sView.style.display = '';
    searchItems = runSearch(q);
    if (searchSel >= searchItems.length) searchSel = Math.max(0, searchItems.length - 1);

    const common = searchItems.filter(i => i.group === 'common');
    const others = searchItems.filter(i => i.group === 'lib');
    const renderRows = (arr) => arr.map(it => {
      const gi = searchItems.indexOf(it);
      return `<div class="search-res-row ${gi === searchSel ? 'is-sel' : ''} ${it.broken ? 'is-broken' : ''}" data-search-idx="${gi}">
        <span class="sr-ic">${it.iconHtml}</span>
        <div class="sr-text"><div class="sr-name">${esc(it.name)}</div><div class="sr-sub" title="${esc(it.sub)}">${esc(it.sub)}</div></div>
      </div>`;
    }).join('');

    sView.innerHTML = (searchItems.length === 0
      ? `<div class="empty-hint">未找到与「${esc(q)}」匹配的名称或路径（搜索范围：常用项与 1–4 级目录/文件）</div>`
      : (common.length ? `<div class="search-res-group"><div class="search-res-head"><span>常用项</span><span class="search-res-count">${common.length}</span></div>${renderRows(common)}</div>` : '') +
        (others.length ? `<div class="search-res-group"><div class="search-res-head"><span>目录与文件</span><span class="search-res-count">${others.length}</span></div>${renderRows(others)}</div>` : ''));
  }

  function updateSearchSelDom() {
    $$('#search-view .search-res-row').forEach(el => {
      const on = Number(el.dataset.searchIdx) === searchSel;
      el.classList.toggle('is-sel', on);
      if (on) el.scrollIntoView({ block: 'nearest' });
    });
  }

  function setSearchQuery(q) {
    if (ctxOpen) closeContextMenu();
    const input = $('#search-input');
    if (input.value !== q) input.value = q;
    searchSel = 0;
    renderSearch();
  }

  async function activateSearchItem(it, animate = true) {
    if (!it) return;
    try { await it.run(animate); } catch (e) { showToast(String(e), 'error'); }
  }

  // ---------- Sorting & drag & drop ----------
  async function setSortMode(mode) {
    if (mode !== 'custom' && mode !== 'name') return;
    try {
      lib = await invoke('set_sort_mode', { mode });
      if (status) status.sortMode = mode;
      rebuildFolderMap();
      renderL1();
      renderFoot();
      renderFlyouts();
      if (searchInputHasText()) renderSearch();
      syncDrawerSortOnly();
    } catch (e) {
      showToast(String(e), 'error');
    }
  }

  function searchInputHasText() { return !!$('#search-input').value.trim(); }

  let dragState = null;

  function clearDragClasses() {
    $$('[data-drag-key].is-dragging, [data-drag-key].drop-before, [data-drag-key].drop-after').forEach(el => {
      el.classList.remove('is-dragging', 'drop-before', 'drop-after');
    });
  }

  async function persistReorderedList(parentKey, kind, newKeys) {
    let keysToSave;
    if (parentKey === RAIL_ORDER_KEY) {
      keysToSave = newKeys;
    } else {
      const containers = $$(`[data-list-parent]`).filter(c => c.dataset.listParent === parentKey);
      let fKeys, fileKeys;
      if (parentKey === ROOT_ORDER_KEY) {
        fKeys = $$('#l1-folders > [data-drag-key]').map(e => e.dataset.dragKey);
        fileKeys = $$('#loose-files > [data-drag-key]').map(e => e.dataset.dragKey);
      } else {
        const fc = containers.find(c => c.dataset.listKind === 'folder');
        const fic = containers.find(c => c.dataset.listKind === 'file');
        fKeys = fc ? $$(':scope > [data-drag-key]', fc).map(e => e.dataset.dragKey) : [];
        fileKeys = fic ? $$(':scope > [data-drag-key]', fic).map(e => e.dataset.dragKey) : [];
      }
      if (kind === 'folder') fKeys = newKeys; else fileKeys = newKeys;
      keysToSave = [...fKeys, ...fileKeys];
    }
    try {
      const updated = await invoke('save_custom_order', { parentKey, keys: keysToSave });
      lib = updated;
      rebuildFolderMap();
      renderRail();
      renderL1();
      renderFlyouts();
      renderFoot();
    } catch (e) {
      showToast('保存手动顺序失败：' + String(e), 'error');
    }
  }

  // ---------- Settings drawer ----------
  async function openDrawer() {
    closeContextMenu();
    if (chain.length) closeAllFlyouts();
    drawerOpen = true;
    document.body.classList.add('drawer-open');
    await syncSettingsDrawer();
  }

  function closeDrawer() {
    drawerOpen = false;
    document.body.classList.remove('drawer-open');
    resetClearOrderConfirm();
  }

  function resetClearOrderConfirm() {
    const btn = $('#btn-st-clear-order');
    if (clearOrderTimer) { clearTimeout(clearOrderTimer); clearOrderTimer = null; }
    btn.classList.remove('is-danger');
    btn.textContent = '清空手动排序记录（恢复自然排序）';
  }

  async function ensureMonitors() {
    try { monitors = await invoke('list_monitors'); } catch { monitors = []; }
  }

  function syncDrawerSortOnly() {
    const mode = status?.sortMode || 'custom';
    $$('.st-sort-item').forEach(el => el.classList.toggle('is-active', el.dataset.sort === mode));
    $$('#sort-seg .seg-item').forEach(el => el.classList.toggle('is-active', el.dataset.sort === mode));
  }

  async function syncSettingsDrawer() {
    if (!status || settingsSyncBusy) return;
    settingsSyncBusy = true;
    try {
      if (!monitors.length) await ensureMonitors();
      $('#st-root-path').textContent = status.rootDir || '尚未设置根目录';
      $('#st-root-path').title = status.rootDir || '';
      $$('.brand-seg-item').forEach(el => el.classList.toggle('is-active', el.dataset.brand === status.brandMode));
      $('#st-banner-row').style.display = status.brandMode === 'banner' ? '' : 'none';
      $('#st-banner-path').textContent = status.bannerPath || '未选择图片';
      $('#st-banner-path').title = status.bannerPath || '';

      $('#st-acrylic-toggle').checked = !!status.acrylicEnabled;
      $('#st-alpha').value = status.acrylicAlpha;
      $('#st-alpha-val').textContent = status.acrylicAlpha;
      $('#st-dark-toggle').checked = !!status.darkTheme;

      $('#st-width').value = status.panelWidth;
      $('#st-width-val').textContent = status.panelWidth;
      $('#st-offset').value = status.leftOffset;
      $('#st-offset-val').textContent = status.leftOffset;

      const sel = $('#st-monitor');
      const opts = monitors.length ? monitors : [{ index: 0, label: '主显示器', workArea: status.workArea }];
      sel.innerHTML = opts.map(m => `<option value="${m.index}">${esc(m.label)}${m.primary ? '（主显示器）' : ''}</option>`).join('');
      const curTm = status.targetMonitor >= 0 ? status.targetMonitor : 0;
      sel.value = String(curTm);

      syncDrawerSortOnly();
      $('#st-autostart').checked = !!status.autostart;
      $$('.mode-btn[data-mode]').forEach(b => b.classList.toggle('is-active', Number(b.dataset.mode) === status.mode));

      $('#status-box').textContent = `显示模式：${status.mode}　窗口可见：${status.winVisible ? '是' : '否'}\n窗口矩形：${status.winRect.join(', ')}\nZ序桌面带上方：${status.desktopBandZ}　置顶：${status.isTopmostStyle}\n根目录状态：${lib.rootExists ? '正常' : '未设置或不存在'}　扫描状态：${scanning ? '扫描中' : '空闲'}\n最近扫描：${fmtTime(lib.scannedAtMs)}`;
    } finally {
      settingsSyncBusy = false;
    }
  }

  function applyMetricsFromDrawer() {
    const width = Number($('#st-width').value);
    const offset = Number($('#st-offset').value);
    const tm = Number($('#st-monitor').value || 0);
    status.panelWidth = width;
    status.leftOffset = offset;
    status.targetMonitor = tm;
    $('#panel-slot').style.width = width + 'px';
    $('#st-width-val').textContent = width;
    $('#st-offset-val').textContent = offset;
    invoke('set_metrics', { width, leftOffset: offset, targetMonitor: tm }).catch(e => showToast(String(e), 'error'));
  }

  function applyAcrylicFromDrawer() {
    const enabled = $('#st-acrylic-toggle').checked;
    const alpha = Number($('#st-alpha').value);
    const dark = $('#st-dark-toggle').checked;
    status.acrylicEnabled = enabled;
    status.acrylicAlpha = alpha;
    status.darkTheme = dark;
    document.body.classList.toggle('theme-dark', dark);
    $('#main-panel').classList.toggle('theme-dark', dark);
    $('#st-alpha-val').textContent = alpha;
    invoke('set_acrylic', { enabled, alpha, dark }).catch(e => showToast(String(e), 'error'));
    syncWindowWithFlyouts();
  }

  async function chooseRootFolder() {
    try {
      const picked = await invoke('pick_root_folder');
      if (picked) {
        status.rootDir = picked;
        closeWelcome();
        closeDrawer();
        showToast('根目录已更换，正在后台扫描新目录…', 'info', 2600);
      }
    } catch (e) {
      showToast('选择目录失败：' + String(e), 'error');
    }
  }

  async function useDefaultLibrary() {
    try {
      const p = await invoke('create_default_library');
      status.rootDir = p;
      closeWelcome();
      closeDrawer();
      showToast(`已创建并切换到默认库：${p}`, 'info', 3200);
    } catch (e) {
      showToast(String(e), 'error');
    }
  }

  function closeWelcome() {
    $('#welcome-overlay').style.display = 'none';
  }

  function bindEvents() {
    $('#search-ic').innerHTML = LINE_ICONS.search;
    $('#btn-rail-add').addEventListener('click', () => {
      safeAction(() => invoke('open_common_folder'));
    });
    $$('.rail-sys-btn').forEach(b => {
      b.addEventListener('click', () => {
        safeAction(() => invoke('open_system_entry', { kind: b.dataset.sys }));
      });
    });

    $('#rail-custom').addEventListener('click', e => {
      const btn = e.target.closest('[data-rail-key]');
      if (!btn || dragState) return;
      const item = (lib.railFiles || []).find(f => f.key === btn.dataset.railKey);
      if (item) launchFile(item, false);
    });

    $('#l1-folders').addEventListener('click', e => {
      const row = e.target.closest('[data-l1-key]');
      if (!row || dragState) return;
      toggleL1Folder(row.dataset.l1Key);
    });

    $('#l1-folders').addEventListener('contextmenu', e => {
      const row = e.target.closest('[data-l1-key]');
      if (!row) return;
      e.preventDefault();
      const f = folderMap.get(row.dataset.l1Key);
      if (f) openContextMenu(e.clientX, e.clientY, { kind: 'folder', item: f });
    });

    $('#loose-files').addEventListener('click', e => {
      const row = e.target.closest('[data-file-key]');
      if (!row || dragState) return;
      const item = findFileByKey(row.dataset.fileKey);
      if (item) launchFile(item, false);
    });
    $('#loose-files').addEventListener('contextmenu', e => {
      const row = e.target.closest('[data-file-key]');
      if (!row) return;
      e.preventDefault();
      const item = findFileByKey(row.dataset.fileKey);
      if (item) openContextMenu(e.clientX, e.clientY, { kind: 'file', item });
    });

    $('#flyout-layer').addEventListener('click', e => {
      if (dragState) return;
      const closeBtn = e.target.closest('[data-close-card]');
      if (closeBtn) {
        const idx = Number(closeBtn.dataset.closeCard);
        chain = chain.slice(0, idx);
        renderFlyouts();
        return;
      }
      const folderRow = e.target.closest('[data-folder-key]');
      if (folderRow) {
        toggleChildFolder(Number(folderRow.dataset.card), folderRow.dataset.folderKey);
        return;
      }
      const fileRow = e.target.closest('#flyout-layer [data-file-key]');
      if (fileRow) {
        const item = findFileByKey(fileRow.dataset.fileKey);
        if (item) launchFile(item, false);
      }
    });

    $('#flyout-layer').addEventListener('contextmenu', e => {
      const folderRow = e.target.closest('[data-folder-key]');
      if (folderRow) {
        e.preventDefault();
        const f = folderMap.get(folderRow.dataset.folderKey);
        if (f) openContextMenu(e.clientX, e.clientY, { kind: 'folder', item: f });
        return;
      }
      const fileRow = e.target.closest('#flyout-layer [data-file-key]');
      if (fileRow) {
        e.preventDefault();
        const item = findFileByKey(fileRow.dataset.fileKey);
        if (item) openContextMenu(e.clientX, e.clientY, { kind: 'file', item });
      }
    });

    $('#btn-refresh').addEventListener('click', () => safeAction(() => invoke('refresh_dir')));
    $('#btn-refresh-2').addEventListener('click', () => safeAction(() => invoke('refresh_dir')));
    $('#btn-settings').addEventListener('click', () => drawerOpen ? closeDrawer() : openDrawer());
    $('#btn-drawer-close').addEventListener('click', closeDrawer);
    $('#btn-toggle-vis').addEventListener('click', () => invoke('set_visibility', { visible: false }).catch(() => {}));

    $$('#sort-seg .seg-item').forEach(el => el.addEventListener('click', () => setSortMode(el.dataset.sort)));
    $$('.st-sort-item').forEach(el => el.addEventListener('click', () => setSortMode(el.dataset.sort)));

    $$('.mode-btn[data-mode]').forEach(b => b.addEventListener('click', () => {
      const m = Number(b.dataset.mode);
      invoke('set_mode', { mode: m }).then(() => {
        status.mode = m;
        if (m !== 2) showToast(`已切换到模式 ${m === 1 ? '① 桌面层' : '③ 自动隐藏'}`, 'info', 1800);
        syncSettingsDrawer();
      }).catch(e => showToast(String(e), 'error'));
    }));

    $('#btn-st-pick-root').addEventListener('click', chooseRootFolder);
    $('#btn-st-default-root').addEventListener('click', useDefaultLibrary);

    $$('.brand-seg-item').forEach(el => el.addEventListener('click', () => {
      const mode = el.dataset.brand;
      if (mode === 'banner' && !status.bannerPath) {
        safeAction(async () => {
          const p = await invoke('pick_banner_image');
          if (p) {
            await invoke('set_brand', { mode: 'banner', bannerPath: p });
            status.brandMode = 'banner';
            status.bannerPath = p;
            bannerCache.path = '';
            lastBannerWarnPath = '';
          }
        }).then(() => { renderBrand(); syncSettingsDrawer(); });
        return;
      }
      safeAction(() => invoke('set_brand', { mode, bannerPath: status.bannerPath || null })).then(() => {
        status.brandMode = mode;
        renderBrand();
        syncSettingsDrawer();
      });
    }));

    $('#btn-st-pick-banner').addEventListener('click', () => {
      safeAction(async () => {
        const p = await invoke('pick_banner_image');
        if (p) {
          await invoke('set_brand', { mode: 'banner', bannerPath: p });
          status.brandMode = 'banner';
          status.bannerPath = p;
          bannerCache.path = '';
          lastBannerWarnPath = '';
        }
      }).then(() => { renderBrand(); syncSettingsDrawer(); });
    });

    $('#st-acrylic-toggle').addEventListener('change', applyAcrylicFromDrawer);
    $('#st-alpha').addEventListener('input', applyAcrylicFromDrawer);
    $('#st-dark-toggle').addEventListener('change', applyAcrylicFromDrawer);

    $('#st-width').addEventListener('input', applyMetricsFromDrawer);
    $('#st-offset').addEventListener('input', applyMetricsFromDrawer);
    $('#st-monitor').addEventListener('change', applyMetricsFromDrawer);

    $('#st-autostart').addEventListener('change', () => {
      const enabled = $('#st-autostart').checked;
      invoke('set_autostart_cmd', { enabled }).then(() => {
        status.autostart = enabled;
        showToast(enabled ? '已开启开机自启动' : '已关闭开机自启动', 'info', 2000);
      }).catch(e => {
        $('#st-autostart').checked = !enabled;
        showToast(String(e), 'error');
      });
    });

    $('#btn-st-close-all-flyouts').addEventListener('click', () => {
      closeAllFlyouts();
      showToast('已关闭全部浮层', 'info', 1600);
    });

    $('#btn-st-clear-order').addEventListener('click', async () => {
      const now = Date.now();
      const btn = $('#btn-st-clear-order');
      const armedUntil = Number(btn.dataset.armedUntil || 0);
      if (now < armedUntil) {
        resetClearOrderConfirm();
        btn.dataset.armedUntil = '0';
        try {
          lib = await invoke('clear_manual_order');
          lib = await invoke('set_sort_mode', { mode: 'name' });
          status.sortMode = 'name';
          rebuildFolderMap();
          renderL1(); renderRail(); renderFlyouts(); renderFoot(); syncDrawerSortOnly();
          showToast('已清空全部手动排序记录，恢复名称自然排序', 'info', 2800);
        } catch (e) {
          showToast(String(e), 'error');
        }
      } else {
        btn.dataset.armedUntil = String(now + 5000);
        btn.classList.add('is-danger');
        btn.textContent = '请再次点击确认清空（5 秒内有效）';
        if (clearOrderTimer) clearTimeout(clearOrderTimer);
        clearOrderTimer = setTimeout(resetClearOrderConfirm, 5000);
      }
    });

    $('#btn-wl-default').addEventListener('click', useDefaultLibrary);
    $('#btn-wl-pick').addEventListener('click', chooseRootFolder);
    $('#wl-logo').innerHTML = LINE_ICONS.logo;

    const searchInput = $('#search-input');
    searchInput.addEventListener('input', () => { if (ctxOpen) closeContextMenu(); searchSel = 0; renderSearch(); });
    searchInput.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (searchItems.length) { searchSel = Math.min(searchSel + 1, searchItems.length - 1); updateSearchSelDom(); }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (searchItems.length) { searchSel = Math.max(searchSel - 1, 0); updateSearchSelDom(); }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (searchItems[searchSel]) activateSearchItem(searchItems[searchSel], false);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        if (searchInput.value !== '') {
          e.stopPropagation();
          setSearchQuery('');
        } else if (chain.length || ctxOpen || drawerOpen) {
          e.stopPropagation();
          if (ctxOpen) closeContextMenu();
          else if (chain.length) closeAllFlyouts();
          else closeDrawer();
        } else {
          searchInput.blur();
        }
      }
    });

    $('#search-view').addEventListener('click', e => {
      const row = e.target.closest('[data-search-idx]');
      if (!row) return;
      const it = searchItems[Number(row.dataset.searchIdx)];
      activateSearchItem(it);
    });
    $('#search-view').addEventListener('contextmenu', e => {
      const row = e.target.closest('[data-search-idx]');
      if (!row) return;
      e.preventDefault();
      const it = searchItems[Number(row.dataset.searchIdx)];
      if (!it) return;
      if (it.type === 'file' && it.file) openContextMenu(e.clientX, e.clientY, { kind: 'file', item: it.file });
      else if (it.type === 'folder' && it.folder) openContextMenu(e.clientX, e.clientY, { kind: 'folder', item: it.folder });
    });

    document.addEventListener('contextmenu', e => {
      if (!e.target.closest('[data-l1-key], [data-folder-key], [data-file-key]')) e.preventDefault();
    });

    document.addEventListener('pointerdown', e => {
      if (ctxOpen && !e.target.closest('#ctx-menu')) closeContextMenu();
    }, true);

    window.addEventListener('blur', () => {
      setTimeout(() => {
        if (!document.hasFocus()) {
          closeContextMenu();
          if (chain.length) closeAllFlyouts();
        }
      }, 120);
    });

    // Drag & drop reorder (same container + same item kind only)
    document.addEventListener('dragstart', e => {
      const el = e.target.closest('[data-drag-key]');
      if (!el || drawerOpen) { e.preventDefault(); return; }
      dragState = {
        el,
        key: el.dataset.dragKey,
        parentKey: el.dataset.parentKey,
        kind: el.dataset.kind,
        container: el.parentElement,
      };
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', el.dataset.dragKey);
      setTimeout(() => { if (dragState && dragState.el) dragState.el.classList.add('is-dragging'); }, 0);
    });

    document.addEventListener('dragover', e => {
      if (!dragState) return;
      const el = e.target.closest('[data-drag-key]');
      if (!el || el === dragState.el || el.dataset.parentKey !== dragState.parentKey || el.dataset.kind !== dragState.kind || el.parentElement !== dragState.container) {
        return;
      }
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      $$('[data-drag-key].drop-before, [data-drag-key].drop-after').forEach(n => n.classList.remove('drop-before', 'drop-after'));
      const r = el.getBoundingClientRect();
      const before = e.clientY < r.top + r.height / 2;
      el.classList.add(before ? 'drop-before' : 'drop-after');
      dragState.target = el;
      dragState.before = before;
    });

    document.addEventListener('drop', e => {
      if (!dragState || !dragState.target) return;
      e.preventDefault();
      const { container, key, parentKey, kind, target, before } = dragState;
      const keys = $$(':scope > [data-drag-key]', container).map(x => x.dataset.dragKey).filter(k => k !== key);
      let idx = keys.indexOf(target.dataset.dragKey);
      if (idx < 0) idx = keys.length;
      if (!before) idx += 1;
      keys.splice(idx, 0, key);
      clearDragClasses();
      const ds = dragState;
      dragState = null;
      const containerChildren = $$(':scope > [data-drag-key]', container).map(x => x.dataset.dragKey).join('|');
      if (keys.join('|') === containerChildren) return;
      persistReorderedList(parentKey, kind, keys);
    });

    document.addEventListener('dragend', () => {
      clearDragClasses();
      dragState = null;
    });

    document.addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        if (ctxOpen) closeContextMenu();
        if (drawerOpen) closeDrawer();
        searchInput.focus();
        searchInput.select();
        return;
      }
      const active = document.activeElement;
      const inForm = active && (active.tagName === 'INPUT' || active.tagName === 'SELECT') && active.id !== 'search-input';
      if (inForm && e.key !== 'Escape') return;

      if (e.key === 'Escape') {
        if (drawerOpen) { closeDrawer(); return; }
        if (ctxOpen) { closeContextMenu(); return; }
        if (active === searchInput && searchInput.value !== '') { setSearchQuery(''); return; }
        if (searchInput.value !== '') { setSearchQuery(''); return; }
        if (chain.length) { closeAllFlyouts(); return; }
        return;
      }
      if (active === searchInput || drawerOpen || ctxOpen) return;

      if (e.key === 'ArrowLeft' && chain.length) {
        e.preventDefault();
        chain = chain.slice(0, -1);
        renderFlyouts();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        if (!chain.length) {
          if (lib.folders && lib.folders.length) {
            chain = [lib.folders[0].key];
            renderFlyouts(false);
          }
          return;
        }
        const deepest = chain.length; // 1..4
        if (deepest >= 4) return;
        const curCard = $(`#flyout-layer .flyout[data-card-idx="${deepest - 1}"]`);
        if (!curCard) return;
        const selRow = $$('.row-folder', curCard).find(r => r.dataset.folderKey === chain[deepest]) || $('.row-folder', curCard);
        if (selRow) toggleChildFolder(deepest - 1, selRow.dataset.folderKey, false);
      }
    });

    window.addEventListener('resize', () => {
      if (chain.length) positionFlyouts();
    });
  }

  async function init() {
    status = await invoke('get_status');
    lib = await invoke('get_library');
    scanning = !!status.scanning;
    document.body.classList.toggle('theme-dark', !!status.darkTheme);
    $('#main-panel').classList.toggle('theme-dark', !!status.darkTheme);
    $('#panel-slot').style.width = (status.panelWidth || 300) + 'px';
    rebuildFolderMap();
    renderBrand();
    renderRail();
    renderL1();
    renderFoot();
    renderFlyouts();
    bindEvents();

    if (!status.rootDir) {
      $('#welcome-overlay').style.display = 'flex';
    }

    const applyLibrary = (payload) => {
      lib = payload;
      scanning = false;
      rebuildFolderMap();
      reconcileChain();
      renderBrand();
      renderRail();
      renderL1();
      renderFoot();
      renderFlyouts();
      if (searchInputHasText()) renderSearch();
      if (drawerOpen) syncSettingsDrawer();
    };
    await listen('library-updated', (ev) => applyLibrary(ev.payload));
    await listen('scan-started', () => {
      scanning = true;
      renderFoot();
    });
    await listen('close-flyouts', () => {
      chain = [];
      chainBaseDepth = 1;
      closeContextMenu(false);
      renderL1Selected();
      renderFlyouts();
    });

    applyLibrary(await invoke('get_library'));

    setInterval(async () => {
      try {
        const s = await invoke('get_status');
        if (!status) return;
        if (!s.scanning && s.scannedAtMs && s.scannedAtMs !== lib.scannedAtMs) {
          applyLibrary(await invoke('get_library'));
        }
        const collapsed = s.mode === 3 && (s.winRect[2] - s.winRect[0]) <= 12;
        document.body.classList.toggle('is-collapsed', collapsed);
        if (collapsed && chain.length) chain = [];

        if (s.mode !== status.mode) {
          status.mode = s.mode;
          if (drawerOpen) $$('.mode-btn[data-mode]').forEach(b => b.classList.toggle('is-active', Number(b.dataset.mode) === s.mode));
        }
        if (s.pendingSettings) openDrawer();
        if (s.scanning !== scanning) { scanning = s.scanning; renderFoot(); }
        if (s.sortMode !== status.sortMode) { status.sortMode = s.sortMode; renderFoot(); if (drawerOpen) syncDrawerSortOnly(); }
        if (s.acrylicEnabled !== status.acrylicEnabled) {
          status.acrylicEnabled = s.acrylicEnabled;
          if (drawerOpen) $('#st-acrylic-toggle').checked = s.acrylicEnabled;
          syncWindowWithFlyouts();
        }
        if (s.rootDir !== status.rootDir) { status.rootDir = s.rootDir; renderBrand(); if (!s.rootDir) $('#welcome-overlay').style.display = 'flex'; else closeWelcome(); }
        if (s.lastError && s.lastError !== lastErrorToast) { lastErrorToast = s.lastError; showToast(s.lastError, 'error'); }
      } catch {}
    }, 450);

    window.__strataApp = {
      invoke,
      getState: () => ({ status, lib, chain: [...chain], drawerOpen, scanning }),
      toggleL1Folder,
      toggleChildFolder,
      closeAllFlyouts,
      openDrawer,
      closeDrawer,
      setSearchQuery,
      setSortMode,
      setBrand: async (mode, bannerPath) => {
        await invoke('set_brand', { mode, bannerPath: bannerPath !== undefined ? bannerPath : (status.bannerPath || null) });
        status.brandMode = mode;
        if (bannerPath !== undefined) status.bannerPath = bannerPath || '';
        renderBrand();
      },
      showToast,
    };
    window.__strataReady = true;
  }

  init().catch(err => {
    console.error('Strata init failed:', err);
    window.__strataInitError = String(err && err.stack ? err.stack : err);
  });
})();
