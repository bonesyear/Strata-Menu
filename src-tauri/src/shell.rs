use base64::{engine::general_purpose::STANDARD, Engine as _};
use image::{ImageFormat, RgbaImage};
use std::io::Cursor;
use std::path::Path;
use std::process::Command;
use windows::core::{Interface, PCWSTR};
use windows::Win32::Foundation::HWND as WHWND;
use windows::Win32::Storage::FileSystem::FILE_FLAGS_AND_ATTRIBUTES;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, IPersistFile,
    CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE, STGM_READ,
};
use windows::Win32::UI::Shell::{
    FileOpenDialog, ShellLink, ShellExecuteW, SHCreateItemFromParsingName, SHGetFileInfoW,
    SHGetStockIconInfo, FOS_FILEMUSTEXIST, FOS_FORCEFILESYSTEM, FOS_PICKFOLDERS, IFileOpenDialog,
    IShellItem, IShellItemImageFactory, IShellLinkW, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON,
    SHGFI_FLAGS, SHGFI_USEFILEATTRIBUTES, SHGSI_ICON, SHGSI_LARGEICON, SHSTOCKICONINFO,
    SIID_LINK, SIIGBF_BIGGERSIZEOK, SIIGBF_ICONONLY, SIGDN_FILESYSPATH,
};
use windows_sys::Win32::Graphics::Gdi::{
    CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDIBits, GetObjectW, SelectObject,
    BITMAP as WBitmap, BITMAPINFO as WBitmapInfo, BITMAPINFOHEADER as WBitmapInfoHeader, DIB_RGB_COLORS,
    HBITMAP,
};
use windows_sys::Win32::System::Registry::{
    RegCloseKey, RegDeleteValueW, RegOpenKeyExW, RegSetValueExW, HKEY, HKEY_CURRENT_USER, REG_SZ,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{DestroyIcon, DrawIconEx, HICON};

pub struct ComGuard {
    initialized: bool,
}

impl ComGuard {
    pub fn init_sta() -> Self {
        let hr = unsafe {
            CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE)
        };
        Self { initialized: hr.is_ok() }
    }
}

impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.initialized {
            unsafe { CoUninitialize() };
        }
    }
}

pub fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn pwstr_to_string(p: windows::core::PWSTR) -> String {
    unsafe {
        if p.0.is_null() {
            return String::new();
        }
        let mut len = 0usize;
        while *p.0.add(len) != 0 {
            len += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(p.0, len))
    }
}

pub fn resolve_lnk_target(lnk_path: &Path) -> Option<String> {
    unsafe {
        let link: IShellLinkW = CoCreateInstance(&ShellLink, None, CLSCTX_INPROC_SERVER).ok()?;
        let persist: IPersistFile = link.cast().ok()?;
        let w = wide(&lnk_path.to_string_lossy());
        persist.Load(PCWSTR(w.as_ptr()), STGM_READ).ok()?;
        let mut buf = [0u16; 1024];
        link.GetPath(&mut buf, std::ptr::null_mut(), 0).ok()?;
        let nul = buf.iter().position(|c| *c == 0).unwrap_or(buf.len());
        let s = String::from_utf16_lossy(&buf[..nul]);
        if s.trim().is_empty() { None } else { Some(expand_env(&s)) }
    }
}

fn expand_env(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        if let Some(end_rel) = rest[start + 1..].find('%') {
            let name = &rest[start + 1..start + 1 + end_rel];
            match std::env::var(name) {
                Ok(val) => {
                    out.push_str(&val);
                    rest = &rest[start + 2 + end_rel..];
                }
                Err(_) => {
                    out.push('%');
                    rest = &rest[start + 1..];
                }
            }
        } else {
            out.push_str(&rest[start..]);
            return out;
        }
    }
    out.push_str(rest);
    out
}

pub fn is_broken_lnk(lnk_path: &Path) -> bool {
    if let Some(target) = resolve_lnk_target(lnk_path) {
        let t = target.trim();
        let bytes = t.as_bytes();
        let looks_fs = (bytes.len() >= 3 && bytes[1] == b':' && (bytes[2] == b'\\' || bytes[2] == b'/'))
            || t.starts_with("\\\\");
        if looks_fs {
            return !Path::new(t).exists();
        }
        false
    } else {
        false
    }
}

fn fnv1a_hex(data: &[u8]) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in data {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{h:016x}")
}

