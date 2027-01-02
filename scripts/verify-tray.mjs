import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'docs', 'verification-13-2');
fs.mkdirSync(outDir, { recursive: true });

const ps1 = path.join(root, 'scripts', 'tray-verify.ps1');
const psRun = step => JSON.parse(execFileSync('powershell.exe', [
  '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-Step', step
], { encoding: 'utf8', timeout: 60000 }).trim());

const targets = await (await fetch('http://127.0.0.1:9333/json')).json();
const page = targets.find(t => t.type === 'page' && t.url.includes('tauri.localhost'));
if (!page) throw new Error('WebView2 target not found on port 9333');

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => { ws.onopen = r; });
let seq = 0; const pending = new Map();
ws.onmessage = ev => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
};
const invoke = (cmd, args = {}) => new Promise(r => {
  const id = ++seq;
  pending.set(id, m => r(m.result?.result?.value));
  ws.send(JSON.stringify({
    id, method: 'Runtime.evaluate',
    params: { expression: `window.__TAURI__.core.invoke(${JSON.stringify(cmd)}, ${JSON.stringify(args)})`, awaitPromise: true, returnByValue: true }
  }));
});

try {
  const before = await invoke('get_status');
  psRun('dblclick');
  const mid = await invoke('get_status');
  psRun('dblclick');
  const after = await invoke('get_status');
  const menu = psRun('menu');
  const expected = ['唤出 / 隐藏', '窗口置顶（模式②）', '自动隐藏（模式③）', '刷新目录', '设置', '退出'];

  const results = {
    double_click_toggle: {
      pass: mid.hiddenByUser === !before.hiddenByUser && after.hiddenByUser === before.hiddenByUser,
      beforeHidden: before.hiddenByUser,
      afterFirstDoubleClickHidden: mid.hiddenByUser,
      afterSecondDoubleClickHidden: after.hiddenByUser
    },
    tray_menu: {
      pass: JSON.stringify(menu.menuTexts) === JSON.stringify(expected) && menu.menuPopupCount === 1 && menu.popupCountAfterEsc === 0,
      menuTexts: menu.menuTexts,
      popupCountAfterEsc: menu.popupCountAfterEsc,
      screenshot: '06-tray-menu-open.png'
    }
  };
  fs.writeFileSync(path.join(outDir, 'tray-results.json'), JSON.stringify(results, null, 2));
  console.log(JSON.stringify(results, null, 2));
} finally {
  try { await invoke('set_visibility', { visible: true }); } catch {}
  ws.close();
}
