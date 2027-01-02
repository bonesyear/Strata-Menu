# Strata-Menu

> 层阶 · 由文件夹层级驱动的 Windows 桌面快捷方式启动挂件

Strata-Menu 是一款运行在 Windows 10 / 11（x64）上的独立桌面启动挂件：将你整理在文件夹里的快捷方式按目录层级自动还原为层级化菜单（图标轨 + 1 级目录扁平列表 + 级联浮层卡），替代 Windows 11 过于扁平的开始菜单。

- **技术栈**：Rust + Tauri 2（WebView2 前端）
- **交付物命名**：绿色单文件版 `Strata.exe`，NSIS 安装包 `Strata_setup.exe`
- **配置目录**：标准模式下为 `%AppData%\Strata-Menu\`
- **当前阶段**：已接入真实目录扫描与完整交互（图标提取、最多 4 张级联浮层卡与右边界保护、失效 .lnk 置灰与提示、右键菜单、全局搜索、手动拖拽排序持久化、设置抽屉与品牌展示），资料库 9 组端到端验证与 §13.2 回归全部通过
- **文档**：
  - [需求规格说明书（REQUIREMENTS.md）](REQUIREMENTS.md)——功能、数据规则、交互、驻留与交付要求（唯一功能基线）
  - [UI 归档方案（design/archive/01-frontend-design-lithic-survey）](design/archive/01-frontend-design-lithic-survey/scene.html)——当前选定视觉方案「岩层测绘 / Lithic Survey」
  - [§13.2 先行技术验证报告](docs/verification-13-2.md)——含桌面嵌入 Acrylic 系统冲突实测、桌面带备选实现与复现命令

## 本地构建与验证

Rust 工具链位于工作区 `.toolchains/`（已在 `.gitignore` 中排除），通过脚本加载会话环境（不修改全局 PATH）：

```bash
source scripts/rust-env.sh
cargo build --manifest-path src-tauri/Cargo.toml
# 注意：Tauri 在编译期把 ui/ 内嵌进 exe（含 debug 构建），改动 ui/* 后必须重新 cargo build
```

当前 `%AppData%\Strata-Menu\config.json` 已将根目录指向工作区内的独立测试库 `demo-library/`（含多级目录、_常用 图标轨、失效快捷方式、自然排序与 4 级封顶样例），直接运行 `.toolchains/target/debug/strata-menu.exe` 即可查看效果；也可在设置抽屉中点击「更改目录…」或「默认模板」导入其它目录。

验收脚本（均在结束后关闭或恢复原状）：

```bash
# 自启动/关闭应用并跑 9 组真实目录与交互测试（无需预先启动应用）
node scripts/verify-library.mjs

# §13.2 窗口驻留 / 模式③ / 单实例 / Win+D / Acrylic 回归（需应用已带 9333 端口运行）
WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9333" ./.toolchains/target/debug/strata-menu.exe &
node scripts/verify-13-2.mjs
taskkill //IM strata-menu.exe //F
```