fn rgba_to_png_bytes(rgba: Vec<u8>, w: u32, h: u32) -> Option<Vec<u8>> {
    let img = RgbaImage::from_raw(w, h, rgba)?;
    let mut out: Vec<u8> = Vec::new();
    image::DynamicImage::ImageRgba8(img).write_to(&mut Cursor::new(&mut out), ImageFormat::Png).ok()?;
    Some(out)
}

fn premul_bgra_to_rgba(bgra: &[u8]) -> Vec<u8> {
    let mut rgba = Vec::with_capacity(bgra.len());
    for p in bgra.chunks_exact(4) {
        let a = p[3] as u32;
        if a == 0 {
            rgba.extend_from_slice(&[0, 0, 0, 0]);
        } else if a == 255 {
            rgba.extend_from_slice(&[p[2], p[1], p[0], 255]);
        } else {
            let r = ((p[2] as u32 * 255 + a / 2) / a).min(255) as u8;
            let g = ((p[1] as u32 * 255 + a / 2) / a).min(255) as u8;
            let b = ((p[0] as u32 * 255 + a / 2) / a).min(255) as u8;
            rgba.extend_from_slice(&[r, g, b, a as u8]);
        }
    }
    rgba
}

unsafe fn read_hbitmap_bgra(hbm: HBITMAP) -> Option<(u32, u32, Vec<u8>)> {
    unsafe {
        let mut bm: WBitmap = std::mem::zeroed();
        if GetObjectW(hbm as _, std::mem::size_of::<WBitmap>() as i32, &mut bm as *mut WBitmap as *mut std::ffi::c_void) == 0 {
            return None;
        }
        let w = bm.bmWidth;
        let h = bm.bmHeight.abs();
        if w <= 0 || h <= 0 || w > 1024 || h > 1024 {
            return None;
        }
        let mut bmi = WBitmapInfo {
            bmiHeader: WBitmapInfoHeader {
                biSize: std::mem::size_of::<WBitmapInfoHeader>() as u32,
                biWidth: w,
                biHeight: -h,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: 0,
                biSizeImage: (w * h * 4) as u32,
                biXPelsPerMeter: 0,
                biYPelsPerMeter: 0,
                biClrUsed: 0,
                biClrImportant: 0,
            },
            bmiColors: [Default::default()],
        };
        let mut buf = vec![0u8; (w as usize) * (h as usize) * 4];
        let hdc = CreateCompatibleDC(std::ptr::null_mut());
        if hdc.is_null() {
            return None;
        }
        let got = GetDIBits(hdc, hbm, 0, h as u32, buf.as_mut_ptr() as *mut std::ffi::c_void, &mut bmi, DIB_RGB_COLORS);
        DeleteDC(hdc);
        if got == 0 {
            return None;
        }
        Some((w as u32, h as u32, buf))
    }
}

unsafe fn draw_hicon_bgra(hicon: HICON, w: i32, h: i32) -> Option<Vec<u8>> {
    unsafe {
        if hicon.is_null() || w <= 0 || h <= 0 {
            return None;
        }
        let hdc = CreateCompatibleDC(std::ptr::null_mut());
        if hdc.is_null() {
            return None;
        }
        let bmi = WBitmapInfo {
            bmiHeader: WBitmapInfoHeader {
                biSize: std::mem::size_of::<WBitmapInfoHeader>() as u32,
                biWidth: w,
                biHeight: -h,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: 0,
                biSizeImage: (w * h * 4) as u32,
                biXPelsPerMeter: 0,
                biYPelsPerMeter: 0,
                biClrUsed: 0,
                biClrImportant: 0,
            },
            bmiColors: [Default::default()],
        };
        let mut bits: *mut std::ffi::c_void = std::ptr::null_mut();
        let hbm: HBITMAP = CreateDIBSection(hdc, &bmi, 0, &mut bits, std::ptr::null_mut(), 0);
        if hbm.is_null() || bits.is_null() {
            if !hbm.is_null() { DeleteObject(hbm as _); }
            DeleteDC(hdc);
            return None;
        }
        let old = SelectObject(hdc, hbm as _);
        let len = (w * h * 4) as usize;
        let px = std::slice::from_raw_parts_mut(bits as *mut u8, len);
        px.fill(0);
        DrawIconEx(hdc, 0, 0, hicon, w, h, 0, std::ptr::null_mut(), 3);
        let raw = px.to_vec();
        SelectObject(hdc, old);
        DeleteObject(hbm as _);
        DeleteDC(hdc);
        Some(raw)
    }
}

