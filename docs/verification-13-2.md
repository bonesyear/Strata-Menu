# §13.2 先行技术验证里程碑报告

- 验证日期：2027-01-02
- 验收依据：`REQUIREMENTS.md` §13.2、§2.1、§2.2（未参考 `UI-DESIGN.md`）
- 运行环境：Windows 11（10.0.26100）x64，1920×1080 物理像素、150% 系统缩放（逻辑 1280×720），任务栏底部高 72 物理像素（工作区 `0,0 – 1920,1008`）
- 技术栈：Rust（workspace 本地工具链 `.toolchains/`）+ Tauri 2 + WebView2，前端复用 `design/archive/01-frontend-design-lithic-survey`（岩层测绘 / Lithic Survey）的 `styles.css` 与 `components.js`
- 总体结论：**§13.2 要求的 4 项先行验证全部通过**，同时覆盖了 §2.1 三种模式/避任务栏/Win+D 与 §2.2 托盘/右键 6 项菜单/双击唤出隐藏。按 §13.2「以上若有底层系统冲突，以实测结果为准向用户汇报并提供备选实现，不强行绕过」的要求，下文如实记录实测发现的系统限制与所采用的备选实现。

---

## 1. 底层系统冲突实测（重要）

### 1.1 目标方案：`WS_CHILD` 嵌入 `Progman` + `window-vibrancy` Acrylic —— 在本机不可行

先后实测了两条 Acrylic 路径：

1. **`window-vibrancy` 0.8.1（`apply_acrylic`）**
   - 在 Win11 上该库走 `DwmSetWindowAttribute(hwnd, DWMWA_SYSTEMBACKDROP_TYPE, DWMSBT_TRANSIENTWINDOW)`。
   - 实测返回 `0x80070006`（`E_HANDLE`，句柄无效）：对 `SetParent` 进 `Progman` 后的 `WS_CHILD` 窗口，DWM backdrop type 属性设置失败；且该路径本身不支持调节 alpha 数值。
2. **直接调用未文档化的 `user32!SetWindowCompositionAttribute`**
   - 参数：`WCA_ACCENT_POLICY (19)` + `ACCENT_ENABLE_ACRYLICBLURBEHIND (4)`，`gradientColor` 为 ABGR（alpha 可调）。
   - 对嵌入 `Progman` 的子窗口返回 `FALSE`、`GetLastError = 6`（`ERROR_INVALID_HANDLE`）。
   - 进一步枚举 `Progman` 下全部现有子窗口（含 `Tauri Window`、`WRY_WEBVIEW`、`Chrome_WidgetWin_0` 等）逐一探测，**全部返回 `FALSE err=6`**。

结论：**本机 DWM/Shell 组合下，`SetWindowCompositionAttribute` 的毛玻璃合成策略只对顶层窗口生效，不支持 `WS_CHILD` 子窗口。** 此外，把窗口作为 `WS_CHILD` 挂进 `Progman`/`WorkerW` 时，层级在桌面图标层（`SHELLDLL_DefView`）内部而非其上方，与 §2.1「位于桌面壁纸与桌面图标之上」不符，且 `WS_CHILD` 易受桌面整理/`Win+D` 行为影响。

### 1.2 所采用的备选实现：桌面带（Desktop Band）顶层窗口 + 原生 Acrylic

不强行绕过 `WS_CHILD` 限制，改为以下备选实现（代码在 `src-tauri/src/desktop.rs`、`src-tauri/src/main.rs`）：

- **窗口形态**：保持顶层 `WS_POPUP`（`SetParent(hwnd, NULL)`、清除 `WS_CHILD`）；扩展样式清除 `WS_EX_APPWINDOW`、设置 `WS_EX_TOOLWINDOW`。
  - 不在任务栏出现按钮（§2.2），且系统执行 `Win+D`「显示桌面」时跳过工具窗口，因此挂件天然保持可见。
