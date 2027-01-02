#![windows_subsystem = "windows"]

mod desktop;
mod library;
mod shell;

use library::{LibraryDto, ScanOptions};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::menu::{CheckMenuItem, MenuBuilder, MenuItem, MenuItemKind};
use tauri::tray::{MouseButton, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State, WebviewWindow, WindowEvent};
use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_SHOWNA};

struct AppState {
    mode: u8,
    hidden_by_user: bool,
    acrylic_enabled: bool,
    acrylic_alpha: u8,
    dark_theme: bool,
    panel_width: i32,
    left_offset: i32,
    target_monitor: i32,
    refresh_count: u32,
    pending_settings: bool,
    last_error: String,
    menu_ref: Option<tauri::menu::Menu<tauri::Wry>>,
    root_dir: Option<String>,
    sort_mode: String,
    custom_order: HashMap<String, Vec<String>>,
    brand_mode: String,
    banner_path: String,
    autostart: bool,
    scanning: bool,
    library: LibraryDto,
    flyout_open: bool,
    acrylic_flyout_suspended: bool,
    flyout_region: Vec<[i32; 4]>,
    backdrop_hwnds: Vec<isize>,
    backdrops_shown: bool,
    backdrop_card_targets: Vec<[i32; 4]>,
}

#[derive(Serialize, Deserialize)]
struct PersistedConfig {
    #[serde(default = "default_panel_width")]
    panel_width: i32,
    #[serde(default)]
    left_offset: i32,
    #[serde(default = "default_target_monitor")]
    target_monitor: i32,
    #[serde(default = "default_acrylic_alpha")]
    acrylic_alpha: u8,
    #[serde(default = "default_true")]
    acrylic_enabled: bool,
    #[serde(default)]
    dark_theme: bool,
    #[serde(default)]
    root_dir: Option<String>,
    #[serde(default = "default_sort_mode")]
    sort_mode: String,
    #[serde(default)]
    custom_order: HashMap<String, Vec<String>>,
    #[serde(default = "default_brand_mode")]
    brand_mode: String,
    #[serde(default)]
    banner_path: String,
    #[serde(default)]
    autostart: bool,
    #[serde(default = "default_mode")]
    mode: u8,
}

fn default_mode() -> u8 { 1 }
fn default_panel_width() -> i32 { 300 }
fn default_target_monitor() -> i32 { -1 }
fn default_acrylic_alpha() -> u8 { 170 }
fn default_true() -> bool { true }
fn default_sort_mode() -> String { "custom".to_string() }
fn default_brand_mode() -> String { "logo".to_string() }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StatusDto {
    mode: u8,
    hidden_by_user: bool,
    acrylic_enabled: bool,
    acrylic_alpha: u8,
    dark_theme: bool,
    panel_width: i32,
    left_offset: i32,
    target_monitor: i32,
    refresh_count: u32,
    pending_settings: bool,
    last_error: String,
    win_visible: bool,
    embedded_in_shell: bool,
    desktop_band_z: bool,
    parent_class: String,
    is_topmost_style: bool,
    win_rect: [i32; 4],
    work_area: [i32; 4],
    root_dir: Option<String>,
    sort_mode: String,
    brand_mode: String,
    banner_path: String,
    autostart: bool,
    scanning: bool,
    scanned_at_ms: u64,
}

type SharedState = Arc<Mutex<AppState>>;

fn app_data_dir() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            if dir.join("portable.txt").exists() {
                return dir.join("data");
            }
        }
    }
    std::env::var_os("APPDATA")
        .map(|p| PathBuf::from(p).join("Strata-Menu"))
        .unwrap_or_else(|| PathBuf::from("Strata-Menu-data"))
}

fn config_path() -> PathBuf {
    app_data_dir().join("config.json")
}

fn save_config(st: &AppState) {
    let path = config_path();
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let cfg = PersistedConfig {
        panel_width: st.panel_width,
        left_offset: st.left_offset,
        target_monitor: st.target_monitor,
        acrylic_alpha: st.acrylic_alpha,
        acrylic_enabled: st.acrylic_enabled,
        dark_theme: st.dark_theme,
        root_dir: st.root_dir.clone(),
        sort_mode: st.sort_mode.clone(),
        custom_order: st.custom_order.clone(),
        brand_mode: st.brand_mode.clone(),
        banner_path: st.banner_path.clone(),
        autostart: st.autostart,
        mode: st.mode,
    };
    if let Ok(json) = serde_json::to_string_pretty(&cfg) {
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, json).is_ok() {
            let _ = std::fs::rename(&tmp, &path);
        }
    }
}

fn load_config() -> Option<PersistedConfig> {
    let txt = std::fs::read_to_string(config_path()).ok()?;
    serde_json::from_str(&txt).ok()
}

fn apply_acrylic_internal(window: &WebviewWindow, enabled: bool, alpha: u8, dark: bool) -> Result<(), String> {
    desktop::apply_acrylic(desktop::hwnd_raw(window), enabled, alpha, dark)
}

fn sync_tray_checks(app: &AppHandle, mode: u8) {
    let st = app.state::<SharedState>();
    let g = st.lock().unwrap();
    if let Some(menu) = &g.menu_ref {
        for (id, checked) in [("mode2", mode == 2), ("mode3", mode == 3)] {
            if let Some(MenuItemKind::Check(item)) = menu.get(id) {
                let _ = item.set_checked(checked);
            }
        }
    }
}