fn composite_rgba_over(dst: &mut [u8], src: &[u8]) {
    for (d, s) in dst.chunks_exact_mut(4).zip(src.chunks_exact(4)) {
        let sa = s[3] as u32;
        if sa == 0 {
            continue;
        }
        if sa == 255 {
            d.copy_from_slice(s);
            continue;
        }
        let da = d[3] as u32;
        let oa = sa + (da * (255 - sa) + 127) / 255;
        if oa == 0 {
            continue;
        }
        for c in 0..3 {
            let v = s[c] as u32 * sa + (d[c] as u32 * da * (255 - sa) + 127) / 255;
            d[c] = (v / oa).min(255) as u8;
        }
        d[3] = oa as u8;
    }
}

fn shortcut_arrow_layer_64() -> &'static [u8] {
    static LAYER: std::sync::OnceLock<Vec<u8>> = std::sync::OnceLock::new();
    LAYER
        .get_or_init(|| unsafe {
            let mut sii: SHSTOCKICONINFO = std::mem::zeroed();
            sii.cbSize = std::mem::size_of::<SHSTOCKICONINFO>() as u32;
            if SHGetStockIconInfo(SIID_LINK, SHGSI_ICON | SHGSI_LARGEICON, &mut sii).is_err()
                || sii.hIcon.0.is_null()
            {
                return Vec::new();
            }
            let layer = draw_hicon_bgra(sii.hIcon.0 as HICON, 64, 64)
                .map(|raw| premul_bgra_to_rgba(&raw))
                .unwrap_or_default();
            DestroyIcon(sii.hIcon.0);
            layer
        })
        .as_slice()
}

fn has_shortcut_overlay(path: &Path) -> bool {
    path.extension()
        .map(|e| {
            let s = e.to_string_lossy();
            s.eq_ignore_ascii_case("lnk") || s.eq_ignore_ascii_case("url")
        })
        .unwrap_or(false)
}

fn shell_item_icon_png(path: &Path) -> Option<Vec<u8>> {
    unsafe {
        let w = wide(&path.to_string_lossy());
        let factory_res: windows::core::Result<IShellItemImageFactory> =
            SHCreateItemFromParsingName(PCWSTR(w.as_ptr()), None);
        if let Ok(factory) = factory_res {
            let flags = SIIGBF_ICONONLY | SIIGBF_BIGGERSIZEOK;
            let size = windows::Win32::Foundation::SIZE { cx: 64, cy: 64 };
            if let Ok(hbm) = factory.GetImage(size, flags) {
                if !hbm.0.is_null() {
                    let raw_bgra = read_hbitmap_bgra(hbm.0 as HBITMAP).map(|(_, _, bgra)| bgra);
                    DeleteObject(hbm.0 as HBITMAP as _);
                    if let Some(bgra) = raw_bgra {
                        let mut rgba = premul_bgra_to_rgba(&bgra);
                        if has_shortcut_overlay(path) {
                            let arrow = shortcut_arrow_layer_64();
                            if !arrow.is_empty() {
                                composite_rgba_over(&mut rgba, arrow);
                            }
                        }
                        if let Some(png) = rgba_to_png_bytes(rgba, 64, 64) {
                            return Some(png);
                        }
                    }
                }
            }
        }
        None
    }
}

fn hicon_to_png_bytes(hicon: HICON, w: i32, h: i32) -> Option<Vec<u8>> {
    if hicon.is_null() {
        return None;
    }
    let raw = unsafe { draw_hicon_bgra(hicon, w, h) };
    unsafe { DestroyIcon(hicon) };
    let raw = raw?;
    let (uw, uh) = (w as u32, h as u32);
    let has_alpha = raw.chunks_exact(4).any(|p| p[3] != 0);
    if has_alpha {
        rgba_to_png_bytes(premul_bgra_to_rgba(&raw), uw, uh)
    } else {
        let mut rgba = Vec::with_capacity(raw.len());
        for p in raw.chunks_exact(4) {
            let a = if p[0] == 0 && p[1] == 0 && p[2] == 0 { 0 } else { 255 };
            rgba.extend_from_slice(&[p[2], p[1], p[0], a]);
        }
        rgba_to_png_bytes(rgba, uw, uh)
    }
}