- **Z 轴锚定**：调用 `SetWindowPos`（**不使用 `HWND_TOPMOST`**）将窗口插到桌面宿主（含 `SHELLDLL_DefView` 的 `Progman` 或 `WorkerW`，通过 `EnumWindows` + `FindWindowExW` 纯本地枚举定位，**不向 `Progman` 发送任何消息**）的 `GW_HWNDPREV` 紧邻上方。
  - 稳定性修复记录（2027-01-02）：早期版本在 `find_desktop_host()` 里每次用 `SendMessageTimeoutW(SMTO_NORMAL)` 向 `Progman` 发送两次私有消息 `0x052C`（触发桌面 WorkerW 重建），而该方法被每 400ms 的前端状态轮询和 1s 后台守卫高频调用。`SMTO_NORMAL` 在对方窗口过程开始处理后不再受超时保护，一旦 Explorer 桌面窗口过程忙碌/阻塞，应用主线程与桌面窗口过程互相卡死（表现为挂件未响应且桌面操作卡住，`explorer.exe` 并未重启，`taskkill` 挂件后桌面立即恢复）。修复：`find_desktop_host()` 改为纯本地 `EnumWindows` 枚举，彻底删除 `0x052C` / `SendMessageTimeoutW`；`enter_desktop_layer` 改为幂等（样式未变不重设 `SetWindowLongPtr`、不跳 `HWND_TOP`）。
  - 效果：位于壁纸**与桌面图标之上**、所有普通应用窗口之下，完全对齐 §2.1。
  - 后台 1 秒守卫线程周期性检查是否仍在桌面宿主上方；若因资源管理器重建桌面等原因掉出，则在主线程重新锚定（保留当前展开/收起宽度与位置偏移）。
- **Acrylic 与透明度**：在顶层窗口上直接调用 `SetWindowCompositionAttribute(ACCENT_ENABLE_ACRYLICBLURBEHIND)`，实时响应 alpha（0–255）与深/浅色切换；每次模式切换后自动重设 Acrylic。若系统返回失败，命令层将 `acrylicEnabled` 置 `false`、记录 `lastError`，前端切换为较高不透明度纯色降级（截图 `02c`）。
- **DPI 处理**：`panelWidth`/`leftOffset` 按逻辑像素（CSS px）存储，应用窗口尺寸时乘以 `window.scale_factor()` 转为物理像素；`panelWidth=300` 在 150% 缩放下对应 450 物理像素，保证面板内部按设计稿 300 CSS px 排布、不折行不裁切。模式③收起条固定为 8 物理像素。
- **模式③自动隐藏**：50ms 轮询光标位置，进入面板区域立即展开，离开超过 600ms 后收回为左边缘 8px 感应条；总隐藏开关（`hiddenByUser`）下不保留感应条（§2.2）。

---

## 2. 实测结果汇总

自动化脚本：`scripts/verify-13-2.mjs`（通过 WebView2 远程调试端口 `9333` 调用 Tauri command 与 `scripts/win32.ps1` 驱动真实桌面、鼠标、按键与截图）。

| 验证项 | 对应需求 | 结果 | 关键实测数据 / 证据 |
|---|---|---|---|
| 模式①桌面层初始状态与 Acrylic | §2.1、§13.2 | 通过 | `mode=1`、`acrylicEnabled=true`、`acrylicAlpha=170`、`desktopBandZ=true`、无 `TOPMOST`、矩形 `[0,0,450,1008]` 精确避开底部任务栏（工作区底 `1008`）。[截图](verification-13-2/01-mode1-desktop.png) |
| 普通窗口下/上层关系（记事本实测） | §2.1、§13.2 | 通过 | 模式①被记事本遮挡（在其下方）；切到模式②后 `WS_EX_TOPMOST` 生效，覆盖记事本标题栏与内容。[03a](verification-13-2/03a-mode1-under-window.png)、[03b](verification-13-2/03b-mode2-above-window.png) |
| 模式③自动隐藏 | §2.1 | 通过 | 光标移开 600ms+ 后收起宽度为 **8px**；光标移至左边缘触发区后展开为 **450px**。[收起条截图](verification-13-2/04a-mode3-collapsed.png) |
| 总显示/隐藏开关 | §2.1、§2.2 | 通过 | `set_visibility(false)` → `winVisible=false, hiddenByUser=true`（完全隐藏不留感应条）；恢复 `true` → 重新显示。 |
| 单实例守卫 | 工程健壮性 | 通过 | 二次启动 `strata-menu.exe` 后系统中进程数仍为 **1**，并唤出已有面板。 |
| `Ctrl+F` 聚焦搜索框 | §2（无全局热键前提下的面板内快捷键） | 通过 | 面板内 `Ctrl+F` 后 `document.activeElement.id === 'search-input'`。 |
| `Win+D` 显示桌面存活 | §2.1、§13.2 | 通过 | `Win+D` 前、显示桌面中、再次恢复后 `winVisible` 均为 `true`，矩形保持 `[0,0,450,1008]`；总隐藏状态由 `hiddenByUser` 独立控制。[全屏截图](verification-13-2/05a-win-d-show-desktop.png) |
| Acrylic 透明度滑块与降级 | §13.2 | 通过 | alpha=40 时壁纸光影模糊透入；alpha=235 时呈浓雾磨砂白玻璃；两图面板区域平均像素差 `13.72`（>2 阈值）；关闭 Acrylic 后为清晰纯色降级面板，重新开启恢复 alpha=170。[alpha=40](verification-13-2/02a-alpha-low.png)、[alpha=235](verification-13-2/02b-alpha-high.png)、[关闭降级](verification-13-2/02c-acrylic-off-fallback.png) |

