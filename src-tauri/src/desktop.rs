use std::ffi::c_void;
use windows_sys::core::BOOL;
use windows_sys::Win32::Foundation::{HWND, LPARAM, POINT, RECT};
use windows_sys::Win32::Graphics::Gdi::{
    CombineRgn, CreateRectRgn, DeleteObject, EnumDisplayMonitors, GetMonitorInfoW, MonitorFromPoint,
    MonitorFromWindow, RedrawWindow, SetWindowRgn, HMONITOR, MONITOR_DEFAULTTOPRIMARY, MONITORINFO, RDW_INVALIDATE,
    RGN_OR,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, EnumWindows, FindWindowExW, FindWindowW, GetClassNameW, GetCursorPos,
    GetParent, MONITORINFOF_PRIMARY, GetWindow, GetWindowLongPtrW, GetWindowRect, IsWindow, IsWindowVisible,
    RegisterClassW, SetParent, SetWindowLongPtrW, SetWindowPos, ShowWindow, SystemParametersInfoW, CS_HREDRAW, CS_VREDRAW,
    GWL_EXSTYLE, GWL_STYLE, GW_HWNDPREV, HWND_TOP, SPI_GETWORKAREA, SW_HIDE, SW_SHOWNA, SWP_FRAMECHANGED, SWP_NOACTIVATE,
    SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SWP_SHOWWINDOW, WNDCLASSW, WS_CHILD, WS_EX_APPWINDOW,
    WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_POPUP,
};

pub fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

pub fn hwnd_raw(window: &tauri::WebviewWindow) -> HWND {
    match window.hwnd() {
        Ok(h) => h.0 as HWND,
        Err(_) => std::ptr::null_mut(),
    }
}

pub fn class_name(hwnd: HWND) -> String {
    unsafe {
        let mut buf = [0u16; 128];
        let len = GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32);
        if len <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..len as usize])
    }
}

unsafe extern "system" fn enum_desktop_host_cb(top: HWND, lparam: LPARAM) -> BOOL {
    let out = &mut *(lparam as *mut HWND);
    let cls = class_name(top);
    if cls == "Progman" || cls == "WorkerW" {
        let def_view = FindWindowExW(top, std::ptr::null_mut(), wide("SHELLDLL_DefView").as_ptr(), std::ptr::null());
        if !def_view.is_null() {
            *out = top;
            return 0;
        }
    }
    1
}

pub fn find_desktop_host() -> HWND {
    unsafe {
        let progman = FindWindowW(wide("Progman").as_ptr(), std::ptr::null());
        if progman.is_null() {
            return std::ptr::null_mut();
        }

        let mut host: HWND = std::ptr::null_mut();
        EnumWindows(Some(enum_desktop_host_cb), &mut host as *mut HWND as LPARAM);

        if host.is_null() {
            // SHELLDLL_DefView may sit directly under Progman, or its parent may be a WorkerW.
            let def_view = FindWindowExW(progman, std::ptr::null_mut(), wide("SHELLDLL_DefView").as_ptr(), std::ptr::null());
            if !def_view.is_null() {
                let p = GetParent(def_view);
                host = if p.is_null() { progman } else { p };
            } else {
                host = progman;
            }
        }
        host
    }
}

pub fn work_area_for_window(hwnd: HWND) -> [i32; 4] {
    unsafe {
        let hmon = if hwnd.is_null() {
            MonitorFromPoint(POINT { x: 0, y: 0 }, MONITOR_DEFAULTTOPRIMARY)
        } else {
            MonitorFromWindow(hwnd, MONITOR_DEFAULTTOPRIMARY)
        };
        let mut mi = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            rcMonitor: RECT { left: 0, top: 0, right: 0, bottom: 0 },
            rcWork: RECT { left: 0, top: 0, right: 0, bottom: 0 },
            dwFlags: 0,
        };
        if GetMonitorInfoW(hmon, &mut mi as *mut MONITORINFO) != 0 {
            return [mi.rcWork.left, mi.rcWork.top, mi.rcWork.right, mi.rcWork.bottom];
        }
        let mut rc = RECT { left: 0, top: 0, right: 1280, bottom: 720 };
        SystemParametersInfoW(SPI_GETWORKAREA, 0, &mut rc as *mut RECT as *mut c_void, 0);
        [rc.left, rc.top, rc.right, rc.bottom]
    }
}

#[derive(serde::Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MonitorInfoDto {
    pub index: usize,
    pub label: String,
    pub primary: bool,
    pub work_area: [i32; 4],
}