pub fn icon_data_url(path: &Path, is_dir: bool, cache_dir: &Path) -> String {
    static MEM: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, String>>> =
        std::sync::OnceLock::new();
    let mem = MEM.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));

    let mtime = std::fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let key_src = if is_dir { "__folder__v5".to_string() } else { format!("v5|{}|{}", path.to_string_lossy(), mtime) };
    let key = fnv1a_hex(key_src.as_bytes());

    if let Some(v) = mem.lock().ok().and_then(|m| m.get(&key).cloned()) {
        return v;
    }

    let _ = std::fs::create_dir_all(cache_dir);
    let cache_file = cache_dir.join(format!("{key}.png"));
    if let Ok(bytes) = std::fs::read(&cache_file) {
        let url = format!("data:image/png;base64,{}", STANDARD.encode(&bytes));
        if let Ok(mut m) = mem.lock() {
            if m.len() > 4096 { m.clear(); }
            m.insert(key, url.clone());
        }
        return url;
    }

    let url = shell_item_icon_png(path).or_else(|| unsafe {
            let w = wide(&path.to_string_lossy());
            let mut info: SHFILEINFOW = std::mem::zeroed();
            let mut flags = SHGFI_FLAGS(SHGFI_ICON.0 | SHGFI_LARGEICON.0);
            if !path.exists() { flags |= SHGFI_USEFILEATTRIBUTES; }
            let attr = if is_dir { FILE_FLAGS_AND_ATTRIBUTES(0x10) } else { FILE_FLAGS_AND_ATTRIBUTES(0) };
            SHGetFileInfoW(PCWSTR(w.as_ptr()), attr, Some(&mut info as *mut SHFILEINFOW), std::mem::size_of::<SHFILEINFOW>() as u32, flags);
            hicon_to_png_bytes(info.hIcon.0 as HICON, 32, 32)
        });

    match url {
        Some(bytes) => {
            let _ = std::fs::write(&cache_file, &bytes);
            let data_url = format!("data:image/png;base64,{}", STANDARD.encode(&bytes));
            if let Ok(mut m) = mem.lock() {
                if m.len() > 4096 { m.clear(); }
                m.insert(key, data_url.clone());
            }
            data_url
        }
        None => String::new(),
    }
}

fn shell_exec(hwnd_ptr: *mut std::ffi::c_void, verb: &str, target: &str) -> Result<(), String> {
    let verb_w = wide(verb);
    let file_w = wide(target);
    let hwnd = if hwnd_ptr.is_null() { None } else { Some(WHWND(hwnd_ptr)) };
    unsafe {
        let inst = ShellExecuteW(hwnd, PCWSTR(verb_w.as_ptr()), PCWSTR(file_w.as_ptr()), None, None, windows::Win32::UI::WindowsAndMessaging::SHOW_WINDOW_CMD(1));
        let code = inst.0 as isize;
        if code <= 32 {
            Err(format!("Shell 打开失败（代码 {code}）：{target}"))
        } else {
            Ok(())
        }
    }
}

pub fn launch_path(path: &str, run_as_admin: bool, hwnd_ptr: *mut std::ffi::c_void) -> Result<(), String> {
    if !Path::new(path).exists() {
        return Err("该文件已不存在，请手动刷新目录。".to_string());
    }
    shell_exec(hwnd_ptr, if run_as_admin { "runas" } else { "open" }, path)
}

pub fn reveal_in_explorer(path: &str) -> Result<(), String> {
    Command::new("explorer.exe")
        .arg(format!("/select,{path}"))
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("无法打开资源管理器：{e}"))
}

pub fn open_in_explorer(path: &str) -> Result<(), String> {
    if !Path::new(path).exists() {
        return Err("该文件夹已不存在，请手动刷新目录。".to_string());
    }
    Command::new("explorer.exe")
        .arg(path)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("无法打开资源管理器：{e}"))
}

pub fn open_system_entry(kind: &str) -> Result<(), String> {
    match kind {
        "pc" => shell_exec(std::ptr::null_mut(), "open", "::{20D04FE0-3AEA-1069-A2D8-08002B30309D}"),
        "control" => shell_exec(std::ptr::null_mut(), "open", "::{26EE0668-A00A-44D7-9371-BEB064C98683}"),
        "settings" => shell_exec(std::ptr::null_mut(), "open", "ms-settings:"),
        _ => Err("未知系统入口".into()),
    }
}

