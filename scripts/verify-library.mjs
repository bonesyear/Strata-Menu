import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

process.env.MSYS2_ARG_CONV_EXCL = '*';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const demoDir = path.join(root, 'demo-library');
const outDir = path.join(root, 'docs', 'verification-library');
fs.mkdirSync(outDir, { recursive: true });

const exePath = path.join(root, '.toolchains', 'target', 'debug', 'strata-menu.exe');
const configPath = path.join(process.env.APPDATA, 'Strata-Menu', 'config.json');

const ps = (action, extra = []) => execFileSync('powershell.exe', [
  '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'win32.ps1'),
  '-Action', action, ...extra.map(String)
], { encoding: 'utf8', timeout: 60000 }).trim();
const psRaw = (code) => {
  try {
    return execFileSync('powershell.exe', ['-NoProfile', '-Command', `$ErrorActionPreference='SilentlyContinue'; ${code}`], { encoding: 'utf8', timeout: 60000 }).trim();
  } catch (e) {
    return String(e.stdout || '').trim();
  }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

const results = {};
const record = (name, pass, details) => {
  results[name] = { pass: !!pass, ...details };
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}`);
};

function writeSeedConfig() {
  let cfg = {};
  if (fs.existsSync(configPath)) {
    try { cfg = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch {}
  }
  Object.assign(cfg, {
    root_dir: demoDir,
    sort_mode: 'custom',
    custom_order: {},
    brand_mode: 'logo',
    banner_path: '',
    autostart: false,
    panel_width: 300,
    left_offset: 0,
    target_monitor: -1,
    acrylic_enabled: true,
    acrylic_alpha: 170,
    dark_theme: false,
    mode: 1,
  });
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2));
}

let ws = null;
let seq = 0;
const pending = new Map();
const evalJs = async (expr) => {
  const r = await new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, (m) => {
      if (m.error) reject(new Error(JSON.stringify(m.error)));
      else resolve(m.result);
    });
    ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: expr, awaitPromise: true, returnByValue: true } }));
  });
  if (r?.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
  return r?.result?.value;
};
const invoke = (cmd, args = {}) => evalJs(`window.__TAURI__.core.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)})`);

async function connectCdp(timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const targets = await (await fetch('http://127.0.0.1:9333/json')).json();
      const page = targets.find(t => t.type === 'page' && t.url.includes('tauri.localhost'));
      if (page) {
        const sock = new WebSocket(page.webSocketDebuggerUrl);
        await new Promise((res, rej) => { sock.onopen = res; sock.onerror = rej; });
        ws = sock;
        seq = 0;
        ws.onmessage = ev => {
          const m = JSON.parse(ev.data);
          if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
        };
        await sendRaw('Runtime.enable');
        await sendRaw('Page.enable');
        return;
      }
    } catch {}
    await sleep(300);
  }
  throw new Error('CDP connect timeout');
}
function sendRaw(method, params = {}) {
  return new Promise((resolve) => {
    const id = ++seq;
    pending.set(id, (m) => resolve(m.result));
    ws.send(JSON.stringify({ id, method, params }));
  });
}

function launchApp() {
  const child = spawn(exePath, [], {
    detached: true,
    stdio: 'ignore',
    env: { ...process.env, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=9333' },
  });
  child.unref();
  return child;
}
function killApp() {
  try { execFileSync('taskkill', ['/IM', 'strata-menu.exe', '/F'], { stdio: 'ignore' }); } catch {}
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='msedgewebview2.exe'\" | Where-Object { $_.CommandLine -like '*--webview-exe-name=strata-menu.exe*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"
    ], { stdio: 'ignore', timeout: 15000 });
  } catch {}
}

async function waitDebugPortFree(timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      await fetch('http://127.0.0.1:9333/json', { signal: AbortSignal.timeout(800) });
      await sleep(200);
    } catch {
      return;
    }
  }
}

async function waitScanIdle(baselineMs, timeout = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const st = await invoke('get_status');
    const lib = await invoke('get_library');
    if (!st.scanning && lib.scannedAtMs > baselineMs) return lib;
    await sleep(150);
  }
  throw new Error('Scan idle timeout');
}

async function capture(name) {
  const r = await sendRaw('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  const out = path.join(outDir, name);
  fs.writeFileSync(out, Buffer.from(r.data, 'base64'));
  return out;
}

async function waitLibraryReady() {
  let failures = 0;
  for (let i = 0; i < 80; i++) {
    try {
      const l = await invoke('get_library');
      const st = await invoke('get_status');
      const front = await evalJs('window.__strataApp ? window.__strataApp.getState().lib.scannedAtMs : 0');
      if (l.scannedAtMs > 0 && l.totalItems > 0 && !st.scanning && front === l.scannedAtMs) {
        await sleep(350);
        return l;
      }
      failures = 0;
      if (i % 10 === 0) console.log(`  [waitLibraryReady #${i}]`, JSON.stringify({ ms: l.scannedAtMs, total: l.totalItems, scanning: st.scanning, front }));
    } catch (err) {
      failures++;
      if (failures <= 2 || failures === 8) console.log(`  [waitLibraryReady err #${i}]`, String(err).slice(0, 300));
      if (failures >= 8) {
        failures = 0;
        try { if (ws) ws.close(); } catch {}
        ws = null;
        try { await connectCdp(3000); } catch {}
      }
    }
    await sleep(150);
  }
  throw new Error('Library initial scan did not complete');
}