unsafe extern "system" fn enum_monitors_cb(hmon: HMONITOR, _hdc: *mut std::ffi::c_void, _rc: *mut RECT, lparam: LPARAM) -> BOOL {
    let list = &mut *(lparam as *mut Vec<[i32; 4]>);
    let mut mi = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        rcMonitor: RECT { left: 0, top: 0, right: 0, bottom: 0 },
        rcWork: RECT { left: 0, top: 0, right: 0, bottom: 0 },
        dwFlags: 0,
    };
    if GetMonitorInfoW(hmon, &mut mi as *mut MONITORINFO) != 0 {
        list.push([mi.rcWork.left, mi.rcWork.top, mi.rcWork.right, mi.rcWork.bottom]);
    }
    1
}

pub fn monitor_work_areas() -> Vec<[i32; 4]> {
    let mut raw: Vec<[i32; 4]> = Vec::new();
    unsafe { EnumDisplayMonitors(std::ptr::null_mut(), std::ptr::null(), Some(enum_monitors_cb), &mut raw as *mut Vec<[i32; 4]> as LPARAM); }
    let mut prim = Vec::new();
    let mut rest = Vec::new();
    for wa in raw {
        unsafe {
            let hmon = MonitorFromPoint(POINT { x: wa[0] + 4, y: wa[1] + 4 }, MONITOR_DEFAULTTOPRIMARY);
            let mut mi: MONITORINFO = std::mem::zeroed();
            mi.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
            if GetMonitorInfoW(hmon, &mut mi) != 0 && mi.dwFlags & MONITORINFOF_PRIMARY != 0 {
                prim.push(wa);
                continue;
            }
        }
        rest.push(wa);
    }
    rest.sort_by_key(|wa| (wa[0], wa[1]));
    prim.extend(rest);
    prim
}

pub fn list_monitors() -> Vec<MonitorInfoDto> {
    monitor_work_areas().into_iter().enumerate().map(|(i, wa)| MonitorInfoDto {
        index: i,
        label: format!("显示器 {}（{}×{}）", i + 1, wa[2] - wa[0], wa[3] - wa[1]),
        primary: i == 0,
        work_area: wa,
    }).collect()
}

pub fn work_area_for_target(hwnd: HWND, target_monitor: i32) -> [i32; 4] {
    let areas = monitor_work_areas();
    if target_monitor >= 0 {
        if let Some(wa) = areas.get(target_monitor as usize) {
            return *wa;
        }
    }
    if !areas.is_empty() {
        return areas[0];
    }
    work_area_for_window(hwnd)
}

pub fn enter_desktop_layer(hwnd: HWND, host: HWND, x: i32, y: i32, w: i32, h: i32) {
    unsafe {
        if hwnd.is_null() || host.is_null() {
            return;
        }
        let style = GetWindowLongPtrW(hwnd, GWL_STYLE) as u32;
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
        let target_style = (style & !WS_CHILD) | WS_POPUP;
        let target_ex = (ex & !WS_EX_APPWINDOW) | WS_EX_TOOLWINDOW;
        let style_changed = style != target_style || ex != target_ex;

        if style & WS_CHILD != 0 {
            SetParent(hwnd, std::ptr::null_mut());
        }
        if style != target_style {
            SetWindowLongPtrW(hwnd, GWL_STYLE, target_style as isize);
        }
        if ex != target_ex {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, target_ex as isize);
        }

        let flags = if style_changed {
            SWP_FRAMECHANGED | SWP_NOACTIVATE | SWP_SHOWWINDOW
        } else {
            SWP_NOACTIVATE | SWP_SHOWWINDOW
        };
        pin_above_host(hwnd, host, x, y, w, h, flags);
        if IsWindowVisible(hwnd) == 0 {
            ShowWindow(hwnd, SW_SHOWNA);
        }
    }
}

fn pin_above_host(hwnd: HWND, host: HWND, x: i32, y: i32, w: i32, h: i32, flags: u32) {
    unsafe {
        let mut anchor = GetWindow(host, GW_HWNDPREV);
        while !anchor.is_null() && anchor == hwnd {
            anchor = GetWindow(anchor, GW_HWNDPREV);
        }
        if anchor.is_null() {
            anchor = HWND_TOP;
        }
        SetWindowPos(hwnd, anchor, x, y, w, h, flags);
    }
}

pub fn leave_desktop_layer(hwnd: HWND, x: i32, y: i32, w: i32, h: i32) {
    unsafe {
        if hwnd.is_null() {
            return;
        }
        SetParent(hwnd, std::ptr::null_mut());
        let style = GetWindowLongPtrW(hwnd, GWL_STYLE) as u32;
        SetWindowLongPtrW(hwnd, GWL_STYLE, ((style & !WS_CHILD) | WS_POPUP) as isize);
        SetWindowPos(hwnd, HWND_TOP, x, y, w, h, SWP_FRAMECHANGED | SWP_SHOWWINDOW);
    }
}

