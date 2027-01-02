use crate::shell;
use serde::Serialize;
use std::cmp::Ordering;
use std::collections::HashMap;
use std::path::{Path, PathBuf};

pub const MAX_DEPTH: u8 = 4;
pub const COMMON_DIR_NAME: &str = "_常用";
pub const RAIL_ORDER_KEY: &str = "_rail";
pub const ROOT_ORDER_KEY: &str = "_root";

const ATTR_HIDDEN: u32 = 0x2;
const ATTR_SYSTEM: u32 = 0x4;
const ATTR_REPARSE: u32 = 0x400;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FileItemDto {
    pub key: String,
    pub name: String,
    pub file_name: String,
    pub abs_path: String,
    pub rel_path: String,
    pub is_lnk: bool,
    pub ext: String,
    pub broken: bool,
    pub icon: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FolderNodeDto {
    pub key: String,
    pub name: String,
    pub rel_path: String,
    pub abs_path: String,
    pub depth: u8,
    pub item_count: usize,
    pub folders: Vec<FolderNodeDto>,
    pub files: Vec<FileItemDto>,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct LibraryDto {
    pub root_dir: String,
    pub root_exists: bool,
    pub scanned_at_ms: u64,
    pub total_items: usize,
    pub non_lnk_count: usize,
    pub lnk_count: usize,
    pub folder_count: usize,
    pub folder_icon: String,
    pub rail_files: Vec<FileItemDto>,
    pub folders: Vec<FolderNodeDto>,
    pub loose_files: Vec<FileItemDto>,
}

pub struct ScanOptions {
    pub root: PathBuf,
    pub icon_cache_dir: PathBuf,
    pub custom_order: HashMap<String, Vec<String>>,
    pub with_icons: bool,
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn is_ignored_entry(name: &str, meta: &std::fs::Metadata) -> bool {
    let lower = name.to_lowercase();
    if lower == "desktop.ini" || lower == "thumbs.db" {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        let attrs = meta.file_attributes();
        if attrs & (ATTR_HIDDEN | ATTR_SYSTEM | ATTR_REPARSE) != 0 {
            return true;
        }
    }
    false
}

fn read_filtered(dir: &Path) -> (Vec<(String, PathBuf)>, Vec<(String, PathBuf)>) {
    let mut dirs = Vec::new();
    let mut files = Vec::new();
    let Ok(rd) = std::fs::read_dir(dir) else { return (dirs, files) };
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        let Ok(meta) = std::fs::symlink_metadata(&path) else { continue };
        if is_ignored_entry(&name, &meta) {
            continue;
        }
        if meta.is_dir() {
            dirs.push((name, path));
        } else if meta.is_file() {
            files.push((name, path));
        }
    }
    (dirs, files)
}

pub fn natural_cmp(a: &str, b: &str) -> Ordering {
    let mut ia = a.chars().peekable();
    let mut ib = b.chars().peekable();
    loop {
        match (ia.peek().copied(), ib.peek().copied()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(ca), Some(cb)) => {
                if ca.is_ascii_digit() && cb.is_ascii_digit() {
                    let mut sa = String::new();
                    let mut sb = String::new();
                    while let Some(c) = ia.peek().copied() {
                        if c.is_ascii_digit() { sa.push(c); ia.next(); } else { break; }
                    }
                    while let Some(c) = ib.peek().copied() {
                        if c.is_ascii_digit() { sb.push(c); ib.next(); } else { break; }
                    }
                    let ta = sa.trim_start_matches('0');
                    let tb = sb.trim_start_matches('0');
                    let ord = ta.len().cmp(&tb.len()).then_with(|| ta.cmp(tb));
                    if ord != Ordering::Equal {
                        return ord;
                    }
                } else {
                    ia.next();
                    ib.next();
                    let la = ca.to_lowercase().to_string();
                    let lb = cb.to_lowercase().to_string();
                    let ord = la.cmp(&lb).then_with(|| ca.cmp(&cb));
                    if ord != Ordering::Equal {
                        return ord;
                    }
                }
            }
        }
    }
}

fn apply_custom_order<T, F>(items: &mut Vec<T>, order: Option<&Vec<String>>, key_of: F)
where
    F: Fn(&T) -> &str,
{
    let Some(order) = order else { return };
    if order.is_empty() { return }
    let mut pos_map: HashMap<&str, usize> = HashMap::with_capacity(order.len());
    for (idx, k) in order.iter().enumerate() {
        pos_map.entry(k.as_str()).or_insert(idx);
    }
    items.sort_by(|a, b| {
        let pa = pos_map.get(key_of(a));
        let pb = pos_map.get(key_of(b));
        match (pa, pb) {
            (Some(x), Some(y)) => x.cmp(y),
            (Some(_), None) => Ordering::Less,
            (None, Some(_)) => Ordering::Greater,
            (None, None) => natural_cmp(key_of(a), key_of(b)),
        }
    });
}

fn sort_folder_list(list: &mut Vec<FolderNodeDto>, custom: &HashMap<String, Vec<String>>, parent_key: &str) {
    list.sort_by(|a, b| natural_cmp(&a.name, &b.name));
    let lookup = custom.get(parent_key);
    apply_custom_order(list, lookup, |f| f.key.as_str());
}

fn sort_file_list(list: &mut Vec<FileItemDto>, custom: &HashMap<String, Vec<String>>, parent_key: &str) {
    list.sort_by(|a, b| natural_cmp(&a.name, &b.name).then_with(|| natural_cmp(&a.file_name, &b.file_name)));
    let lookup = custom.get(parent_key);
    apply_custom_order(list, lookup, |f| f.key.as_str());
}

fn build_file_item(name: &str, abs: &Path, rel_key: &str, opts: &ScanOptions) -> FileItemDto {
    let lower = name.to_lowercase();
    let is_lnk = lower.ends_with(".lnk");
    let display_name = if is_lnk { name[..name.len() - 4].to_string() } else { name.to_string() };
    let ext = Path::new(name)
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    let broken = is_lnk && shell::is_broken_lnk(abs);
    let icon = if opts.with_icons {
        shell::icon_data_url(abs, false, &opts.icon_cache_dir)
    } else {
        String::new()
    };
    FileItemDto {
        key: rel_key.to_string(),
        name: display_name,
        file_name: name.to_string(),
        abs_path: abs.to_string_lossy().into_owned(),
        rel_path: rel_key.to_string(),
        is_lnk,
        ext,
        broken,
        icon,
    }
}

fn build_folder(name: &str, abs: &Path, rel_key: &str, depth: u8, opts: &ScanOptions) -> FolderNodeDto {
    let (subdirs, subfiles) = read_filtered(abs);
    let mut files: Vec<FileItemDto> = subfiles
        .into_iter()
        .map(|(fname, fpath)| {
            let child_rel = format!("{rel_key}/{fname}");
            build_file_item(&fname, &fpath, &child_rel, opts)
        })
        .collect();

    let mut folders = Vec::new();
    if depth < MAX_DEPTH {
        for (dname, dpath) in subdirs {
            let child_rel = format!("{rel_key}/{dname}");
            folders.push(build_folder(&dname, &dpath, &child_rel, depth + 1, opts));
        }
        sort_folder_list(&mut folders, &opts.custom_order, rel_key);
    }
    sort_file_list(&mut files, &opts.custom_order, rel_key);

    FolderNodeDto {
        key: rel_key.to_string(),
        name: name.to_string(),
        rel_path: rel_key.to_string(),
        abs_path: abs.to_string_lossy().into_owned(),
        depth,
        item_count: folders.len() + files.len(),
        folders,
        files,
    }
}

pub fn scan_library(opts: &ScanOptions) -> LibraryDto {
    let root = &opts.root;
    let scanned_at_ms = now_ms();
    let mut dto = LibraryDto {
        root_dir: root.to_string_lossy().into_owned(),
        root_exists: root.is_dir(),
        scanned_at_ms,
        ..Default::default()
    };
    if !dto.root_exists {
        return dto;
    }

    let (root_dirs, root_files) = read_filtered(root);
    let mut folders = Vec::new();
    let mut rail = Vec::new();

    for (name, path) in root_dirs {
        if name == COMMON_DIR_NAME {
            let (_, common_files) = read_filtered(&path);
            for (fname, fpath) in common_files {
                let key = format!("{COMMON_DIR_NAME}/{fname}");
                rail.push(build_file_item(&fname, &fpath, &key, opts));
            }
        } else {
            folders.push(build_folder(&name, &path, &name, 1, opts));
        }
    }
    sort_folder_list(&mut folders, &opts.custom_order, ROOT_ORDER_KEY);
    let mut loose: Vec<FileItemDto> = root_files
        .into_iter()
        .map(|(fname, fpath)| build_file_item(&fname, &fpath, &fname, opts))
        .collect();
    sort_file_list(&mut loose, &opts.custom_order, ROOT_ORDER_KEY);
    sort_file_list(&mut rail, &opts.custom_order, RAIL_ORDER_KEY);

    if opts.with_icons {
        dto.folder_icon = shell::icon_data_url(root, true, &opts.icon_cache_dir);
    }

    let mut total = loose.len() + rail.len();
    let mut non_lnk = 0usize;
    let mut lnk = 0usize;
    let mut folder_count = folders.len();
    for f in &loose {
        if f.is_lnk { lnk += 1 } else { non_lnk += 1 }
    }
    for f in &rail {
        if f.is_lnk { lnk += 1 } else { non_lnk += 1 }
    }
    for fl in &folders {
        accumulate(fl, &mut total, &mut non_lnk, &mut lnk, &mut folder_count);
    }

    dto.total_items = total;
    dto.non_lnk_count = non_lnk;
    dto.lnk_count = lnk;
    dto.folder_count = folder_count;
    dto.rail_files = rail;
    dto.folders = folders;
    dto.loose_files = loose;
    dto
}

fn accumulate(f: &FolderNodeDto, total: &mut usize, non_lnk: &mut usize, lnk: &mut usize, folder_count: &mut usize) {
    *total += f.files.len();
    *folder_count += f.folders.len();
    for file in &f.files {
        if file.is_lnk { *lnk += 1 } else { *non_lnk += 1 }
    }
    for sub in &f.folders {
        accumulate(sub, total, non_lnk, lnk, folder_count);
    }
}

pub fn sort_library_in_place(dto: &mut LibraryDto, sort_mode: &str, custom_order: &HashMap<String, Vec<String>>) {
    let empty = HashMap::new();
    let order = if sort_mode == "name" { &empty } else { custom_order };
    sort_folder_list(&mut dto.folders, order, ROOT_ORDER_KEY);
    sort_file_list(&mut dto.loose_files, order, ROOT_ORDER_KEY);
    sort_file_list(&mut dto.rail_files, order, RAIL_ORDER_KEY);
    for f in &mut dto.folders {
        sort_node(f, order);
    }
}

fn sort_node(node: &mut FolderNodeDto, order: &HashMap<String, Vec<String>>) {
    sort_folder_list(&mut node.folders, order, &node.key.clone());
    sort_file_list(&mut node.files, order, &node.key.clone());
    for sub in &mut node.folders {
        sort_node(sub, order);
    }
}

pub fn default_documents_library() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .map(|p| PathBuf::from(p).join("Documents").join("快捷方式库"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn unique_test_root(label: &str) -> PathBuf {
        std::env::temp_dir().join(format!("strata-lib-test-{}-{label}", std::process::id()))
    }

    fn write_dummy(path: &Path, content: &[u8]) {
        if let Some(p) = path.parent() { fs::create_dir_all(p).unwrap(); }
        fs::write(path, content).unwrap();
    }

    #[test]
    fn depth_truncates_at_4_and_skips_level5_recursion() {
        let root = unique_test_root("depth");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        write_dummy(&root.join("A").join("f1.txt"), b"1");
        write_dummy(&root.join("A").join("B").join("f2.txt"), b"2");
        write_dummy(&root.join("A").join("B").join("C").join("f3.txt"), b"3");
        write_dummy(&root.join("A").join("B").join("C").join("D").join("f4.txt"), b"4");
        write_dummy(&root.join("A").join("B").join("C").join("D").join("E五级").join("deep.lnk"), b"bad");
        write_dummy(&root.join("A").join("B").join("C").join("D").join("E五级").join("secret.txt"), b"deep");

        let dto = scan_library(&ScanOptions {
            root: root.clone(),
            icon_cache_dir: root.join("cache_outside_test_subdir"),
            custom_order: HashMap::new(),
            with_icons: false,
        });

        assert_eq!(dto.folders.len(), 1);
        let a = &dto.folders[0];
        assert_eq!(a.depth, 1);
        assert_eq!(a.folders[0].depth, 2);
        let c = &a.folders[0].folders[0];
        assert_eq!(c.depth, 3);
        let d = &c.folders[0];
        assert_eq!(d.depth, 4);
        assert!(d.folders.is_empty(), "5th-level folder must not be present");
        assert_eq!(d.files.len(), 1);
        assert_eq!(d.files[0].name, "f4.txt");
        assert_eq!(d.item_count, 1);
        assert!(!serde_json::to_string(&dto).unwrap().contains("secret.txt"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn common_folder_ignores_subfolders_and_hidden_system_files() {
        let root = unique_test_root("common");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        write_dummy(&root.join("_常用").join("Notepad.lnk"), b"not-a-real-lnk");
        write_dummy(&root.join("_常用").join("sub").join("ignore.txt"), b"x");
        write_dummy(&root.join("desktop.ini"), b"x");
        write_dummy(&root.join("Thumbs.db"), b"x");
        write_dummy(&root.join("普通目录").join("notes.txt"), b"x");

        let hidden = root.join("hidden.lnk");
        write_dummy(&hidden, b"x");
        let st = std::process::Command::new("attrib").arg("+h").arg(&hidden).status();
        assert!(st.map(|s| s.success()).unwrap_or(false));

        let dto = scan_library(&ScanOptions {
            root: root.clone(),
            icon_cache_dir: std::env::temp_dir().join("strata-lib-test-cache"),
            custom_order: HashMap::new(),
            with_icons: false,
        });

        assert_eq!(dto.rail_files.len(), 1, "only direct file of _常用 should be in rail");
        assert_eq!(dto.rail_files[0].name, "Notepad");
        assert_eq!(dto.folders.len(), 1);
        assert_eq!(dto.folders[0].name, "普通目录");
        assert!(dto.loose_files.is_empty(), "desktop.ini/Thumbs.db/hidden filtered out");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn natural_sort_and_custom_order_behavior() {
        assert_eq!(natural_cmp("2", "10"), Ordering::Less);
        assert_eq!(natural_cmp("item2", "item10"), Ordering::Less);
        assert_eq!(natural_cmp("Alpha", "alpha"), Ordering::Less);

        let root = unique_test_root("sort");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        for n in ["10.txt", "2.txt", "1.txt"] {
            write_dummy(&root.join(n), b"x");
        }
        let mut custom = HashMap::new();
        custom.insert(ROOT_ORDER_KEY.to_string(), vec!["10.txt".to_string(), "1.txt".to_string()]);

        let dto = scan_library(&ScanOptions {
            root: root.clone(),
            icon_cache_dir: std::env::temp_dir().join("strata-lib-test-cache"),
            custom_order: custom,
            with_icons: false,
        });
        let names: Vec<&str> = dto.loose_files.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(names, vec!["10.txt", "1.txt", "2.txt"]);

        let _ = fs::remove_dir_all(&root);
    }
}