async function main() {
  killApp();
  await waitDebugPortFree();
  await sleep(400);
  const tmpNewPath = path.join(demoDir, '未刷新的新文件.txt');
  if (fs.existsSync(tmpNewPath)) fs.unlinkSync(tmpNewPath);
  writeSeedConfig();
  launchApp();
  await connectCdp();

  for (let i = 0; i < 60; i++) {
    try { if (await evalJs('window.__strataReady === true')) break; } catch {}
    await sleep(200);
  }
  const initErr = await evalJs('window.__strataInitError || null');
  if (initErr) throw new Error('Frontend init failed: ' + initErr);
  await waitLibraryReady();

  await invoke('set_mode', { mode: 2 });
  await sleep(700);
  {
    const st = await invoke('get_status');
    const out = path.join(outDir, '00-mode2-desktop-overview.png');
    ps('capture', ['-X', 0, '-Y', 0, '-W', 1280, '-H', 900, '-Path', out]);
    void st;
  }
  await invoke('set_mode', { mode: 1 });
  await sleep(600);

  // 1. Startup library + icons + rail + depth boundaries
  try {
    const lib = await invoke('get_library');
    const l1Names = lib.folders.map(f => f.name);
    const railNames = lib.railFiles.map(f => f.name);
    const raw = JSON.stringify(lib);
    const brokenLoose = lib.looseFiles.find(f => f.name === '根目录失效链接');
    const dom = await evalJs(`({
      welcome: getComputedStyle(document.getElementById('welcome-overlay')).display,
      railCount: document.querySelectorAll('#rail-custom .rail-custom-item').length,
      railTitles: [...document.querySelectorAll('#rail-custom .rail-custom-item')].map(e => e.title),
      l1Count: document.querySelectorAll('#l1-folders .l1-row').length,
      sysIcons: [...document.querySelectorAll('.rail-sys-btn')].every(b => b.querySelector('svg')),
      imgsLoaded: [...document.querySelectorAll('#l1-folders img, #rail-custom img')].filter(i => i.complete && i.naturalWidth > 0).length,
      imgTotal: document.querySelectorAll('#l1-folders img, #rail-custom img').length,
    })`);
    record('library_depth_and_icons', (
      l1Names.length === 4 &&
      l1Names.every(n => !n.startsWith('_') && !n.includes('隐藏')) &&
      railNames.includes('常用说明.txt') &&
      !railNames.some(n => n.includes('不应出现')) &&
      !raw.includes('第五层隐藏分支') && !raw.includes('第五层绝密工具名') && !raw.includes('level5_secret') && !raw.includes('level6_secret') &&
      !raw.includes('desktop.ini') && !raw.includes('Thumbs.db') && !raw.includes('隐藏不应显示') &&
      brokenLoose && brokenLoose.broken === true && brokenLoose.isLnk === true &&
      lib.looseFiles.some(f => f.name === 'README-使用说明.txt' && !f.isLnk) &&
      dom.welcome === 'none' && dom.railCount === railNames.length && dom.railCount === 5 &&
      dom.l1Count === 4 && dom.sysIcons && dom.imgsLoaded === dom.imgTotal
    ), { l1Names, railNames, totalItems: lib.totalItems, nonLnkCount: lib.nonLnkCount, lnkCount: lib.lnkCount, folderIconIsPng: lib.folderIcon.startsWith('data:image/png'), dom });
  } catch (e) { record('library_depth_and_icons', false, { error: String(e) }); }

  // 2. 4-level cascade flyouts, title alignment, right protection, window widen/restore
  try {
    await evalJs(`document.querySelector('[data-l1-key="01-设计资源"]').click()`);
    await sleep(300);
    const card0Count = await evalJs(`document.querySelectorAll('#flyout-layer .flyout').length`);
    await evalJs(`document.querySelector('#flyout-layer .flyout[data-card-idx="0"] [data-folder-key$="矢量绘图"]').click()`);
    await sleep(250);
    await evalJs(`document.querySelector('#flyout-layer .flyout[data-card-idx="1"] [data-folder-key$="组件规范"]').click()`);
    await sleep(250);
    await evalJs(`document.querySelector('#flyout-layer .flyout[data-card-idx="2"] [data-folder-key$="图标网格"]').click()`);
    await sleep(400);

    const stOpen = await invoke('get_status');
    const metrics = await evalJs(`(() => {
      const cards = [...document.querySelectorAll('#flyout-layer .flyout')];
      const cr = cards.map(c => { const r = c.getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: r.width }; });
      const titleCenter = (el) => { const t = el.querySelector('.flyout-title').getBoundingClientRect(); return t.top + t.height / 2; };
      const selRowInPrev = (i) => {
        const prev = cards[i - 1];
        const rows = [...prev.querySelectorAll('.row-folder')];
        const sel = rows.find(r => r.classList.contains('is-selected')) || rows[0];
        const r = sel.getBoundingClientRect();
        return r.top + r.height / 2;
      };
      const level4Card = document.querySelector('#flyout-layer .flyout[data-node-key$="图标网格"]');
      let noOverlap = true;
      for (let a = 0; a < cr.length; a++) for (let b = a + 1; b < cr.length; b++) {
        const overlapX = Math.min(cr[a].right, cr[b].right) - Math.max(cr[a].left, cr[b].left);
        const overlapY = Math.min(cr[a].bottom, cr[b].bottom) - Math.max(cr[a].top, cr[b].top);
        if (overlapX > 1 && overlapY > 1) noOverlap = false;
      }
      return {
        cardCount: cards.length, rects: cr, noOverlap,
        nodeKeys: cards.map(c => c.dataset.nodeKey),
        innerAlignDeltas: cards.slice(1).map((c, idx) => Math.abs(titleCenter(c) - selRowInPrev(idx + 1))),
        level4FolderBtns: level4Card ? level4Card.querySelectorAll('.row-folder').length : -1,
        level4Text: level4Card ? level4Card.innerText : '',
        l1RootHighlighted: document.querySelector('#l1-folders .l1-row.is-selected')?.dataset.l1Key || null,
        allWithinRight: cr.every(r => r.right <= window.screen.availWidth + 2 && r.right > 0),
        innerHeight: window.innerHeight,
      };
    })()`);
    await capture('01-cascade-levels.png');

    // toggle off inner: click selected folder row in card 0 -> collapses deeper cards
    await evalJs(`document.querySelector('#flyout-layer .flyout[data-card-idx="0"] .row-folder.is-selected').click()`);
    await sleep(250);
    const afterToggleChain = (await evalJs('window.__strataApp.getState()')).chain.length;

    // Esc closes remaining flyouts & restores window width
    await sendRaw('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sendRaw('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(350);
    const stClosed = await invoke('get_status');
    const closedCards = await evalJs(`document.querySelectorAll('#flyout-layer .flyout').length`);
    const dpr = await evalJs('window.devicePixelRatio || 1');

    record('cascade_4_levels_and_align', (
      card0Count === 1 && metrics.cardCount >= 3 && metrics.cardCount <= 4 &&
      metrics.level4FolderBtns === 0 && metrics.level4Text.includes('4级说明文件.txt') &&
      metrics.innerAlignDeltas.every(d => d < 2) &&
      metrics.noOverlap && metrics.l1RootHighlighted === '01-设计资源' &&
      metrics.allWithinRight &&
      afterToggleChain === 1 && closedCards === 0 &&
      (stOpen.winRect[2] - stOpen.winRect[0]) > (stClosed.winRect[2] - stClosed.winRect[0]) &&
      Math.abs((stClosed.winRect[2] - stClosed.winRect[0]) - stClosed.panelWidth * dpr) <= 2
    ), { metrics, afterToggleChain, closedCards, openWinW: stOpen.winRect[2] - stOpen.winRect[0], closedWinW: stClosed.winRect[2] - stClosed.winRect[0], dpr });
  } catch (e) { record('cascade_4_levels_and_align', false, { error: String(e) }); }

  // 3. Broken lnk dim + gentle toast + context menus per type
  try {
    await evalJs(`document.querySelector('[data-l1-key="03-维护工具"]').click()`);
    await sleep(350);
    const brokenInfo = await evalJs(`(() => {
      const row = document.querySelector('#flyout-layer .flyout [data-file-key*="失效的旧版工具"]');
      row.click();
      const cs = getComputedStyle(row);
      return { isBrokenClass: row.classList.contains('is-broken'), opacity: Number(cs.opacity), title: row.title };
    })()`);
    await sleep(200);
    const toastAfterClick = await evalJs(`[...document.querySelectorAll('#toast-layer .toast-item')].map(t => t.innerText)`);
    await capture('02-broken-toast.png');

    const ctxResults = {};
    // right click broken lnk
    await evalJs(`document.querySelector('#flyout-layer .flyout [data-file-key*="失效的旧版工具"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 520, clientY: 300 }))`);
    await sleep(150);
    ctxResults.lnk = await evalJs(`[...document.querySelectorAll('#ctx-menu .ctx-item')].map(e => e.innerText.trim())`);
    await capture('03-contextmenu-lnk.png');
    // close ctx via Esc (chain must stay open)
    await sendRaw('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sendRaw('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(200);
    const chainAfterCtxEsc = (await evalJs('window.__strataApp.getState()')).chain.length;

    await evalJs(`document.querySelector('#flyout-layer .flyout [data-file-key*="网络状态自检"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 520, clientY: 300 }))`);
    await sleep(150);
    ctxResults.bat = await evalJs(`[...document.querySelectorAll('#ctx-menu .ctx-item')].map(e => e.innerText.trim())`);

    await evalJs(`document.querySelector('#flyout-layer .flyout [data-file-key*="身份查看.exe"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 520, clientY: 300 }))`);
    await sleep(150);
    ctxResults.exe = await evalJs(`[...document.querySelectorAll('#ctx-menu .ctx-item')].map(e => e.innerText.trim())`);

    await evalJs(`document.querySelector('[data-l1-key="01-设计资源"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 150, clientY: 220 }))`);
    await sleep(150);
    ctxResults.folderOpen = await evalJs(`({
      labels: [...document.querySelectorAll('#ctx-menu .ctx-item')].map(e => e.innerText.trim()),
      closeDisabled: document.querySelector('#ctx-menu .ctx-item[data-ctx-idx="1"]')?.classList.contains('is-disabled')
    })`);

    await evalJs(`window.__strataApp.closeAllFlyouts()`);
    await sleep(200);
    await evalJs(`document.querySelector('[data-l1-key="01-设计资源"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 150, clientY: 220 }))`);
    await sleep(150);
    ctxResults.folderClosed = await evalJs(`({
      closeDisabled: document.querySelector('#ctx-menu .ctx-item[data-ctx-idx="1"]')?.classList.contains('is-disabled')
    })`);

    record('broken_lnk_and_context_menus',
      brokenInfo.isBrokenClass && brokenInfo.opacity < 0.6 &&
      toastAfterClick.some(t => t.includes('目标已不存在')) &&
      JSON.stringify(ctxResults.lnk) === JSON.stringify(['打开', '以管理员身份运行', '打开文件所在位置']) &&
      JSON.stringify(ctxResults.bat) === JSON.stringify(['打开', '以管理员身份运行', '打开文件所在位置']) &&
      JSON.stringify(ctxResults.exe) === JSON.stringify(['打开', '以管理员身份运行', '打开文件所在位置']) &&
      JSON.stringify(ctxResults.folderOpen.labels) === JSON.stringify(['在资源管理器中打开', '收起浮层']) &&
      ctxResults.folderOpen.closeDisabled === false && ctxResults.folderClosed.closeDisabled === true &&
      chainAfterCtxEsc === 1,
      { brokenInfo, toastAfterClick, ctxResults, chainAfterCtxEsc });
  } catch (e) { record('broken_lnk_and_context_menus', false, { error: String(e) }); }

  // 4. Search scope, shortcuts, keyboard, Esc priority, Enter opens folder chain
  try {
    await sendRaw('Page.bringToFront');
    await sendRaw('Input.dispatchKeyEvent', { type: 'keyDown', modifiers: 2, key: 'f', code: 'KeyF', windowsVirtualKeyCode: 70 });
    await sendRaw('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: 2, key: 'f', code: 'KeyF', windowsVirtualKeyCode: 70 });
    await sleep(200);
    const focusId = await evalJs('document.activeElement && document.activeElement.id');

    const searchCheck = async (q) => {
      await evalJs(`(() => { const i = document.getElementById('search-input'); i.value = ${JSON.stringify(q)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await sleep(60);
      return evalJs(`({
        rows: [...document.querySelectorAll('#search-view .search-res-row')].map(r => ({ name: r.querySelector('.sr-name').innerText, sub: r.querySelector('.sr-sub').innerText })),
        heads: [...document.querySelectorAll('#search-view .search-res-head')].map(h => h.innerText.replace(/\\s+/g, ' ')),
        viewShown: getComputedStyle(document.getElementById('search-view')).display !== 'none'
      })`);
    };

    const sL5 = await searchCheck('level5');
    const sL5cn = await searchCheck('第五层');
    const sSys = await searchCheck('此电脑');
    const sRail = await searchCheck('常用说明');
    const sFile = await searchCheck('间距规范');
    const sPath = await searchCheck('矢量绘图/组件规范');

    await capture('04-search-results.png');

    // Search exact folder 组件规范, Enter opens its 3-level chain
    await searchCheck('组件规范');
    await evalJs(`(() => {
      const rows = [...document.querySelectorAll('#search-view .search-res-row')];
      const idx = rows.findIndex(r => r.querySelector('.sr-name').innerText === '组件规范');
      for (let k = 0; k < idx; k++) document.getElementById('search-input').dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    })()`);
    await sleep(100);
    await sendRaw('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await sendRaw('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
    await sleep(350);
    const afterEnter = await evalJs(`({
      chainLen: window.__strataApp.getState().chain.length,
      lastKey: window.__strataApp.getState().chain.at(-1),
      cards: document.querySelectorAll('#flyout-layer .flyout').length,
      inputVal: document.getElementById('search-input').value
    })`);

    // Esc priority: non-empty search clears first, keeps flyouts; second Esc closes flyouts
    await evalJs(`(() => { const i = document.getElementById('search-input'); i.focus(); i.value = 'abc'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await sendRaw('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sendRaw('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(200);
    const afterFirstEsc = await evalJs(`({ val: document.getElementById('search-input').value, chainLen: window.__strataApp.getState().chain.length, cards: document.querySelectorAll('#flyout-layer .flyout').length })`);
    await sendRaw('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sendRaw('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(250);
    const afterSecondEsc = await evalJs(`({ chainLen: window.__strataApp.getState().chain.length, cards: document.querySelectorAll('#flyout-layer .flyout').length })`);

    record('global_search_and_shortcuts',
      focusId === 'search-input' &&
      sL5.rows.length === 0 && sL5cn.rows.length === 0 && sL5.viewShown &&
      sSys.heads.some(h => h.includes('常用项')) &&
      sRail.rows.some(r => r.name === '常用说明.txt') &&
      sFile.rows.some(r => r.name === '间距规范.pdf' && r.sub.includes('组件规范')) &&
      sPath.rows.length >= 1 &&
      afterEnter.chainLen === 3 && afterEnter.lastKey.endsWith('组件规范') && afterEnter.cards === 3 && afterEnter.inputVal === '' &&
      afterFirstEsc.val === '' && afterFirstEsc.chainLen === 3 && afterFirstEsc.cards === 3 &&
      afterSecondEsc.chainLen === 0 && afterSecondEsc.cards === 0,
      { focusId, sL5Count: sL5.rows.length, sSys, sRail, sFile, sPathCount: sPath.rows.length, afterEnter, afterFirstEsc, afterSecondEsc });
  } catch (e) { record('global_search_and_shortcuts', false, { error: String(e) }); }

  // 5. Scan policy: only manual/start/root-change; refresh keeps existing chain & closes missing
  try {
    const before = await invoke('get_status');
    const tmpNew = path.join(demoDir, '未刷新的新文件.txt');
    fs.writeFileSync(tmpNew, 'temp scan policy test');
    await sleep(1600);
    const libNoAuto = await invoke('get_library');
    const foundWithoutManual = libNoAuto.looseFiles.some(f => f.name === '未刷新的新文件.txt');
    const stMid = await invoke('get_status');

    // open chain then manual refresh via UI button
    await evalJs(`document.querySelector('[data-l1-key="02-办公文档"]').click()`);
    await sleep(250);
    const baselineScanned = (await invoke('get_library')).scannedAtMs;
    await evalJs(`document.getElementById('btn-refresh').click()`);
    await sleep(80);
    const scanState = await invoke('get_library');
    const refreshedLib = await waitScanIdle(baselineScanned);
    await sleep(350);
    const afterRefreshState = await evalJs(`({
      chain: window.__strataApp.getState().chain,
      cardCount: document.querySelectorAll('#flyout-layer .flyout').length,
      hasTempFile: !!document.querySelector('#loose-files [data-file-key*="未刷新的新文件"]')
    })`);
    fs.unlinkSync(tmpNew);

    // Missing folder chain auto-closes on manual refresh
    const targetDir = path.join(demoDir, '09-长列表面板测试');
    const movedDir = path.join(demoDir, '09-长列表面板测试_TMPMOVED');
    await evalJs(`document.querySelector('[data-l1-key="09-长列表面板测试"]').click()`);
    await sleep(250);
    fs.renameSync(targetDir, movedDir);
    const b2 = (await invoke('get_library')).scannedAtMs;
    try {
      await invoke('refresh_dir');
      await waitScanIdle(b2);
      await sleep(350);
    } finally {
      fs.renameSync(movedDir, targetDir);
    }
    const afterMissingRefresh = (await evalJs('window.__strataApp.getState()')).chain;

    // Restore via refresh so demo library back to normal
    const b3 = (await invoke('get_library')).scannedAtMs;
    await invoke('refresh_dir');
    await waitScanIdle(b3);

    const afterStatus = await invoke('get_status');
    record('manual_only_scan_and_chain_reconcile',
      !foundWithoutManual && stMid.refreshCount === before.refreshCount &&
      refreshedLib.looseFiles.some(f => f.name === '未刷新的新文件.txt') &&
      afterRefreshState.chain.length === 1 && afterRefreshState.cardCount === 1 && afterRefreshState.hasTempFile &&
      afterMissingRefresh.length === 0 &&
      afterStatus.refreshCount === before.refreshCount + 3 &&
      !afterStatus.scanning,
      { foundWithoutManual, afterRefreshState, afterMissingRefresh, refreshCountDelta: afterStatus.refreshCount - before.refreshCount });
  } catch (e) { record('manual_only_scan_and_chain_reconcile', false, { error: String(e) }); }

  // 6. Sort modes, drag sort persistence, cross-dir reject, clear-order confirm
  try {
    const diskBefore = fs.readdirSync(demoDir).sort();

    // Natural sort via bottom switch
    await evalJs(`document.querySelector('#sort-seg [data-sort="name"]').click()`);
    await sleep(250);
    const nameState = await evalJs(`({
      sortMode: window.__strataApp.getState().status.sortMode,
      officeOpenCheck: true
    })`);
    // Check office L2 natural sort in search/DOM by opening 02-办公文档
    await evalJs(`document.querySelector('[data-l1-key="02-办公文档"]').click()`);
    await sleep(250);
    const naturalFiles = await evalJs(`[...document.querySelectorAll('#flyout-layer .flyout[data-card-idx="0"] .row-file .row-label')].map(e => e.innerText)`);

    // Switch back to custom via drawer item -> bidirectional check
    await evalJs(`window.__strataApp.openDrawer()`);
    await sleep(250);
    await evalJs(`document.querySelector('.st-sort-item[data-sort="custom"]').click()`);
    await sleep(250);
    const bottomSynced = await evalJs(`document.querySelector('#sort-seg [data-sort="custom"]').classList.contains('is-active')`);
    await evalJs(`window.__strataApp.closeDrawer()`);
    await sleep(200);

    // Synthetic drag reorder L1: move 03-维护工具 before 01-设计资源
    const l1BeforeDrag = await evalJs(`[...document.querySelectorAll('#l1-folders .l1-row')].map(e => e.dataset.l1Key)`);
    const looseBeforeDrag = await evalJs(`[...document.querySelectorAll('#loose-files .l1-file')].map(e => e.dataset.fileKey)`);
    await evalJs(`(() => {
      const src = document.querySelector('#l1-folders [data-l1-key="03-维护工具"]');
      const dst = document.querySelector('#l1-folders [data-l1-key="01-设计资源"]');
      const r = dst.getBoundingClientRect();
      const dt = new DataTransfer();
      src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt, clientY: 100 }));
      dst.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientY: r.top + 3 }));
      dst.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, clientY: r.top + 3 }));
      src.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
    })()`);
    await sleep(500);

    const l1AfterDrag = await evalJs(`[...document.querySelectorAll('#l1-folders .l1-row')].map(e => e.dataset.l1Key)`);
    const cfgAfterDrag = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const customRootKeys = (cfgAfterDrag.custom_order && cfgAfterDrag.custom_order._root) || [];

    // Cross-parent drop rejected: drag root folder onto folder row inside card (different parentKey)
    await evalJs(`document.querySelector('[data-l1-key="01-设计资源"]').click()`);
    await sleep(300);
    const rootOrderBeforeCross = await evalJs(`[...document.querySelectorAll('#l1-folders .l1-row')].map(e => e.dataset.l1Key).join(',')`);
    await evalJs(`(() => {
      const src = document.querySelector('#l1-folders [data-l1-key="01-设计资源"]');
      const cardFolder = document.querySelector('#flyout-layer .row-folder');
      if (!cardFolder) return;
      const r = cardFolder.getBoundingClientRect();
      const dt = new DataTransfer();
      src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
      cardFolder.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt, clientY: r.top + 3 }));
      cardFolder.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt, clientY: r.top + 3 }));
      src.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer: dt }));
    })()`);
    await sleep(400);
    const rootOrderAfterCross = await evalJs(`[...document.querySelectorAll('#l1-folders .l1-row')].map(e => e.dataset.l1Key).join(',')`);

    // Switch to name -> back to custom restores manual order
    await evalJs(`window.__strataApp.setSortMode('name')`);
    await sleep(200);
    const l1InNameMode = await evalJs(`[...document.querySelectorAll('#l1-folders .l1-row')].map(e => e.dataset.l1Key)`);
    await evalJs(`window.__strataApp.setSortMode('custom')`);
    await sleep(200);
    const l1BackCustom = await evalJs(`[...document.querySelectorAll('#l1-folders .l1-row')].map(e => e.dataset.l1Key)`);

    // Clear manual order needs 2-step confirm
    await evalJs(`window.__strataApp.openDrawer()`);
    await sleep(200);
    await evalJs(`document.getElementById('btn-st-clear-order').click()`);
    await sleep(150);
    const cfgMidClear = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const btnMidText = await evalJs(`document.getElementById('btn-st-clear-order').innerText`);
    await evalJs(`document.getElementById('btn-st-clear-order').click()`);
    await sleep(300);
    const cfgAfterClear = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    await evalJs(`window.__strataApp.closeDrawer()`);
    await sleep(150);

    const diskAfter = fs.readdirSync(demoDir).sort();
    const expectedDragOrder = [l1BeforeDrag[2], ...l1BeforeDrag.filter((_, i) => i !== 2)];

    record('sort_and_manual_drag_persistence',
      nameState.sortMode === 'name' && bottomSynced &&
      naturalFiles.indexOf('2-会议纪要.txt') !== -1 && naturalFiles.indexOf('2-会议纪要.txt') < naturalFiles.indexOf('10-汇总报告.pdf') &&
      JSON.stringify(l1InNameMode) !== JSON.stringify(expectedDragOrder) &&
      JSON.stringify(l1AfterDrag) === JSON.stringify(expectedDragOrder) &&
      customRootKeys.length >= 4 &&
      looseBeforeDrag.every(k => customRootKeys.includes(k)) &&
      rootOrderBeforeCross === rootOrderAfterCross &&
      JSON.stringify(l1BackCustom) === JSON.stringify(expectedDragOrder) &&
      Object.keys(cfgMidClear.custom_order || {}).length > 0 && btnMidText.includes('再次点击') &&
      Object.keys(cfgAfterClear.custom_order || {}).length === 0 &&
      JSON.stringify(diskBefore) === JSON.stringify(diskAfter),
      { naturalFiles, l1BeforeDrag, l1AfterDrag, l1InNameMode, customRootCount: customRootKeys.length, btnMidText });
  } catch (e) { record('sort_and_manual_drag_persistence', false, { error: String(e) }); }

  // 7. Settings: brand 3 modes + banner fallback + acrylic/dark/width/monitor + autostart registry
  try {
    await evalJs(`window.__strataApp.setBrand('hidden')`);
    await sleep(200);
    const hiddenDisplay = await evalJs(`getComputedStyle(document.getElementById('masthead')).display`);
    await evalJs(`window.__strataApp.setBrand('banner', 'C:\\\\__StrataMissingBanner__\\\\none.png')`);
    await sleep(700);
    const bannerFallback = await evalJs(`({
      hasLogo: !!document.querySelector('#brand-area .brand-mark'),
      hasBannerImg: !!document.querySelector('#brand-area .brand-banner-img'),
      toasts: [...document.querySelectorAll('#toast-layer .toast-item')].map(t => t.innerText)
    })`);
    await capture('06-banner-fallback-toast.png');
    await evalJs(`window.__strataApp.setBrand('banner', ${JSON.stringify(path.join(root, 'src-tauri', 'icons', 'icon.png'))})`);
    await sleep(600);
    const bannerOk = await evalJs(`(() => { const i = document.querySelector('#brand-area .brand-banner-img'); return !!(i && i.complete && i.naturalWidth > 0); })()`);
    await capture('07-banner-valid.png');
    await evalJs(`window.__strataApp.setBrand('logo', '')`);
    await sleep(200);

    // Drawer live controls: dark + alpha + width + monitor list
    await evalJs(`document.getElementById('btn-settings').click()`);
    await sleep(350);
    await evalJs(`(() => {
      const a = document.getElementById('st-alpha'); a.value = '205'; a.dispatchEvent(new Event('input', { bubbles: true }));
      const d = document.getElementById('st-dark-toggle'); d.checked = true; d.dispatchEvent(new Event('change', { bubbles: true }));
      const w = document.getElementById('st-width'); w.value = '330'; w.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await sleep(500);
    const stAfterUi = await invoke('get_status');
    const monCount = await evalJs(`document.querySelectorAll('#st-monitor option').length`);
    const listMon = await invoke('list_monitors');
    await capture('05-settings-drawer-dark.png');

    await evalJs(`(() => {
      const a = document.getElementById('st-alpha'); a.value = '170'; a.dispatchEvent(new Event('input', { bubbles: true }));
      const d = document.getElementById('st-dark-toggle'); d.checked = false; d.dispatchEvent(new Event('change', { bubbles: true }));
      const w = document.getElementById('st-width'); w.value = '300'; w.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await sleep(400);
    await evalJs(`document.getElementById('btn-drawer-close').click()`);
    await sleep(200);
    const stRestored = await invoke('get_status');

    // Autostart on -> registry exists -> off -> removed
    const runReg = `Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name 'Strata-Menu' -ErrorAction SilentlyContinue`;
    await invoke('set_autostart_cmd', { enabled: true });
    await sleep(200);
    const regOn = psRaw(runReg);
    await invoke('set_autostart_cmd', { enabled: false });
    await sleep(200);
    const regOff = psRaw(runReg);

    record('settings_brand_acrylic_autostart',
      hiddenDisplay === 'none' &&
      bannerFallback.hasLogo && !bannerFallback.hasBannerImg && bannerFallback.toasts.some(t => t.includes('Banner')) &&
      bannerOk &&
      stAfterUi.darkTheme === true && stAfterUi.acrylicAlpha === 205 && stAfterUi.panelWidth === 330 &&
      monCount >= 1 && listMon.length >= 1 && monCount === listMon.length &&
      stRestored.darkTheme === false && stRestored.acrylicAlpha === 170 && stRestored.panelWidth === 300 &&
      regOn.includes('strata-menu.exe') && regOff === '',
      { hiddenDisplay, bannerOk, stAfterUi: { dark: stAfterUi.darkTheme, alpha: stAfterUi.acrylicAlpha, pw: stAfterUi.panelWidth }, monitors: listMon.map(m => m.label), regOnSet: regOn.includes('strata-menu.exe'), regOffEmpty: regOff === '' });
  } catch (e) { record('settings_brand_acrylic_autostart', false, { error: String(e) }); }

  // 8. Mode/hide close flyouts; launch_item real test (notepad opened & closed); open_location reveal & close Explorer
  try {
    await evalJs(`document.querySelector('[data-l1-key="01-设计资源"]').click()`);
    await sleep(250);
    await invoke('set_mode', { mode: 2 });
    await sleep(350);
    const afterModeSwitch = (await evalJs('window.__strataApp.getState()')).chain.length;
    await invoke('set_mode', { mode: 1 });
    await sleep(300);

    await evalJs(`document.querySelector('[data-l1-key="01-设计资源"]').click()`);
    await sleep(250);
    await invoke('set_visibility', { visible: false });
    await sleep(250);
    const afterHide = (await evalJs('window.__strataApp.getState()')).chain.length;
    await invoke('set_visibility', { visible: true });
    await sleep(350);

    // Launch notepad via launch_item and kill that exact process
    let notepadPid = null;
    // Use invoke launch_item on notepad path directly (non-lnk path works via ShellExecuteW)
    const existingPids = psRaw(`@(Get-Process notepad -ErrorAction SilentlyContinue | ForEach-Object { $_.Id }) -join ','`).trim();
    await invoke('launch_item', { path: 'C:\\Windows\\System32\\notepad.exe', runAsAdmin: false });
    await sleep(1800);
    const nowPids = psRaw(`@(Get-Process notepad -ErrorAction SilentlyContinue | ForEach-Object { $_.Id }) -join ','`).split(',').filter(Boolean);
    const beforeSet = new Set(existingPids ? existingPids.split(',').filter(Boolean) : []);
    const newPids = nowPids.filter(p => !beforeSet.has(p));
    notepadPid = newPids.length ? newPids[0] : null;
    if (notepadPid) {
      psRaw(`$p = Get-Process -Id ${notepadPid} -ErrorAction SilentlyContinue; if ($p) { $p.CloseMainWindow() | Out-Null; Start-Sleep -Milliseconds 300; if (!$p.HasExited) { Stop-Process -Id ${notepadPid} -Force } }`);
    }

    // open_location on broken lnk -> opens Explorer window -> close newly opened Explorer windows
    const beforeHwnds = psRaw(`@((New-Object -ComObject Shell.Application).Windows() | ForEach-Object { $_.HWND }) -join ','`).trim();
    await invoke('open_location', { path: path.join(demoDir, '根目录失效链接.lnk') });
    await sleep(2200);
    psRaw(`$before = '${beforeHwnds}'.Split(',') | Where-Object { $_ -ne '' }; $wins = (New-Object -ComObject Shell.Application).Windows(); foreach ($w in @($wins)) { if ($before -notcontains [string]$w.HWND) { try { $w.Quit() } catch {} } }`);
    await sleep(500);

    record('launch_and_reveal_and_close_policies',
      afterModeSwitch === 0 && afterHide === 0 && !!notepadPid,
      { afterModeSwitch, afterHide, notepadPid });
  } catch (e) { record('launch_and_reveal_and_close_policies', false, { error: String(e) }); }

  // 9. Restart clean chain + startup rescan + config persistence
  try {
    await invoke('set_brand', { mode: 'logo', bannerPath: null });
    await invoke('set_sort_mode', { mode: 'custom' });
    await evalJs(`document.querySelector('[data-l1-key="01-设计资源"]').click()`);
    await sleep(300);
    const scannedBeforeRestart = (await invoke('get_library')).scannedAtMs;

    killApp();
    if (ws) { try { ws.close(); } catch {} }
    ws = null;
    await waitDebugPortFree();
    await sleep(700);
    launchApp();
    await connectCdp();
    for (let i = 0; i < 60; i++) {
      try { if (await evalJs('window.__strataReady === true')) break; } catch {}
      await sleep(200);
    }
    await waitLibraryReady();
    const stAfterRestart = await invoke('get_status');
    const stateAfterRestart = await evalJs('window.__strataApp.getState()');
    record('restart_clean_chain_and_startup_scan',
      stateAfterRestart.chain.length === 0 &&
      stAfterRestart.rootDir === demoDir &&
      stAfterRestart.scannedAtMs > scannedBeforeRestart &&
      stAfterRestart.sortMode === 'custom' &&
      stAfterRestart.brandMode === 'logo' &&
      !stAfterRestart.autostart,
      { chainLen: stateAfterRestart.chain.length, scannedBeforeRestart, scannedAfter: stAfterRestart.scannedAtMs, rootDir: stAfterRestart.rootDir });
  } catch (e) { record('restart_clean_chain_and_startup_scan', false, { error: String(e) }); }

  fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(results, null, 2));
  const passed = Object.values(results).filter(r => r.pass).length;
  console.log(`\nSummary: ${passed}/${Object.keys(results).length} passed. Results -> ${path.join(outDir, 'results.json')}`);
}

main()
  .catch(e => { console.error('FATAL', e); process.exitCode = 1; })
  .finally(async () => {
    try { killApp(); } catch {}
    try { if (ws) ws.close(); } catch {}
    await sleep(300);
    process.exit(process.exitCode || 0);
  });