pub fn resize_in_desktop(hwnd: HWND, host: HWND, screen_x: i32, screen_y: i32, w: i32, h: i32) {
    unsafe {
        if is_above_desktop_host(hwnd, host) {
            SetWindowPos(hwnd, std::ptr::null_mut(), screen_x, screen_y, w, h, SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_NOZORDER);
        } else {
            pin_above_host(hwnd, host, screen_x, screen_y, w, h, SWP_NOACTIVATE | SWP_SHOWWINDOW);
        }
    }
}

pub fn is_above_desktop_host(hwnd: HWND, host: HWND) -> bool {
    unsafe {
        if hwnd.is_null() || host.is_null() {
            return false;
        }
        let mut cur = host;
        for _ in 0..4096 {
            if cur.is_null() {
                return false;
            }
            if cur == hwnd {
                return true;
            }
            cur = GetWindow(cur, GW_HWNDPREV);
        }
        false
    }
}

pub fn is_embedded_in_shell(hwnd: HWND) -> (bool, String) {
    unsafe {
        if hwnd.is_null() || IsWindow(hwnd) == 0 {
            return (false, String::from("invalid"));
        }
        let style = GetWindowLongPtrW(hwnd, GWL_STYLE) as u32;
        if style & WS_CHILD == 0 {
            return (false, class_name(GetParent(hwnd)));
        }
        let p = GetParent(hwnd);
        (true, class_name(p))
    }
}

pub fn window_rect(hwnd: HWND) -> [i32; 4] {
    unsafe {
        let mut r = RECT { left: 0, top: 0, right: 0, bottom: 0 };
        if IsWindow(hwnd) != 0 {
            GetWindowRect(hwnd, &mut r);
        }
        [r.left, r.top, r.right, r.bottom]
    }
}

pub fn window_visible(hwnd: HWND) -> bool {
    unsafe { !hwnd.is_null() && IsWindowVisible(hwnd) != 0 }
}

pub fn cursor_pos() -> (i32, i32) {
    unsafe {
        let mut p = POINT { x: 0, y: 0 };
        GetCursorPos(&mut p);
        (p.x, p.y)
    }
}

pub fn set_window_rect_no_z(hwnd: HWND, x: i32, y: i32, w: i32, h: i32) {
    unsafe {
        if hwnd.is_null() {
            return;
        }
        SetWindowPos(hwnd, std::ptr::null_mut(), x, y, w, h, SWP_NOZORDER | SWP_NOACTIVATE | SWP_SHOWWINDOW);
    }
}

pub fn set_window_region_union(hwnd: HWND, rects: &[[i32; 4]]) {
    unsafe {
        if hwnd.is_null() {
            return;
        }
        if rects.is_empty() {
            SetWindowRgn(hwnd, std::ptr::null_mut(), 1);
            return;
        }
        let full = CreateRectRgn(0, 0, 0, 0);
        if full.is_null() {
            return;
        }
        for r in rects {
            let rr = CreateRectRgn(r[0], r[1], r[2], r[3]);
            if !rr.is_null() {
                CombineRgn(full, full, rr, RGN_OR);
                DeleteObject(rr as _);
            }
        }
        if SetWindowRgn(hwnd, full, 1) == 0 {
            DeleteObject(full as _);
        }
    }
}

#[repr(C)]
struct AccentPolicy {
    accent_state: u32,
    accent_flags: u32,
    gradient_color: u32,
    animation_id: u32,
}

#[repr(C)]
struct WindowCompositionAttribData {
    attrib: u32,
    data: *mut AccentPolicy,
    size_of_data: usize,
}

type SetWindowCompositionAttributeFn = unsafe extern "system" fn(HWND, *mut WindowCompositionAttribData) -> BOOL;

fn set_window_composition_attribute_fn() -> Option<SetWindowCompositionAttributeFn> {
    unsafe {
        use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleA, GetProcAddress};
        let module = GetModuleHandleA(b"user32.dll\0".as_ptr());
        if module.is_null() {
            return None;
        }
        let proc = GetProcAddress(module, b"SetWindowCompositionAttribute\0".as_ptr());
        proc.map(|p| std::mem::transmute::<_, SetWindowCompositionAttributeFn>(p))
    }
}

pub fn refresh_acrylic_frame(hwnd: HWND) {
    unsafe {
        SetWindowPos(
            hwnd,
            std::ptr::null_mut(),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED,
        );
        RedrawWindow(hwnd, std::ptr::null(), std::ptr::null_mut(), RDW_INVALIDATE);
    }
}