fn apply_flyout_region_if_changed(hwnd: windows_sys::Win32::Foundation::HWND, app: &AppHandle, phys: &[[i32; 4]]) {
    let changed = {
        let st = app.state::<SharedState>();
        let mut g = st.lock().unwrap();
        if g.flyout_region.as_slice() == phys {
            false
        } else {
            g.flyout_region = phys.to_vec();
            true
        }
    };
    if changed {
        desktop::set_window_region_union(hwnd, phys);
    }
}

fn sync_acrylic_backdrops(
    app: &AppHandle,
    main_hwnd: windows_sys::Win32::Foundation::HWND,
    panel_rect: [i32; 4],
    card_targets: &[[i32; 4]],
    refresh: bool,
) {
    type Hwnd = windows_sys::Win32::Foundation::HWND;
    let (existing, was_shown, ac_alpha, ac_dark) = {
        let st = app.state::<SharedState>();
        let mut g = st.lock().unwrap();
        g.backdrop_card_targets = card_targets.to_vec();
        (
            g.backdrop_hwnds.clone(),
            g.backdrops_shown,
            g.acrylic_alpha,
            g.dark_theme,
        )
    };
    let mut targets = Vec::with_capacity(1 + card_targets.len());
    targets.push(panel_rect);
    targets.extend_from_slice(card_targets);

    let mut handles = existing;
    let pool_len_before = handles.len();
    while handles.len() < targets.len() {
        let bd = desktop::create_backdrop_window();
        if bd.is_null() {
            break;
        }
        desktop::set_round_corners(bd, handles.len() >= 1);
        handles.push(bd as isize);
    }

    for (i, rect) in targets.iter().enumerate() {
        let Some(&raw) = handles.get(i) else { continue };
        let bd = raw as Hwnd;
        if bd.is_null() {
            continue;
        }
        desktop::set_round_corners(bd, i >= 1);
        if !was_shown || refresh || i >= pool_len_before || !desktop::window_visible(bd) {
            let _ = desktop::apply_acrylic(bd, true, ac_alpha, ac_dark);
        }
        desktop::place_backdrop_below(main_hwnd, bd, rect[0], rect[1], rect[2].max(1), rect[3].max(1));
    }

    for raw in handles.iter().take(handles.len()).skip(targets.len()) {
        desktop::hide_backdrop_window(*raw as Hwnd);
    }

    let st = app.state::<SharedState>();
    let mut g = st.lock().unwrap();
    g.backdrop_hwnds = handles;
    g.backdrops_shown = true;
}

fn hide_acrylic_backdrop(app: &AppHandle) {
    let handles = {
        let st = app.state::<SharedState>();
        let mut g = st.lock().unwrap();
        if !g.backdrops_shown {
            return;
        }
        g.backdrops_shown = false;
        g.backdrop_hwnds.clone()
    };
    for raw in handles {
        desktop::hide_backdrop_window(raw as windows_sys::Win32::Foundation::HWND);
    }
}

fn close_flyouts_internal(app: &AppHandle) {
    let (was_suspended, ac_en, ac_alpha, ac_dark, panel_width, mode, target_monitor) = {
        let st = app.state::<SharedState>();
        let mut g = st.lock().unwrap();
        g.flyout_open = false;
        let was = g.acrylic_flyout_suspended;
        g.acrylic_flyout_suspended = false;
        (was, g.acrylic_enabled, g.acrylic_alpha, g.dark_theme, g.panel_width, g.mode, g.target_monitor)
    };
    if let Some(window) = app.get_webview_window("main") {
        let hwnd = desktop::hwnd_raw(&window);
        if mode != 3 {
            let scale = window.scale_factor().unwrap_or(1.0);
            let panel_pw = (panel_width as f64 * scale).round() as i32;
            let wr = desktop::window_rect(hwnd);
            let wa = desktop::work_area_for_target(hwnd, target_monitor);
            if wr[2] - wr[0] != panel_pw {
                desktop::set_window_rect_no_z(hwnd, wr[0], wr[1], panel_pw, wa[3] - wa[1]);
            }
        }
        apply_flyout_region_if_changed(hwnd, app, &[]);
        if was_suspended {
            let _ = desktop::apply_acrylic(hwnd, ac_en, ac_alpha, ac_dark);
        }
    }
    hide_acrylic_backdrop(app);
    let _ = app.emit("close-flyouts", ());
}

fn apply_mode_internal(app: &AppHandle, mode: u8) {
    let Some(window) = app.get_webview_window("main") else { return };
    close_flyouts_internal(app);
    let (offset, width, target_monitor) = {
        let st = app.state::<SharedState>();
        let mut g = st.lock().unwrap();
        g.mode = mode;
        save_config(&g);
        (g.left_offset, g.panel_width, g.target_monitor)
    };

    let hwnd = desktop::hwnd_raw(&window);
    let wa = desktop::work_area_for_target(hwnd, target_monitor);
    let scale = window.scale_factor().unwrap_or(1.0);
    let w = (width as f64 * scale).round() as i32;
    let x = wa[0] + (offset as f64 * scale).round() as i32;
    let y = wa[1];
    let h = wa[3] - wa[1];

    match mode {
        2 => {
            desktop::leave_desktop_layer(hwnd, x, y, w, h);
            let _ = window.set_size(PhysicalSize::new(w as u32, h as u32));
            let _ = window.set_position(PhysicalPosition::new(x, y));
            let _ = window.set_always_on_top(true);
            let _ = window.show();
            let _ = window.set_focus();
        }
        _ => {
            let _ = window.set_always_on_top(false);
            let host = desktop::find_desktop_host();
            desktop::enter_desktop_layer(hwnd, host, x, y, w, h);
        }
    }
    {
        let st = app.state::<SharedState>();
        let g = st.lock().unwrap();
        let _ = apply_acrylic_internal(&window, g.acrylic_enabled, g.acrylic_alpha, g.dark_theme);
    }
    sync_tray_checks(app, mode);
}

