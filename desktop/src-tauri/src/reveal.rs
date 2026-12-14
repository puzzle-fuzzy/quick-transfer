//! File-manager operations use paths as native objects, never shell command text.

use std::path::PathBuf;

/// Reveal an existing item, or open an existing directory in the file manager.
/// `select = false` deliberately cannot launch a received executable/document.
pub fn open(path: PathBuf, select: bool) -> Result<(), String> {
    let path = std::path::absolute(path).map_err(|_| "无法解析文件位置。".to_owned())?;
    let metadata =
        std::fs::metadata(&path).map_err(|_| "文件或目录不存在，或无法访问。".to_owned())?;
    if !select && !metadata.is_dir() {
        return Err("只能在文件管理器中打开目录。".to_owned());
    }
    platform::open(path, select)
}

#[cfg(target_os = "macos")]
mod platform {
    use std::{path::PathBuf, process::Command};

    pub(super) fn open(path: PathBuf, select: bool) -> Result<(), String> {
        let mut command = Command::new("/usr/bin/open");
        if select {
            command.arg("-R");
        }
        // Absolute path is one OS argument, including spaces, commas and quotes.
        let output = command
            .arg(path)
            .output()
            .map_err(|_| "无法启动访达。".to_owned())?;
        if output.status.success() {
            Ok(())
        } else {
            Err("访达未能打开所选位置。".to_owned())
        }
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use std::{
        ffi::c_void,
        os::windows::ffi::OsStrExt,
        path::{Component, Path, PathBuf, Prefix},
        ptr::{self, NonNull},
    };

    const COINIT_APARTMENTTHREADED: u32 = 0x2;
    const COINIT_DISABLE_OLE1DDE: u32 = 0x4;

    #[link(name = "ole32")]
    unsafe extern "system" {
        fn CoInitializeEx(reserved: *mut c_void, flags: u32) -> i32;
        fn CoUninitialize();
        fn CoTaskMemFree(memory: *mut c_void);
    }

    #[link(name = "shell32")]
    unsafe extern "system" {
        fn SHParseDisplayName(
            name: *const u16,
            context: *mut c_void,
            pidl: *mut *mut c_void,
            attributes: u32,
            result_attributes: *mut u32,
        ) -> i32;
        fn SHOpenFolderAndSelectItems(
            folder: *const c_void,
            count: u32,
            children: *const *const c_void,
            flags: u32,
        ) -> i32;
        fn ShellExecuteW(
            window: *mut c_void,
            verb: *const u16,
            file: *const u16,
            parameters: *const u16,
            directory: *const u16,
            show: i32,
        ) -> *mut c_void;
    }

    struct Apartment;
    impl Apartment {
        fn initialize() -> Result<Self, String> {
            // SAFETY: a fresh dedicated thread owns this apartment; reserved is NULL.
            let result = unsafe {
                CoInitializeEx(
                    ptr::null_mut(),
                    COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE,
                )
            };
            check_hresult(result, "初始化系统文件管理器")?;
            // Both S_OK and S_FALSE require a matching CoUninitialize.
            Ok(Self)
        }
    }
    impl Drop for Apartment {
        fn drop(&mut self) {
            // SAFETY: created only after successful initialization on this thread.
            unsafe { CoUninitialize() };
        }
    }

    struct OwnedPidl(NonNull<c_void>);
    impl Drop for OwnedPidl {
        fn drop(&mut self) {
            // SAFETY: SHParseDisplayName allocates the returned PIDL with the COM allocator.
            unsafe { CoTaskMemFree(self.0.as_ptr()) };
        }
    }

    fn check_hresult(result: i32, operation: &str) -> Result<(), String> {
        if result >= 0 {
            Ok(())
        } else {
            Err(format!("{operation}失败（0x{:08X}）。", result as u32))
        }
    }

    fn shell_path(path: &Path) -> Result<Vec<u16>, String> {
        let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
        // canonicalized Windows paths may have a verbatim prefix. Shell parsing
        // expects a normal drive/UNC parsing name; preserve the exact UTF-16 tail.
        match path.components().next() {
            Some(Component::Prefix(prefix)) => match prefix.kind() {
                Prefix::VerbatimDisk(_) => {
                    wide = wide.split_off(4);
                }
                Prefix::VerbatimUNC(_, _) => {
                    let mut normal = vec![b'\\' as u16, b'\\' as u16];
                    normal.extend_from_slice(&wide[8..]);
                    wide = normal;
                }
                Prefix::Verbatim(_) | Prefix::DeviceNS(_) => {
                    return Err("不支持系统设备路径。".to_owned());
                }
                _ => {}
            },
            _ => return Err("文件位置必须是完整路径。".to_owned()),
        }
        if wide.contains(&0) {
            return Err("文件位置包含无效字符。".to_owned());
        }
        wide.push(0);
        Ok(wide)
    }

    fn open_on_sta(path: &Path, select: bool) -> Result<(), String> {
        let wide = shell_path(path)?;
        let _apartment = Apartment::initialize()?;
        if select {
            let mut raw = ptr::null_mut();
            // SAFETY: wide is NUL-terminated and lives through the call; out-pointer is valid.
            let result = unsafe {
                SHParseDisplayName(wide.as_ptr(), ptr::null_mut(), &mut raw, 0, ptr::null_mut())
            };
            let pidl = NonNull::new(raw).map(OwnedPidl);
            check_hresult(result, "解析文件位置")?;
            let pidl = pidl.ok_or_else(|| "系统未能解析文件位置。".to_owned())?;
            // SAFETY: this is a valid absolute PIDL. cidl=0 means reveal that
            // single item in its parent; no child pointer array is supplied.
            let result = unsafe { SHOpenFolderAndSelectItems(pidl.0.as_ptr(), 0, ptr::null(), 0) };
            check_hresult(result, "定位文件")
        } else {
            let verb = [b'o' as u16, b'p' as u16, b'e' as u16, b'n' as u16, 0];
            // SAFETY: caller validated a directory; all strings remain valid and
            // no command-line parameters are used. SW_SHOWNORMAL = 1.
            let result = unsafe {
                ShellExecuteW(
                    ptr::null_mut(),
                    verb.as_ptr(),
                    wide.as_ptr(),
                    ptr::null(),
                    ptr::null(),
                    1,
                )
            } as usize;
            if result > 32 {
                Ok(())
            } else {
                Err(format!("系统文件管理器未能打开目录（错误 {result}）。"))
            }
        }
    }

    pub(super) fn open(path: PathBuf, select: bool) -> Result<(), String> {
        // Tauri/Tokio callers may already belong to another COM apartment. A
        // fresh STA avoids RPC_E_CHANGED_MODE and keeps parsing off the UI thread.
        std::thread::Builder::new()
            .name("quick-transfer-reveal".to_owned())
            .spawn(move || open_on_sta(&path, select))
            .map_err(|_| "无法启动文件管理器任务。".to_owned())?
            .join()
            .map_err(|_| "文件管理器任务未能完成。".to_owned())?
    }
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
mod platform {
    pub(super) fn open(_: std::path::PathBuf, _: bool) -> Result<(), String> {
        Err("当前平台不支持打开系统文件管理器。".to_owned())
    }
}
