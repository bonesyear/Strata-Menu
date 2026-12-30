# Strata-Menu

> 层阶 · 由文件夹层级驱动的 Windows 桌面快捷方式启动挂件

Strata-Menu 是一款运行在 Windows 10 / 11（x64）上的独立桌面启动挂件：将你整理在文件夹里的快捷方式按目录层级自动还原为层级化菜单（图标轨 + 1 级目录扁平列表 + 级联浮层卡），替代 Windows 11 过于扁平的开始菜单。

- **技术栈**：Rust + Tauri 2（WebView2 前端）
- **交付物命名**：绿色单文件版 `Strata.exe`，NSIS 安装包 `Strata_setup.exe`
- **配置目录**：标准模式下为 `%AppData%\Strata-Menu\`
- **当前阶段**：需求与 UI 设计确认阶段（尚未开始编码）
- **文档**：
  - [需求规格说明书（REQUIREMENTS.md）](REQUIREMENTS.md)——功能、数据规则、交互、驻留与交付要求
  - [UI 视觉设计规范（UI-DESIGN.md）](UI-DESIGN.md)——Kimi 左侧栏视觉风格、顶部品牌槽与底部搜索、级联浮层 `8px / 8px` 间距与对齐参数