fn set_hidden_internal(app: &AppHandle, hidden: bool) {
    let Some(window) = app.get_webview_window("main") else { return };
    {
        let st = app.state::<SharedState>();
        let mut g = st.lock().unwrap();
        g.hidden_by_user = hidden;
    }
    let hwnd = desktop::hwnd_raw(&window);
    let mode = { app.state::<SharedState>().lock().unwrap().mode };
    if hidden {
        close_flyouts_internal(app);
        let _ = window.hide();
    } else if mode == 2 {
        let _ = window.show();
        let _ = window.set_focus();
    } else {
        apply_mode_internal(app, mode);
        unsafe { ShowWindow(hwnd, SW_SHOWNA) };
    }
}

fn toggle_hidden_internal(app: &AppHandle) {
    let hidden = { app.state::<SharedState>().lock().unwrap().hidden_by_user };
    set_hidden_internal(app, !hidden);
}

fn request_scan(app: &AppHandle) {
    let (root_opt, custom_order, sort_mode) = {
        let st = app.state::<SharedState>();
        let mut g = st.lock().unwrap();
        if g.scanning {
            return;
        }
        g.scanning = true;
        g.refresh_count = g.refresh_count.saturating_add(1);
        (g.root_dir.clone(), g.custom_order.clone(), g.sort_mode.clone())
    };
    let _ = app.emit("scan-started", ());

    let app_inner = app.clone();
    std::thread::spawn(move || {
        let _com = shell::ComGuard::init_sta();
        let root_str = root_opt.unwrap_or_default();
        let root = PathBuf::from(&root_str);
        let effective_order = if sort_mode == "name" { HashMap::new() } else { custom_order };
        let dto = if !root_str.trim().is_empty() && root.is_dir() {
            library::scan_library(&ScanOptions {
                root,
                icon_cache_dir: app_data_dir().join("icon-cache"),
                custom_order: effective_order,
                with_icons: true,
            })
        } else {
            LibraryDto {
                root_dir: root_str,
                root_exists: false,
                scanned_at_ms: library::now_ms(),
                ..Default::default()
            }
        };
        {
            let st = app_inner.state::<SharedState>();
            let mut g = st.lock().unwrap();
            g.library = dto.clone();
            g.scanning = false;
        }
        let _ = app_inner.emit("library-updated", dto);
    });
}

fn apply_root_dir(app: &AppHandle, path: &str) -> Result<(), String> {
    if !Path::new(path).is_dir() {
        return Err("所选路径不是一个存在的文件夹".to_string());
    }
    {
        let st = app.state::<SharedState>();
        let mut g = st.lock().unwrap();
        g.root_dir = Some(path.to_string());
        save_config(&g);
    }
    request_scan(app);
    Ok(())
}

fn request_open_settings(app: &AppHandle) {
    {
        let st = app.state::<SharedState>();
        st.lock().unwrap().pending_settings = true;
    }
    set_hidden_internal(app, false);
}

#[tauri::command]
fn get_status(window: WebviewWindow, state: State<'_, SharedState>) -> StatusDto {
    let mut g = state.lock().unwrap();
    let hwnd = desktop::hwnd_raw(&window);
    let (embedded, pcls) = desktop::is_embedded_in_shell(hwnd);
    let wr = desktop::window_rect(hwnd);
    let wa = desktop::work_area_for_window(hwnd);
    let topmost = unsafe {
        use windows_sys::Win32::UI::WindowsAndMessaging::{GetWindowLongPtrW, GWL_EXSTYLE, WS_EX_TOPMOST};
        (GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_TOPMOST) != 0
    };

    let out = StatusDto {
        mode: g.mode,
        hidden_by_user: g.hidden_by_user,
        acrylic_enabled: g.acrylic_enabled,
        acrylic_alpha: g.acrylic_alpha,
        dark_theme: g.dark_theme,
        panel_width: g.panel_width,
        left_offset: g.left_offset,
        target_monitor: g.target_monitor,
        refresh_count: g.refresh_count,
        pending_settings: g.pending_settings,
        last_error: g.last_error.clone(),
        win_visible: desktop::window_visible(hwnd),
        embedded_in_shell: embedded,
        desktop_band_z: desktop::is_above_desktop_host(hwnd, desktop::find_desktop_host()),
        parent_class: pcls,
        is_topmost_style: topmost,
        win_rect: wr,
        work_area: wa,
        root_dir: g.root_dir.clone(),
        sort_mode: g.sort_mode.clone(),
        brand_mode: g.brand_mode.clone(),
        banner_path: g.banner_path.clone(),
        autostart: g.autostart,
        scanning: g.scanning,
        scanned_at_ms: g.library.scanned_at_ms,
    };
    g.pending_settings = false;
    out
}