原始结果 JSON：[`results.json`](verification-13-2/results.json)

### 系统托盘补充实测（§2.2、§13.2）

脚本：`scripts/verify-tray.mjs` + `scripts/tray-verify.ps1`（UIA 定位托盘溢出图标并通过 `InvokePattern` 展开「显示隐藏的图标」，发送真实右键与双击鼠标事件；菜单文本通过 Win32 `MN_GETHMENU` + `GetMenuString` 原生读取）。

- **托盘常驻图标**：存在（默认收纳在任务栏「显示隐藏的图标」溢出面板中，按钮名 `Strata-Menu 层阶`）。
- **右键菜单**：弹出类名 `#32768` 菜单 1 个，文本与顺序与 §2.2 完全一致，无多余项或分隔线：
  1. `唤出 / 隐藏`
  2. `窗口置顶（模式②）`
  3. `自动隐藏（模式③）`
  4. `刷新目录`
  5. `设置`
  6. `退出`
  按 `Esc` 后菜单窗口计数降为 0。截图：[`06-tray-menu-open.png`](verification-13-2/06-tray-menu-open.png)（截图时后台任务栏区域有其他程序窗口，不影响菜单本身）。
- **双击托盘图标**：发送真实双击，应用 `hiddenByUser` 状态 `false → true`，再次双击恢复 `true → false`（唤出/隐藏双向切换通过）。

原始结果 JSON：[`tray-results.json`](verification-13-2/tray-results.json)

---

## 3. 复现方式

```bash
# 1) 加载工作区本地 Rust / MSVC 环境（不改全局 PATH）
source scripts/rust-env.sh

# 2) 编译
cargo build --manifest-path src-tauri/Cargo.toml

# 3) 带 WebView2 CDP 端口启动（验证脚本依赖 9333 端口）
WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9333" \
  ./.toolchains/target/debug/strata-menu.exe &

# 4) 运行验证（另开终端）
node scripts/verify-13-2.mjs
node scripts/verify-tray.mjs
```

> 注意：`scripts/tray-verify.ps1` 与 `scripts/win32.ps1` 含中文匹配串，文件必须保留 UTF-8 BOM，否则 Windows PowerShell 5.1 会按 GBK 误读导致匹配失败。

## 4. 当前边界与下一阶段说明

- 本阶段交付的是**先行技术验证骨架**：窗口/桌面层/Acrylic/托盘/单实例/模式③/快捷键调通，面板目录内容仍为 `ui/` 下的演示数据（`StrataMock`）。
- 右键菜单的 `刷新目录` 当前会递增刷新计数并在前端计数显示上联动；`设置` 当前唤出并打开验证抽屉面板。接入真实目录扫描与正式设置页属于下一阶段。
- `embeddedInShell` 在状态 DTO 中保留用于诊断：`false` 表示当前采用「顶层桌面带」备选方案（预期如此），`desktopBandZ=true` 表示 Z 序正确锚定在桌面宿主正上方。
- 未做任何 git commit / push。
