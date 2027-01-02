import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.MSYS2_ARG_CONV_EXCL = '*';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'docs', 'verification-13-2');
fs.mkdirSync(outDir, { recursive: true });

const ps = (action, extra = []) => execFileSync('powershell.exe', [
  '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'win32.ps1'),
  '-Action', action, ...extra.map(String)
], { encoding: 'utf8', timeout: 60000 }).trim();

const psRaw = (code) => execFileSync('powershell.exe', ['-NoProfile', '-Command', code], { encoding: 'utf8', timeout: 60000 }).trim();
const sleep = ms => new Promise(r => setTimeout(r, ms));

const targets = await (await fetch('http://127.0.0.1:9333/json')).json();
const page = targets.find(t => t.type === 'page' && t.url.includes('tauri.localhost'));
if (!page) throw new Error('WebView2 target not found: ' + JSON.stringify(targets.map(t => t.url)));

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => { ws.onopen = r; });
let seq = 0; const pending = new Map();
ws.onmessage = ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
};
const send = (method, params = {}) => new Promise(r => { const id = ++seq; pending.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
const evalJs = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
  return r.result?.result?.value;
};
const invoke = (cmd, args = {}) => evalJs(`window.__TAURI__.core.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)})`);

const results = {};
let notepadPid = null;
let showDesktopActive = false;
let origCursor = null;
try {
  await send('Runtime.enable');
  await send('Page.enable');
  for (let i = 0; i < 40; i++) {
    if (await evalJs('window.__strataReady === true')) break;
    await sleep(200);
  }
  origCursor = ps('cursor-get').split(',').map(Number);
  const screen = JSON.parse(ps('screen-info'));

  // 1. Initial mode 1 embed & Acrylic & work area
  try {
    await invoke('set_mode', { mode: 1 });
    await sleep(500);
    const s = await invoke('get_status');
    ps('capture', ['-X', 0, '-Y', 0, '-W', 780, '-H', 640, '-Path', path.join(outDir, '01-mode1-desktop.png')]);
    results.mode1_initial = {
      pass: s.mode === 1 && s.desktopBandZ && s.winVisible && s.acrylicEnabled && s.winRect[0] === s.workArea[0] + s.leftOffset && s.winRect[3] <= s.workArea[3] && (s.winRect[2] - s.winRect[0]) >= s.panelWidth,
      status: s, screen
    };
  } catch (e) { results.mode1_initial = { pass: false, error: String(e) }; }


  // 3. Z-order against a normal app window (Notepad)
  try {
    const npOut = psRaw(`$p = Start-Process notepad.exe -PassThru; Start-Sleep -Milliseconds 1500; $p.Id`);
    notepadPid = Number(npOut.trim().split(/\s+/).pop());
    const winsJson = ps('proc-windows', ['-TargetPid', notepadPid]);
    const wins = winsJson ? JSON.parse(winsJson) : [];
    const arr = Array.isArray(wins) ? wins : [wins];
    const nw = arr.find(w => w && w.right - w.left > 100) || arr[0];
    ps('move-window', ['-Hwnd', nw.hwnd, '-X', 60, '-Y', 50, '-W', 740, '-H', 480]);
    await sleep(500);
    await invoke('set_mode', { mode: 1 });
    await sleep(400);
    const st1 = await invoke('get_status');
    ps('capture', ['-X', 0, '-Y', 0, '-W', 840, '-H', 580, '-Path', path.join(outDir, '03a-mode1-under-window.png')]);

    await invoke('set_mode', { mode: 2 });
    await sleep(600);
    const st2 = await invoke('get_status');
    ps('capture', ['-X', 0, '-Y', 0, '-W', 840, '-H', 580, '-Path', path.join(outDir, '03b-mode2-above-window.png')]);

    results.zorder_notepad = {
      pass: st1.desktopBandZ === true && st2.mode === 2 && st2.isTopmostStyle === true,
      mode1DesktopBandZ: st1.desktopBandZ, mode1EmbeddedChild: st1.embeddedInShell, mode2Topmost: st2.isTopmostStyle,
      notepadHwnd: nw.hwnd
    };
    try { psRaw(`$p = Get-Process -Id ${notepadPid} -ErrorAction SilentlyContinue; if ($p) { $p.CloseMainWindow() | Out-Null; Start-Sleep -Milliseconds 500; if (!$p.HasExited) { Stop-Process -Id ${notepadPid} -Force } }`); } catch {}
    notepadPid = null;
  } catch (e) { results.zorder_notepad = { pass: false, error: String(e) }; }

  // 4. Mode 3 auto-hide expand/collapse via cursor
  try {
    await invoke('set_mode', { mode: 3 });
    await sleep(500);
    ps('cursor-move', ['-X', 1100, '-Y', 600]);
    await sleep(1100);
    const sCollapsed = await invoke('get_status');
    ps('capture', ['-X', 0, '-Y', 150, '-W', 420, '-H', 420, '-Path', path.join(outDir, '04a-mode3-collapsed.png')]);
    ps('cursor-move', ['-X', 3, '-Y', Math.max(60, sCollapsed.workArea[1] + 200)]);
    await sleep(500);
    const sExpanded = await invoke('get_status');
    results.mode3_autohide = {
      pass: (sCollapsed.winRect[2] - sCollapsed.winRect[0]) <= 10 && (sExpanded.winRect[2] - sExpanded.winRect[0]) >= 200,
      collapsedWidth: sCollapsed.winRect[2] - sCollapsed.winRect[0],
      expandedWidth: sExpanded.winRect[2] - sExpanded.winRect[0]
    };
    if (origCursor) ps('cursor-move', ['-X', origCursor[0], '-Y', origCursor[1]]);
    await invoke('set_mode', { mode: 1 });
    await sleep(300);
  } catch (e) {
    results.mode3_autohide = { pass: false, error: String(e) };
    if (origCursor) try { ps('cursor-move', ['-X', origCursor[0], '-Y', origCursor[1]]); } catch {}
  }

  // 5. Visibility master switch
  try {
    await invoke('set_visibility', { visible: false });
    await sleep(300);
    const off = await invoke('get_status');
    await invoke('set_visibility', { visible: true });
    await sleep(300);
    const on = await invoke('get_status');
    results.visibility_toggle = { pass: off.winVisible === false && off.hiddenByUser === true && on.winVisible === true && on.hiddenByUser === false };
  } catch (e) { results.visibility_toggle = { pass: false, error: String(e) }; }

  // 6. Single instance guard
  try {
    const exePath = path.join(root, '.toolchains', 'target', 'debug', 'strata-menu.exe');
    spawn(exePath, { detached: true, stdio: 'ignore' }).unref();
    await sleep(3000);
    const count = Number(psRaw(`(Get-Process strata-menu -ErrorAction SilentlyContinue | Measure-Object).Count`).trim());
    results.single_instance = { pass: count === 1, runningProcesses: count };
  } catch (e) { results.single_instance = { pass: false, error: String(e) }; }

  // 7. Ctrl+F keyboard focus inside widget
  try {
    await invoke('set_visibility', { visible: true });
    await sleep(200);
    await send('Page.bringToFront');
    await send('Input.dispatchKeyEvent', { type: 'keyDown', modifiers: 2, key: 'f', code: 'KeyF', windowsVirtualKeyCode: 70 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: 2, key: 'f', code: 'KeyF', windowsVirtualKeyCode: 70 });
    await sleep(200);
    const activeId = await evalJs(`document.activeElement && document.activeElement.id`);
    results.ctrl_f_focus = { pass: activeId === 'search-input', activeId };
  } catch (e) { results.ctrl_f_focus = { pass: false, error: String(e) }; }

  // 8. Win+D survival in Mode 1 (press once to show desktop, once to restore)
  try {
    await invoke('set_mode', { mode: 1 });
    await sleep(500);
    const before = await invoke('get_status');
    ps('wind');
    showDesktopActive = true;
    await sleep(1000);
    const during = await invoke('get_status');
    ps('capture', ['-X', 0, '-Y', 0, '-W', screen.w, '-H', screen.h, '-Path', path.join(outDir, '05a-win-d-show-desktop.png')]);
    ps('wind');
    showDesktopActive = false;
    await sleep(1000);
    const after = await invoke('get_status');
    results.win_d_survival = {
      pass: during.winVisible === true && during.winRect[2] - during.winRect[0] >= 200 && after.winVisible === true,
      beforeVisible: before.winVisible,
      duringShowDesktopVisible: during.winVisible,
      duringWinRect: during.winRect,
      afterRestoreVisible: after.winVisible
    };
  } catch (e) {
    results.win_d_survival = { pass: false, error: String(e) };
    if (showDesktopActive) { try { ps('wind'); showDesktopActive = false; } catch {} }
  }

  // 2. Acrylic opacity & fallback (over unobstructed wallpaper in Show Desktop state)
  try {
    await invoke('set_mode', { mode: 1 });
    await sleep(300);
    ps('wind');
    showDesktopActive = true;
    await sleep(900);
    await invoke('set_acrylic', { enabled: true, alpha: 40, dark: false });
    await sleep(400);
    ps('capture', ['-X', 0, '-Y', 0, '-W', 460, '-H', 560, '-Path', path.join(outDir, '02a-alpha-low.png')]);
    await invoke('set_acrylic', { enabled: true, alpha: 235, dark: false });
    await sleep(400);
    ps('capture', ['-X', 0, '-Y', 0, '-W', 460, '-H', 560, '-Path', path.join(outDir, '02b-alpha-high.png')]);
    await invoke('set_acrylic', { enabled: false, alpha: 170, dark: false });
    await sleep(400);
    const offSt = await invoke('get_status');
    ps('capture', ['-X', 0, '-Y', 0, '-W', 460, '-H', 560, '-Path', path.join(outDir, '02c-acrylic-off-fallback.png')]);
    await invoke('set_acrylic', { enabled: true, alpha: 170, dark: false });
    await sleep(300);
    const onSt = await invoke('get_status');
    ps('wind');
    showDesktopActive = false;
    await sleep(800);
    const alphaDiff = Number(ps('compare', ['-Path', path.join(outDir, '02a-alpha-low.png'), '-TargetPath', path.join(outDir, '02b-alpha-high.png'), '-X', 4, '-Y', 4, '-W', 440, '-H', 540]));
    results.acrylic_opacity = { pass: offSt.acrylicEnabled === false && onSt.acrylicEnabled === true && alphaDiff > 2, restoredAlpha: onSt.acrylicAlpha, meanAbsDiffLowVsHighAlpha: alphaDiff };
  } catch (e) {
    results.acrylic_opacity = { pass: false, error: String(e) };
    if (showDesktopActive) { try { ps('wind'); showDesktopActive = false; } catch {} }
  }

  fs.writeFileSync(path.join(outDir, 'results.json'), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
} finally {
  if (showDesktopActive) { try { ps('wind'); } catch {} }
  if (notepadPid) { try { psRaw(`Stop-Process -Id ${notepadPid} -Force -ErrorAction SilentlyContinue`); } catch {} }
  try { await invoke('set_visibility', { visible: true }); await invoke('set_mode', { mode: 1 }); } catch {}
  try { if (origCursor) ps('cursor-move', ['-X', origCursor[0], '-Y', origCursor[1]]); } catch {}
  ws.close();
}