#[tauri::command]
fn get_library(state: State<'_, SharedState>) -> LibraryDto {
    state.lock().unwrap().library.clone()
}

#[tauri::command]
fn set_mode(app: AppHandle, mode: u8) {
    if !(1..=3).contains(&mode) {
        return;
    }
    set_hidden_internal(&app, false);
    apply_mode_internal(&app, mode);
    let st = app.state::<SharedState>();
    save_config(&st.lock().unwrap());
}

#[tauri::command]
fn set_visibility(app: AppHandle, visible: bool) {
    set_hidden_internal(&app, !visible);
}

#[tauri::command]
fn set_acrylic(app: AppHandle, enabled: bool, alpha: u8, dark: bool) {
    let Some(window) = app.get_webview_window("main") else { return };
    let (flyout_open, panel_w, target_m) = {
        let st = app.state::<SharedState>();
        let g = st.lock().unwrap();
        (g.flyout_open, g.panel_width, g.target_monitor)
    };
    let res = if flyout_open {
        let hwnd = desktop::hwnd_raw(&window);
        if enabled {
            let scale = window.scale_factor().unwrap_or(1.0);
            let panel_pw = (panel_w as f64 * scale).round() as i32;
            let wa = desktop::work_area_for_target(hwnd, target_m);
            let card_targets = {
                let st = app.state::<SharedState>();
                let mut g = st.lock().unwrap();
                g.acrylic_alpha = alpha;
                g.dark_theme = dark;
                g.backdrop_card_targets.clone()
            };
            let wr = desktop::window_rect(hwnd);
            let panel_rect = [wr[0], wr[1], panel_pw, (wa[3] - wa[1]).max(1)];
            sync_acrylic_backdrops(&app, hwnd, panel_rect, &card_targets, true);
            desktop::apply_acrylic(hwnd, false, alpha, dark)
        } else {
            desktop::apply_acrylic(hwnd, false, alpha, dark)
        }
    } else {
        apply_acrylic_internal(&window, enabled, alpha, dark)
    };
    if !enabled || !flyout_open {
        hide_acrylic_backdrop(&app);
    }
    let st = app.state::<SharedState>();
    let mut g = st.lock().unwrap();
    match res {
        Ok(()) => {
            g.acrylic_flyout_suspended = flyout_open && enabled;
            g.acrylic_enabled = enabled;
            g.acrylic_alpha = alpha;
            g.dark_theme = dark;
            g.last_error.clear();
        }
        Err(e) => {
            g.acrylic_enabled = false;
            g.last_error = format!("Acrylic failed, fallback applied: {e}");
        }
    }
    save_config(&g);
}

#[tauri::command]
fn set_metrics(app: AppHandle, width: i32, left_offset: i32, target_monitor: Option<i32>) {
    let mode = {
        let st = app.state::<SharedState>();
        let mut g = st.lock().unwrap();
        g.panel_width = width.clamp(240, 480);
        g.left_offset = left_offset.clamp(0, 6000);
        if let Some(tm) = target_monitor {
            g.target_monitor = tm.clamp(-1, 32);
        }
        save_config(&g);
        g.mode
    };
    apply_mode_internal(&app, mode);
}

#[tauri::command]
fn list_monitors() -> Vec<desktop::MonitorInfoDto> {
    desktop::list_monitors()
}

#[tauri::command]
fn read_image_data_url(path: String) -> Result<String, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    let meta = std::fs::metadata(&path).map_err(|_| "图片文件不存在或已被移动".to_string())?;
    if meta.len() > 12 * 1024 * 1024 {
        return Err("图片过大（超过 12MB）".into());
    }
    let bytes = std::fs::read(&path).map_err(|e| format!("读取图片失败：{e}"))?;
    let mime = match Path::new(&path).extension().map(|e| e.to_string_lossy().to_lowercase()).as_deref() {
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("bmp") => "image/bmp",
        _ => "image/png",
    };
    Ok(format!("data:{mime};base64,{}", STANDARD.encode(bytes)))
}

#[tauri::command]
fn refresh_dir(app: AppHandle) {
    request_scan(&app);
}

#[tauri::command]
fn set_root_dir(app: AppHandle, path: String) -> Result<(), String> {
    apply_root_dir(&app, &path)
}

#[tauri::command]
fn create_default_library(app: AppHandle) -> Result<String, String> {
    let dir = library::default_documents_library().ok_or_else(|| "无法定位系统「文档」目录".to_string())?;
    std::fs::create_dir_all(dir.join(library::COMMON_DIR_NAME)).map_err(|e| format!("创建默认快捷方式库失败：{e}"))?;
    let p = dir.to_string_lossy().into_owned();
    apply_root_dir(&app, &p)?;
    Ok(p)
}

#[tauri::command]
fn pick_root_folder(app: AppHandle, window: WebviewWindow) -> Result<Option<String>, String> {
    let hwnd = desktop::hwnd_raw(&window) as *mut std::ffi::c_void;
    let initial = { app.state::<SharedState>().lock().unwrap().root_dir.clone() };
    let picked = shell::pick_folder_dialog(hwnd, initial.as_deref(), "选择快捷方式根目录")?;
    if let Some(ref p) = picked {
        apply_root_dir(&app, p)?;
    }
    Ok(picked)
}