pub fn apply_acrylic(hwnd: HWND, enabled: bool, alpha: u8, dark: bool) -> Result<(), String> {
    unsafe {
        let Some(setter) = set_window_composition_attribute_fn() else {
            return Err("SetWindowCompositionAttribute unavailable".into());
        };
        let (r, g, b) = if dark { (19u8, 26u8, 36u8) } else { (238u8, 241u8, 246u8) };
        let abgr = ((alpha as u32) << 24) | ((b as u32) << 16) | ((g as u32) << 8) | (r as u32);
        let mut accent = AccentPolicy {
            accent_state: if enabled { 4 } else { 0 },
            accent_flags: 0,
            gradient_color: if enabled { abgr } else { 0 },
            animation_id: 0,
        };
        let mut data = WindowCompositionAttribData {
            attrib: 19,
            data: &mut accent,
            size_of_data: std::mem::size_of::<AccentPolicy>(),
        };
        if setter(hwnd, &mut data) != 0 {
            if enabled {
                refresh_acrylic_frame(hwnd);
            }
            Ok(())
        } else {
            Err("SetWindowCompositionAttribute returned FALSE".into())
        }
    }
}

fn ensure_backdrop_class() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| unsafe {
        let hinst = windows_sys::Win32::System::LibraryLoader::GetModuleHandleW(std::ptr::null());
        let cls = wide("StrataMenuAcrylicBackdrop");
        let wc = WNDCLASSW {
            style: CS_HREDRAW | CS_VREDRAW,
            lpfnWndProc: Some(DefWindowProcW),
            hInstance: hinst,
            lpszClassName: cls.as_ptr(),
            hbrBackground: std::ptr::null_mut(),
            ..std::mem::zeroed()
        };
        RegisterClassW(&wc);
    });
}

#[repr(C)]
struct Margins {
    left: i32,
    right: i32,
    top: i32,
    bottom: i32,
}

#[link(name = "dwmapi")]
unsafe extern "system" {
    fn DwmSetWindowAttribute(hwnd: HWND, dwattribute: u32, pvattribute: *const c_void, cbattribute: u32) -> i32;
    fn DwmExtendFrameIntoClientArea(hwnd: HWND, pMarInset: *const Margins) -> i32;
}

fn extend_frame(hwnd: HWND) {
    unsafe {
        let m = Margins { left: -1, right: -1, top: -1, bottom: -1 };
        DwmExtendFrameIntoClientArea(hwnd, &m);
    }
}

pub fn clear_dwm_border(hwnd: HWND) {
    if hwnd.is_null() {
        return;
    }
    const DWMWA_BORDER_COLOR: u32 = 34;
    const DWMWA_COLOR_NONE: u32 = 0xFFFFFFFE;
    unsafe {
        DwmSetWindowAttribute(hwnd, DWMWA_BORDER_COLOR, &DWMWA_COLOR_NONE as *const u32 as *const c_void, 4);
    }
}

pub fn set_round_corners(hwnd: HWND, round: bool) {
    if hwnd.is_null() {
        return;
    }
    let pref: u32 = if round { 2 } else { 1 };
    unsafe {
        DwmSetWindowAttribute(hwnd, 33, &pref as *const u32 as *const c_void, 4);
    }
}

pub fn create_backdrop_window() -> HWND {
    ensure_backdrop_class();
    let cls = wide("StrataMenuAcrylicBackdrop");
    let hinst = unsafe { windows_sys::Win32::System::LibraryLoader::GetModuleHandleW(std::ptr::null()) };
    let hwnd = unsafe {
        CreateWindowExW(
            WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            cls.as_ptr(),
            std::ptr::null(),
            WS_POPUP,
            0,
            0,
            0,
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            hinst,
            std::ptr::null_mut(),
        )
    };
    if !hwnd.is_null() {
        extend_frame(hwnd);
        clear_dwm_border(hwnd);
    }
    hwnd
}

pub fn move_window_no_z(hwnd: HWND, x: i32, y: i32, w: i32, h: i32) {
    if hwnd.is_null() {
        return;
    }
    unsafe {
        SetWindowPos(hwnd, std::ptr::null_mut(), x, y, w.max(1), h.max(1), SWP_NOZORDER | SWP_NOACTIVATE | SWP_SHOWWINDOW);
    }
}

pub fn place_backdrop_below(main: HWND, bd: HWND, x: i32, y: i32, w: i32, h: i32) {
    unsafe {
        SetWindowPos(bd, main, x, y, w, h, SWP_NOACTIVATE | SWP_SHOWWINDOW);
    }
}

pub fn keep_backdrop_below(main: HWND, bd: HWND) {
    unsafe {
        if bd.is_null() || IsWindowVisible(bd) == 0 {
            return;
        }
        SetWindowPos(bd, main, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
    }
}

pub fn hide_backdrop_window(bd: HWND) {
    if !bd.is_null() {
        unsafe {
            if IsWindowVisible(bd) != 0 {
                ShowWindow(bd, SW_HIDE);
            }
        }
    }
}
