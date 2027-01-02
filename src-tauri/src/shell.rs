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
    FOS_FILEMUSTEXIST, FOS_FORCEFILESYSTEM, FOS_PICKFOLDERS, IFileOpenDialog, IShellItem,
    IShellLinkW, SHFILEINFOW, SHGFI_ICON, SHGFI_LARGEICON, SHGFI_FLAGS, SIGDN_FILESYSPATH,
};
use windows_sys::Win32::Graphics::Gdi::{
    CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, SelectObject,
    BITMAPINFO as WBitmapInfo, BITMAPINFOHEADER as WBitmapInfoHeader, HBITMAP,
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

fn hicon_to_png_bytes(hicon: HICON) -> Option<Vec<u8>> {
    if hicon.is_null() {
        return None;
    }
    unsafe {
        let hdc = CreateCompatibleDC(std::ptr::null_mut());
        if hdc.is_null() {
            DestroyIcon(hicon);
            return None;
        }
        let bmi = WBitmapInfo {
            bmiHeader: WBitmapInfoHeader {
                biSize: std::mem::size_of::<WBitmapInfoHeader>() as u32,
                biWidth: 32,
                biHeight: -32,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: 0,
                biSizeImage: 32 * 32 * 4,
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
            DestroyIcon(hicon);
            return None;
        }
        let old = SelectObject(hdc, hbm as _);
        let px = std::slice::from_raw_parts_mut(bits as *mut u8, 32 * 32 * 4);
        for p in px.chunks_exact_mut(4) {
            p[0] = 255; p[1] = 0; p[2] = 255; p[3] = 0;
        }
        DrawIconEx(hdc, 0, 0, hicon, 32, 32, 0, std::ptr::null_mut(), 3);
        let mut rgba = vec![0u8; 32 * 32 * 4];
        for (i, p) in px.chunks_exact(4).enumerate() {
            let o = i * 4;
            if p[0] == 255 && p[1] == 0 && p[2] == 255 {
                rgba[o] = 0; rgba[o + 1] = 0; rgba[o + 2] = 0; rgba[o + 3] = 0;
            } else {
                rgba[o] = p[2]; rgba[o + 1] = p[1]; rgba[o + 2] = p[0]; rgba[o + 3] = 255;
            }
        }
        SelectObject(hdc, old);
        DeleteObject(hbm as _);
        DeleteDC(hdc);
        DestroyIcon(hicon);

        let Some(img) = RgbaImage::from_raw(32, 32, rgba) else { return None };
        let mut out: Vec<u8> = Vec::new();
        image::DynamicImage::ImageRgba8(img).write_to(&mut Cursor::new(&mut out), ImageFormat::Png).ok()?;
        Some(out)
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
    let key_src = if is_dir { "__folder__".to_string() } else { format!("{}|{}", path.to_string_lossy(), mtime) };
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

    let url = unsafe {
        let w = wide(&path.to_string_lossy());
        let mut info: SHFILEINFOW = std::mem::zeroed();
        let flags = SHGFI_FLAGS(SHGFI_ICON.0 | SHGFI_LARGEICON.0);
        let attr = if is_dir { FILE_FLAGS_AND_ATTRIBUTES(0x10) } else { FILE_FLAGS_AND_ATTRIBUTES(0) };
        SHGetFileInfoW(PCWSTR(w.as_ptr()), attr, Some(&mut info as *mut SHFILEINFOW), std::mem::size_of::<SHFILEINFOW>() as u32, flags);
        hicon_to_png_bytes(info.hIcon.0 as HICON)
    };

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