#[tauri::command]
fn pick_banner_image(window: WebviewWindow) -> Result<Option<String>, String> {
    let hwnd = desktop::hwnd_raw(&window) as *mut std::ffi::c_void;
    shell::pick_file_dialog(hwnd, None, "选择品牌 Banner 图片")
}

#[tauri::command]
fn set_brand(app: AppHandle, mode: String, banner_path: Option<String>) -> Result<(), String> {
    let valid = ["logo", "banner", "hidden"];
    if !valid.contains(&mode.as_str()) {
        return Err("无效的品牌展示模式".into());
    }
    let st = app.state::<SharedState>();
    let mut g = st.lock().unwrap();
    g.brand_mode = mode;
    if let Some(bp) = banner_path {
        g.banner_path = bp;
    }
    save_config(&g);
    Ok(())
}

#[tauri::command]
fn set_autostart_cmd(app: AppHandle, enabled: bool) -> Result<(), String> {
    shell::set_autostart(enabled)?;
    let st = app.state::<SharedState>();
    let mut g = st.lock().unwrap();
    g.autostart = enabled;
    save_config(&g);
    Ok(())
}

#[tauri::command]
fn set_sort_mode(app: AppHandle, mode: String) -> Result<LibraryDto, String> {
    if mode != "custom" && mode != "name" {
        return Err("无效排序模式".into());
    }
    let st = app.state::<SharedState>();
    let mut g = st.lock().unwrap();
    g.sort_mode = mode;
    let sm = g.sort_mode.clone();
    let co = g.custom_order.clone();
    library::sort_library_in_place(&mut g.library, &sm, &co);
    let out = g.library.clone();
    save_config(&g);
    Ok(out)
}

#[tauri::command]
fn save_custom_order(app: AppHandle, parent_key: String, keys: Vec<String>) -> LibraryDto {
    let st = app.state::<SharedState>();
    let mut g = st.lock().unwrap();
    g.custom_order.insert(parent_key, keys);
    let mode = g.sort_mode.clone();
    let co = g.custom_order.clone();
    library::sort_library_in_place(&mut g.library, &mode, &co);
    let out = g.library.clone();
    save_config(&g);
    out
}

#[tauri::command]
fn clear_manual_order(app: AppHandle) -> LibraryDto {
    let st = app.state::<SharedState>();
    let mut g = st.lock().unwrap();
    g.custom_order.clear();
    let mode = g.sort_mode.clone();
    let co = g.custom_order.clone();
    library::sort_library_in_place(&mut g.library, &mode, &co);
    let out = g.library.clone();
    save_config(&g);
    out
}

#[tauri::command]
async fn launch_item(path: String, run_as_admin: bool) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        shell::launch_path(&path, run_as_admin, std::ptr::null_mut())
    })
    .await
    .map_err(|e| format!("启动任务执行失败：{e}"))?
}

#[tauri::command]
fn open_location(path: String) -> Result<(), String> {
    shell::reveal_in_explorer(&path)
}

#[tauri::command]
fn open_folder(path: String) -> Result<(), String> {
    shell::open_in_explorer(&path)
}

#[tauri::command]
fn open_common_folder(state: State<'_, SharedState>) -> Result<(), String> {
    let root = state.lock().unwrap().root_dir.clone().unwrap_or_default();
    if root.is_empty() {
        return Err("尚未设置根目录".into());
    }
    let common = Path::new(&root).join(library::COMMON_DIR_NAME);
    if !common.exists() {
        std::fs::create_dir_all(&common).map_err(|e| format!("创建 _常用 文件夹失败：{e}"))?;
    }
    shell::open_in_explorer(&common.to_string_lossy())
}

#[tauri::command]
async fn open_system_entry(kind: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || shell::open_system_entry(&kind))
        .await
        .map_err(|e| format!("系统入口任务执行失败：{e}"))?
}