fn run_open_dialog(owner_hwnd: *mut std::ffi::c_void, initial_dir: Option<&str>, title: &str, ok_label: &str, folders: bool) -> Result<Option<String>, String> {
    unsafe {
        let dlg: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)
            .map_err(|e| format!("无法创建选择对话框：{e}"))?;
        let base = FOS_FORCEFILESYSTEM.0 | FOS_FILEMUSTEXIST.0 | if folders { FOS_PICKFOLDERS.0 } else { 0 };
        dlg.SetOptions(windows::Win32::UI::Shell::FILEOPENDIALOGOPTIONS(base))
            .map_err(|e| format!("设置对话框选项失败：{e}"))?;
        let title_w = wide(title);
        let _ = dlg.SetTitle(PCWSTR(title_w.as_ptr()));
        let ok_w = wide(ok_label);
        let _ = dlg.SetOkButtonLabel(PCWSTR(ok_w.as_ptr()));

        if let Some(init) = initial_dir {
            let dir_path = Path::new(init);
            let target_dir = if dir_path.is_dir() {
                Some(init.to_string())
            } else {
                dir_path.parent().map(|p| p.to_string_lossy().into_owned())
            };
            if let Some(td) = target_dir.filter(|s| !s.is_empty() && Path::new(s).exists()) {
                let iw = wide(&td);
                let item_res: windows::core::Result<IShellItem> = SHCreateItemFromParsingName(PCWSTR(iw.as_ptr()), None);
                if let Ok(item) = item_res {
                    let _ = dlg.SetFolder(&item);
                }
            }
        }

        let hwnd = if owner_hwnd.is_null() { None } else { Some(WHWND(owner_hwnd)) };
        match dlg.Show(hwnd) {
            Ok(()) => {
                let item = dlg.GetResult().map_err(|e| format!("读取所选路径失败：{e}"))?;
                let pw = item.GetDisplayName(SIGDN_FILESYSPATH).map_err(|e| format!("读取路径失败：{e}"))?;
                let s = pwstr_to_string(pw);
                CoTaskMemFree(Some(pw.0 as *const std::ffi::c_void));
                if s.is_empty() { Ok(None) } else { Ok(Some(s)) }
            }
            Err(e) => {
                if (e.code().0 as u32) == 0x800704C7 {
                    Ok(None)
                } else {
                    Err(format!("对话框关闭异常：{e}"))
                }
            }
        }
    }
}

pub fn pick_folder_dialog(owner_hwnd: *mut std::ffi::c_void, initial_dir: Option<&str>, title: &str) -> Result<Option<String>, String> {
    run_open_dialog(owner_hwnd, initial_dir, title, "选择此文件夹", true)
}

pub fn pick_file_dialog(owner_hwnd: *mut std::ffi::c_void, initial_dir: Option<&str>, title: &str) -> Result<Option<String>, String> {
    run_open_dialog(owner_hwnd, initial_dir, title, "打开", false)
}

pub fn set_autostart(enabled: bool) -> Result<(), String> {
    unsafe {
        let sub = wide("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
        let val_name = wide("Strata-Menu");
        let mut hk: HKEY = std::ptr::null_mut();
        let rc = RegOpenKeyExW(HKEY_CURRENT_USER, sub.as_ptr(), 0, windows_sys::Win32::System::Registry::KEY_SET_VALUE, &mut hk);
        if rc != 0 {
            return Err(format!("无法打开 Run 注册表项（错误 {rc}）"));
        }
        let res = if enabled {
            let exe = std::env::current_exe().map_err(|e| e.to_string())?;
            let quoted = format!("\"{}\"", exe.to_string_lossy());
            let data = wide(&quoted);
            let rc2 = RegSetValueExW(
                hk,
                val_name.as_ptr(),
                0,
                REG_SZ,
                data.as_ptr() as *const u8,
                (data.len() * 2) as u32,
            );
            if rc2 == 0 { Ok(()) } else { Err(format!("写入自启动项失败（错误 {rc2}）")) }
        } else {
            let rc2 = RegDeleteValueW(hk, val_name.as_ptr());
            if rc2 == 0 || rc2 == 2 { Ok(()) } else { Err(format!("删除自启动项失败（错误 {rc2}）")) }
        };
        RegCloseKey(hk);
        res
    }
}