#[tauri::command]
fn sync_flyout_window(
    app: AppHandle,
    window: WebviewWindow,
    cards: Vec<Vec<f64>>,
    connectors: Option<Vec<Vec<f64>>>,
    defer_backdrops: Option<Vec<usize>>,
) {
    let connectors = connectors.unwrap_or_default();
    let hwnd = desktop::hwnd_raw(&window);
    let (panel_width, mode, target_monitor) = {
        let st = app.state::<SharedState>();
        let mut g = st.lock().unwrap();
        g.flyout_open = !cards.is_empty();
        if g.flyout_open == false {
            g.backdrop_card_targets.clear();
        }
        (g.panel_width, g.mode, g.target_monitor)
    };
    if mode == 3 {
        let wr0 = desktop::window_rect(hwnd);
        if wr0[2] - wr0[0] < 16 {
            apply_flyout_region_if_changed(hwnd, &app, &[]);
            return;
        }
    }
    let (ac_enabled, ac_alpha, ac_dark, do_suspend, do_restore) = {
        let st = app.state::<SharedState>();
        let mut g = st.lock().unwrap();
        let ds = !cards.is_empty() && g.acrylic_enabled && !g.acrylic_flyout_suspended;
        let dr = cards.is_empty() && g.acrylic_flyout_suspended;
        if ds { g.acrylic_flyout_suspended = true; }
        if dr { g.acrylic_flyout_suspended = false; }
        (g.acrylic_enabled, g.acrylic_alpha, g.dark_theme, ds, dr)
    };
    let wr = desktop::window_rect(hwnd);
    let wa = desktop::work_area_for_target(hwnd, target_monitor);
    let scale = window.scale_factor().unwrap_or(1.0);
    let panel_pw = (panel_width as f64 * scale).round() as i32;
    let h = wa[3] - wa[1];
    let max_win_w = (wa[2] - wr[0]).max(panel_pw);

    if cards.is_empty() {
        let cur_w = wr[2] - wr[0];
        if cur_w > 16 && cur_w != panel_pw {
            desktop::set_window_rect_no_z(hwnd, wr[0], wr[1], panel_pw, h);
        }
        apply_flyout_region_if_changed(hwnd, &app, &[]);
        if do_restore {
            let _ = desktop::apply_acrylic(hwnd, ac_enabled, ac_alpha, ac_dark);
        }
        hide_acrylic_backdrop(&app);
        let _ = app.emit("flyout-window-synced", ());
        return;
    }

    // Acrylic cards use DWM shadow on their backdrop HWNDs; only solid fallback cards need wide shadow margin.
    let pad_x = if ac_enabled { (4.0 * scale).round() as i32 } else { (10.0 * scale).round() as i32 };
    let pad_y = if ac_enabled { (4.0 * scale).round() as i32 } else { (14.0 * scale).round() as i32 };
    // Cards slide in from translateX(-16px) — keep that start area inside the main HWND region so it never clips.
    let slide_pad_x = if ac_enabled { (18.0 * scale).round() as i32 } else { 0 };
    let mut max_right_css = 0.0f64;
    let mut phys: Vec<[i32; 4]> = Vec::with_capacity(cards.len() + connectors.len() + 1);
    phys.push([0, 0, panel_pw, h]);
    for c in cards.iter().chain(connectors.iter()) {
        if c.len() < 4 {
            continue;
        }
        max_right_css = max_right_css.max(c[2]);
        let x0 = (c[0] * scale).floor() as i32 - pad_x - slide_pad_x;
        let y0 = (c[1] * scale).floor() as i32 - pad_y;
        let x1 = (c[2] * scale).ceil() as i32 + pad_x;
        let y1 = (c[3] * scale).ceil() as i32 + pad_y;
        phys.push([x0.max(0), y0.max(0), x1.min(max_win_w).max(0), y1.min(h).max(0)]);
    }
    let desired_w = (max_right_css * scale).ceil() as i32 + pad_x;
    let w = desired_w.clamp(panel_pw, max_win_w);
    for r in &mut phys {
        r[2] = r[2].min(w);
    }
    if ac_enabled {
        let mut card_targets: Vec<[i32; 4]> = Vec::with_capacity(cards.len());
        for c in &cards {
            if c.len() < 4 {
                continue;
            }
            let x = (wr[0] as f64 + c[0] * scale).round() as i32;
            let y = (wr[1] as f64 + c[1] * scale).round() as i32;
            let right = (wr[0] as f64 + c[2] * scale).round() as i32;
            let bottom = (wr[1] as f64 + c[3] * scale).round() as i32;
            card_targets.push([x, y, (right - x).max(1), (bottom - y).max(1)]);
        }
        let panel_rect = [wr[0], wr[1], panel_pw, h];
        sync_acrylic_backdrops(&app, hwnd, panel_rect, &card_targets, false);
        if let Some(indices) = &defer_backdrops {
            let handles = app.state::<SharedState>().lock().unwrap().backdrop_hwnds.clone();
            for &idx in indices {
                if let Some(&raw) = handles.get(idx + 1) {
                    desktop::hide_backdrop_window(raw as windows_sys::Win32::Foundation::HWND);
                }
            }
        }
        if do_suspend {
            let _ = desktop::apply_acrylic(hwnd, false, ac_alpha, ac_dark);
        }
    } else {
        hide_acrylic_backdrop(&app);
    }
    apply_flyout_region_if_changed(hwnd, &app, &phys);
    if wr[2] - wr[0] != w {
        desktop::set_window_rect_no_z(hwnd, wr[0], wr[1], w, h);
    }
}

#[tauri::command]
fn sync_backdrop_frames(app: AppHandle, window: WebviewWindow, frames: Vec<Vec<f64>>) {
    let hwnd = desktop::hwnd_raw(&window);
    if hwnd.is_null() {
        return;
    }
    let (handles, ac_enabled, backdrops_shown) = {
        let st = app.state::<SharedState>();
        let g = st.lock().unwrap();
        (g.backdrop_hwnds.clone(), g.acrylic_enabled, g.backdrops_shown)
    };
    if !ac_enabled || !backdrops_shown {
        return;
    }
    let scale = window.scale_factor().unwrap_or(1.0);
    let wr = desktop::window_rect(hwnd);
    for (i, f) in frames.iter().take(handles.len().saturating_sub(1)).enumerate() {
        if f.len() < 4 {
            continue;
        }
        let bd = handles[i + 1] as windows_sys::Win32::Foundation::HWND;
        if bd.is_null() {
            continue;
        }
        let sx = (wr[0] as f64 + f[0] * scale).round() as i32;
        let sy = (wr[1] as f64 + f[1] * scale).round() as i32;
        let sw = (f[2] * scale).round() as i32;
        let sh = (f[3] * scale).round() as i32;
        desktop::move_window_no_z(bd, sx, sy, sw, sh);
    }
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let item_toggle = MenuItem::with_id(app, "toggle", "唤出 / 隐藏", true, None::<&str>)?;
    let item_mode2 = CheckMenuItem::with_id(app, "mode2", "窗口置顶（模式②）", true, false, None::<&str>)?;
    let item_mode3 = CheckMenuItem::with_id(app, "mode3", "自动隐藏（模式③）", true, false, None::<&str>)?;
    let item_refresh = MenuItem::with_id(app, "refresh", "刷新目录", true, None::<&str>)?;
    let item_settings = MenuItem::with_id(app, "settings", "设置", true, None::<&str>)?;
    let item_quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;

    let menu = MenuBuilder::new(app)
        .item(&item_toggle)
        .item(&item_mode2)
        .item(&item_mode3)
        .item(&item_refresh)
        .item(&item_settings)
        .item(&item_quit)
        .build()?;

    app.state::<SharedState>().lock().unwrap().menu_ref = Some(menu.clone());
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/icon.png"))?;

    TrayIconBuilder::with_id("strata-tray")
        .icon(icon)
        .tooltip("Strata-Menu 层阶")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "toggle" => toggle_hidden_internal(app),
            "mode2" => {
                let cur = { app.state::<SharedState>().lock().unwrap().mode };
                set_hidden_internal(app, false);
                apply_mode_internal(app, if cur == 2 { 1 } else { 2 });
            }
            "mode3" => {
                let cur = { app.state::<SharedState>().lock().unwrap().mode };
                set_hidden_internal(app, false);
                apply_mode_internal(app, if cur == 3 { 1 } else { 3 });
            }
            "refresh" => request_scan(app),
            "settings" => request_open_settings(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::DoubleClick { button: MouseButton::Left, .. } = event {
                toggle_hidden_internal(tray.app_handle());
            }
        })
        .build(app)?;

    Ok(())
}

fn spawn_background_guard(app: AppHandle) {
    std::thread::spawn(move || {
        let mut expanded = true;
        let mut leave_since: Option<Instant> = None;
        let mut last_guard = Instant::now();

        loop {
            std::thread::sleep(Duration::from_millis(50));
            let snapshot = {
                let st = app.state::<SharedState>();
                let g = st.lock().unwrap();
                (g.mode, g.hidden_by_user, g.panel_width, g.left_offset, g.target_monitor)
            };
            let (mode, hidden, width, offset, target_monitor) = snapshot;

            if mode == 3 && !hidden {
                if let Some(window) = app.get_webview_window("main") {
                    let hwnd = desktop::hwnd_raw(&window);
                    let wr = desktop::window_rect(hwnd);
                    let wa = desktop::work_area_for_target(hwnd, target_monitor);
                    let scale = window.scale_factor().unwrap_or(1.0);
                    let pw = (width as f64 * scale).round() as i32;
                    let px = wa[0] + (offset as f64 * scale).round() as i32;
                    let py = wa[1];
                    let ph = wa[3] - wa[1];
                    let eff_right = if wr[2] - wr[0] > pw { wr[2] } else { px + pw };
                    let (cx, cy) = desktop::cursor_pos();
                    let inside = cx >= px && cx < eff_right && cy >= py && cy < py + ph;

                    if inside {
                        leave_since = None;
                        if !expanded {
                            expanded = true;
                            let app_inner = app.clone();
                            let _ = app.run_on_main_thread(move || {
                                if let Some(w) = app_inner.get_webview_window("main") {
                                    let h = desktop::hwnd_raw(&w);
                                    let host = desktop::find_desktop_host();
                                    let lwa = desktop::work_area_for_target(h, target_monitor);
                                    let s = w.scale_factor().unwrap_or(1.0);
                                    let lpw = (width as f64 * s).round() as i32;
                                    let px = lwa[0] + (offset as f64 * s).round() as i32;
                                    desktop::resize_in_desktop(h, host, px, lwa[1], lpw, lwa[3] - lwa[1]);
                                }
                            });
                        }
                    } else if expanded {
                        let t0 = *leave_since.get_or_insert_with(Instant::now);
                        if t0.elapsed() >= Duration::from_millis(600) {
                            expanded = false;
                            let app_inner = app.clone();
                            let _ = app.run_on_main_thread(move || {
                                close_flyouts_internal(&app_inner);
                                if let Some(w) = app_inner.get_webview_window("main") {
                                    let h = desktop::hwnd_raw(&w);
                                    desktop::set_window_region_union(h, &[]);
                                    let host = desktop::find_desktop_host();
                                    let lwa = desktop::work_area_for_target(h, target_monitor);
                                    let s = w.scale_factor().unwrap_or(1.0);
                                    let px = lwa[0] + (offset as f64 * s).round() as i32;
                                    desktop::resize_in_desktop(h, host, px, lwa[1], 8, lwa[3] - lwa[1]);
                                }
                            });
                        }
                    }
                }
            } else if !expanded {
                expanded = true;
                leave_since = None;
            }

            if last_guard.elapsed() >= Duration::from_millis(1000) {
                last_guard = Instant::now();
                if (mode == 1 || mode == 3) && !hidden {
                    let need_reembed = app.get_webview_window("main").map(|w| {
                        let h = desktop::hwnd_raw(&w);
                        let host = desktop::find_desktop_host();
                        !desktop::is_above_desktop_host(h, host)
                    }).unwrap_or(false);
                    if need_reembed {
                        let app2 = app.clone();
                        let _ = app.run_on_main_thread(move || {
                            if let Some(w) = app2.get_webview_window("main") {
                                let h = desktop::hwnd_raw(&w);
                                let host = desktop::find_desktop_host();
                                let lwa = desktop::work_area_for_target(h, target_monitor);
                                let r = desktop::window_rect(h);
                                let cw = if r[2] - r[0] > 20 { r[2] - r[0] } else { 8 };
                                let s = w.scale_factor().unwrap_or(1.0);
                                let px = lwa[0] + (offset as f64 * s).round() as i32;
                                desktop::enter_desktop_layer(h, host, px, lwa[1], cw, lwa[3] - lwa[1]);
                            }
                        });
                    }
                }
                let bd_snapshot = {
                    let st = app.state::<SharedState>();
                    let g = st.lock().unwrap();
                    if g.backdrops_shown { g.backdrop_hwnds.clone() } else { Vec::new() }
                };
                if !bd_snapshot.is_empty() {
                    let app_inner = app.clone();
                    let _ = app.run_on_main_thread(move || {
                        if let Some(w) = app_inner.get_webview_window("main") {
                            let mh = desktop::hwnd_raw(&w);
                            for raw in bd_snapshot {
                                desktop::keep_backdrop_below(mh, raw as windows_sys::Win32::Foundation::HWND);
                            }
                        }
                    });
                }
            }
        }
    });
}

fn main() {
    let persisted = load_config();
    let root_dir_init = persisted.as_ref().and_then(|c| c.root_dir.clone()).filter(|s| !s.trim().is_empty());
    let init_mode = persisted.as_ref().map(|c| c.mode).unwrap_or(1).clamp(1, 3);
    let init_state = AppState {
        mode: init_mode,
        hidden_by_user: false,
        acrylic_enabled: persisted.as_ref().map(|c| c.acrylic_enabled).unwrap_or(true),
        acrylic_alpha: persisted.as_ref().map(|c| c.acrylic_alpha).unwrap_or(170),
        dark_theme: persisted.as_ref().map(|c| c.dark_theme).unwrap_or(false),
        panel_width: persisted.as_ref().map(|c| c.panel_width).unwrap_or(300),
        left_offset: persisted.as_ref().map(|c| c.left_offset).unwrap_or(0),
        target_monitor: persisted.as_ref().map(|c| c.target_monitor).unwrap_or(-1),
        refresh_count: 0,
        pending_settings: false,
        last_error: String::new(),
        menu_ref: None,
        root_dir: root_dir_init,
        sort_mode: persisted.as_ref().map(|c| c.sort_mode.clone()).unwrap_or_else(default_sort_mode),
        custom_order: persisted.as_ref().map(|c| c.custom_order.clone()).unwrap_or_default(),
        brand_mode: persisted.as_ref().map(|c| c.brand_mode.clone()).unwrap_or_else(default_brand_mode),
        banner_path: persisted.as_ref().map(|c| c.banner_path.clone()).unwrap_or_default(),
        autostart: persisted.as_ref().map(|c| c.autostart).unwrap_or(false),
        scanning: false,
        library: LibraryDto::default(),
        flyout_open: false,
        acrylic_flyout_suspended: false,
        flyout_region: Vec::new(),
        backdrop_hwnds: Vec::new(),
        backdrops_shown: false,
        backdrop_card_targets: Vec::new(),
    };
    let shared: SharedState = Arc::new(Mutex::new(init_state));

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            set_hidden_internal(app, false);
        }))
        .manage(shared)
        .invoke_handler(tauri::generate_handler![
            get_status,
            get_library,
            set_mode,
            set_visibility,
            set_acrylic,
            set_metrics,
            list_monitors,
            read_image_data_url,
            refresh_dir,
            set_root_dir,
            create_default_library,
            pick_root_folder,
            pick_banner_image,
            set_brand,
            set_autostart_cmd,
            set_sort_mode,
            save_custom_order,
            clear_manual_order,
            launch_item,
            open_location,
            open_folder,
            open_common_folder,
            open_system_entry,
            sync_flyout_window,
            sync_backdrop_frames
        ])
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                set_hidden_internal(window.app_handle(), true);
            }
        })
        .setup(move |app| {
            build_tray(app.handle())?;
            let init_mode = app.state::<SharedState>().lock().unwrap().mode;
            apply_mode_internal(app.handle(), init_mode);
            if let Some(w) = app.get_webview_window("main") {
                let (en, alpha, dark) = {
                    let st = app.state::<SharedState>();
                    let g = st.lock().unwrap();
                    (g.acrylic_enabled, g.acrylic_alpha, g.dark_theme)
                };
                let res = apply_acrylic_internal(&w, en, alpha, dark);
                if let Err(e) = res {
                    let st = app.state::<SharedState>();
                    let mut g = st.lock().unwrap();
                    g.acrylic_enabled = false;
                    g.last_error = format!("Acrylic failed at startup: {e}");
                }
                unsafe { ShowWindow(desktop::hwnd_raw(&w), SW_SHOWNA) };
            }
            spawn_background_guard(app.handle().clone());
            request_scan(app.handle());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Strata-Menu");
}
