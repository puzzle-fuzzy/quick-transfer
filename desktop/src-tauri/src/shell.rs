//! OS file-open handoff. No file content is read and no transfer starts here.
//! Call this for cold argv, the single-instance callback and macOS Opened URLs.
use std::ffi::OsString;
use std::fmt;
use std::fs::{self, File, OpenOptions};
use std::io::Read;
use std::path::{Component, Path, PathBuf};

pub const MAX_SELECTION: usize = 32;
pub const MAX_MANIFEST_BYTES: usize = 2 * 1024 * 1024;
const MAGIC: &[u8; 8] = b"QTFDROP1";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ShellError {
    InvalidArguments,
    TooManyFiles,
    InvalidPath,
    UnsafeManifest,
    InvalidManifest,
    ManifestIo,
    #[cfg(target_os = "macos")]
    ServiceIo,
}
impl fmt::Display for ShellError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::InvalidArguments => "无法识别文件打开请求，请重新选择文件。",
            Self::TooManyFiles => "一次最多选择32项，请减少选择后重试。",
            Self::InvalidPath => "文件地址无效，请在文件管理器中重新选择。",
            Self::UnsafeManifest => "拒绝不属于本应用私有目录的文件打开请求。",
            Self::InvalidManifest => "文件选择请求已损坏，请重新选择。",
            Self::ManifestIo => "无法读取或清理文件选择请求，请重试。",
            #[cfg(target_os = "macos")]
            Self::ServiceIo => "无法安装或移除访达服务，请重试。",
        })
    }
}
impl std::error::Error for ShellError {}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct ShellInvocation {
    pub paths: Vec<PathBuf>,
}

/// `args` includes argv[0]. A plain launch produces an empty selection.
pub fn parse_launch_args(
    args: impl IntoIterator<Item = OsString>,
    cwd: &Path,
) -> Result<ShellInvocation, ShellError> {
    let mut args = args.into_iter();
    args.next();
    let args: Vec<OsString> = args.collect();
    if args.is_empty() {
        return Ok(ShellInvocation::default());
    }
    if args[0] == "--shell-manifest" {
        if args.len() != 2 {
            return Err(ShellError::InvalidArguments);
        }
        return Ok(ShellInvocation {
            paths: read_drop_manifest(Path::new(&args[1]))?,
        });
    }
    let paths = if args[0] == "--send-files" {
        if args.get(1).is_none_or(|value| value != "--") {
            return Err(ShellError::InvalidArguments);
        }
        &args[2..]
    } else if args[0] == "--" {
        &args[1..]
    } else {
        if args
            .iter()
            .any(|value| value.to_string_lossy().starts_with('-'))
        {
            return Err(ShellError::InvalidArguments);
        }
        &args[..]
    };
    if paths.is_empty() {
        return Err(ShellError::InvalidArguments);
    }
    Ok(ShellInvocation {
        paths: normalize_open_paths(paths.iter().map(PathBuf::from).collect(), cwd)?,
    })
}

/// Resolve each selection atomically. Do not silently drop duplicates or folders.
/// The application's queue owns existence/type/size/folder-policy validation.
pub fn normalize_open_paths(paths: Vec<PathBuf>, cwd: &Path) -> Result<Vec<PathBuf>, ShellError> {
    if paths.len() > MAX_SELECTION {
        return Err(ShellError::TooManyFiles);
    }
    if !cwd.is_absolute() {
        return Err(ShellError::InvalidPath);
    }
    paths
        .into_iter()
        .map(|path| {
            if path.as_os_str().is_empty() {
                return Err(ShellError::InvalidPath);
            }
            Ok(if path.is_absolute() {
                path
            } else {
                cwd.join(path)
            })
        })
        .collect()
}

/// Must match Windows Explorer DLL. This path is not accepted from CLI or JS.
pub fn drop_directory() -> Result<PathBuf, ShellError> {
    #[cfg(windows)]
    let base = Some(windows_local_app_data()?);
    #[cfg(not(windows))]
    let base = std::env::var_os("HOME")
        .map(|home| PathBuf::from(home).join("Library/Application Support"));
    let base = base
        .filter(|path| path.is_absolute())
        .ok_or(ShellError::UnsafeManifest)?;
    Ok(base.join("quick-transfer").join("shell-drop"))
}

#[cfg(windows)]
fn windows_local_app_data() -> Result<PathBuf, ShellError> {
    use std::os::windows::ffi::OsStringExt;
    #[repr(C)]
    struct Guid {
        a: u32,
        b: u16,
        c: u16,
        d: [u8; 8],
    }
    #[link(name = "shell32")]
    unsafe extern "system" {
        fn SHGetKnownFolderPath(
            folder: *const Guid,
            flags: u32,
            token: *mut std::ffi::c_void,
            path: *mut *mut u16,
        ) -> i32;
    }
    #[link(name = "ole32")]
    unsafe extern "system" {
        fn CoTaskMemFree(pointer: *mut std::ffi::c_void);
    }
    const LOCAL_APP_DATA: Guid = Guid {
        a: 0xf1b32785,
        b: 0x6fba,
        c: 0x4fcf,
        d: [0x9d, 0x55, 0x7b, 0x8e, 0x7f, 0x15, 0x70, 0x91],
    };
    let mut raw = std::ptr::null_mut();
    // SAFETY: valid FOLDERID_LocalAppData and an out pointer owned until CoTaskMemFree.
    let result =
        unsafe { SHGetKnownFolderPath(&LOCAL_APP_DATA, 0, std::ptr::null_mut(), &mut raw) };
    if result < 0 || raw.is_null() {
        return Err(ShellError::UnsafeManifest);
    }
    let mut length = 0;
    // SAFETY: successful SHGetKnownFolderPath returns a nul-terminated UTF-16 allocation.
    unsafe {
        while length < 32_768 && *raw.add(length) != 0 {
            length += 1;
        }
        if length == 32_768 {
            CoTaskMemFree(raw.cast());
            return Err(ShellError::UnsafeManifest);
        }
        let path = PathBuf::from(OsString::from_wide(std::slice::from_raw_parts(raw, length)));
        CoTaskMemFree(raw.cast());
        Ok(path)
    }
}

pub fn read_drop_manifest(path: &Path) -> Result<Vec<PathBuf>, ShellError> {
    read_manifest_in(path, &drop_directory()?)
}

/// `integration_dir` is a trusted bundled resource directory, never a webview argument.
#[cfg(target_os = "macos")]
pub fn install_macos_service(integration_dir: &Path) -> Result<(), ShellError> {
    run_service_script(integration_dir, "install-service.zsh")
}

#[cfg(target_os = "macos")]
pub fn uninstall_macos_service(integration_dir: &Path) -> Result<(), ShellError> {
    run_service_script(integration_dir, "uninstall-service.zsh")
}

#[cfg(target_os = "macos")]
fn run_service_script(integration_dir: &Path, name: &str) -> Result<(), ShellError> {
    let status = std::process::Command::new("/bin/zsh")
        .arg(integration_dir.join(name))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map_err(|_| ShellError::ServiceIo)?;
    if status.success() {
        Ok(())
    } else {
        Err(ShellError::ServiceIo)
    }
}

fn no_reparse(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 == 0
    }
    #[cfg(not(windows))]
    {
        !metadata.file_type().is_symlink()
    }
}

fn read_manifest_in(path: &Path, inbox: &Path) -> Result<Vec<PathBuf>, ShellError> {
    let filename = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or(ShellError::UnsafeManifest)?;
    let stem = filename
        .strip_suffix(".qtfdrop")
        .ok_or(ShellError::UnsafeManifest)?;
    if stem.len() != 32
        || !stem.bytes().all(|byte| byte.is_ascii_hexdigit())
        || !path.is_absolute()
        || path
            .components()
            .any(|part| matches!(part, Component::ParentDir))
    {
        return Err(ShellError::UnsafeManifest);
    }
    let directory = fs::symlink_metadata(inbox).map_err(|_| ShellError::UnsafeManifest)?;
    if !directory.is_dir() || !no_reparse(&directory) {
        return Err(ShellError::UnsafeManifest);
    }
    let expected = fs::canonicalize(inbox).map_err(|_| ShellError::UnsafeManifest)?;
    let parent = path.parent().ok_or(ShellError::UnsafeManifest)?;
    if fs::canonicalize(parent).map_err(|_| ShellError::UnsafeManifest)? != expected {
        return Err(ShellError::UnsafeManifest);
    }
    let before = fs::symlink_metadata(path).map_err(|_| ShellError::ManifestIo)?;
    if !before.is_file() || !no_reparse(&before) {
        return Err(ShellError::UnsafeManifest);
    }
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        // READ | DELETE, no sharing, and never follow a final reparse point.
        options
            .access_mode(0x8000_0000 | 0x0001_0000)
            .share_mode(0)
            .custom_flags(0x0020_0000);
    }
    let file = options.open(path).map_err(|_| ShellError::ManifestIo)?;
    let metadata = file.metadata().map_err(|_| ShellError::ManifestIo)?;
    if !metadata.is_file() || !no_reparse(&metadata) {
        return Err(ShellError::UnsafeManifest);
    }
    if metadata.len() > MAX_MANIFEST_BYTES as u64 {
        return Err(ShellError::InvalidManifest);
    }
    let mut data = Vec::with_capacity(metadata.len() as usize);
    (&file)
        .take((MAX_MANIFEST_BYTES + 1) as u64)
        .read_to_end(&mut data)
        .map_err(|_| ShellError::ManifestIo)?;
    let paths = decode_manifest(&data)?;
    // Only a validated, app-private regular file is consumed. Windows deletes by
    // opened handle, so a replacement path cannot make cleanup delete another file.
    consume(file, path)?;
    Ok(paths)
}

#[cfg(windows)]
fn consume(file: File, _path: &Path) -> Result<(), ShellError> {
    use std::os::windows::io::AsRawHandle;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn SetFileInformationByHandle(
            handle: *mut std::ffi::c_void,
            class: i32,
            information: *const std::ffi::c_void,
            size: u32,
        ) -> i32;
    }
    let delete: u8 = 1;
    // SAFETY: an owned file handle and correctly sized FILE_DISPOSITION_INFO.
    let ok = unsafe {
        SetFileInformationByHandle(file.as_raw_handle(), 4, (&delete as *const u8).cast(), 1)
    };
    if ok == 0 {
        return Err(ShellError::ManifestIo);
    }
    drop(file);
    Ok(())
}
#[cfg(not(windows))]
fn consume(file: File, path: &Path) -> Result<(), ShellError> {
    drop(file);
    fs::remove_file(path).map_err(|_| ShellError::ManifestIo)
}

fn decode_manifest(data: &[u8]) -> Result<Vec<PathBuf>, ShellError> {
    if data.len() > MAX_MANIFEST_BYTES || data.get(..8) != Some(MAGIC) {
        return Err(ShellError::InvalidManifest);
    }
    let mut offset = 8;
    let number = |offset: &mut usize| -> Result<usize, ShellError> {
        let part = data
            .get(*offset..*offset + 4)
            .ok_or(ShellError::InvalidManifest)?;
        *offset += 4;
        Ok(u32::from_le_bytes(part.try_into().unwrap()) as usize)
    };
    let count = number(&mut offset)?;
    if count == 0 || count > MAX_SELECTION {
        return Err(ShellError::InvalidManifest);
    }
    let mut paths = Vec::with_capacity(count);
    for _ in 0..count {
        let length = number(&mut offset)?;
        if length == 0 || length > 32_768 {
            return Err(ShellError::InvalidManifest);
        }
        let bytes = data
            .get(offset..offset + length * 2)
            .ok_or(ShellError::InvalidManifest)?;
        offset += length * 2;
        let wide: Vec<u16> = bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|part| u16::from_le_bytes(*part))
            .collect();
        if wide.contains(&0) {
            return Err(ShellError::InvalidManifest);
        }
        #[cfg(windows)]
        let path = {
            use std::os::windows::ffi::OsStringExt;
            PathBuf::from(OsString::from_wide(&wide))
        };
        #[cfg(not(windows))]
        let path =
            PathBuf::from(String::from_utf16(&wide).map_err(|_| ShellError::InvalidManifest)?);
        if !path.is_absolute() {
            return Err(ShellError::InvalidManifest);
        }
        paths.push(path);
    }
    if offset != data.len() {
        return Err(ShellError::InvalidManifest);
    }
    Ok(paths)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn manifest(paths: &[&str]) -> Vec<u8> {
        let mut data = MAGIC.to_vec();
        data.extend((paths.len() as u32).to_le_bytes());
        for path in paths {
            let wide: Vec<u16> = path.encode_utf16().collect();
            data.extend((wide.len() as u32).to_le_bytes());
            for unit in wide {
                data.extend(unit.to_le_bytes());
            }
        }
        data
    }
    #[test]
    fn arguments_are_not_shell_code_and_keep_all_items() {
        let cwd = std::env::current_dir().unwrap();
        let args = [
            "app",
            "--send-files",
            "--",
            "中文 & $HOME.bin",
            "-literal.txt",
            "file with spaces.txt",
        ]
        .map(OsString::from);
        let parsed = parse_launch_args(args, &cwd).unwrap();
        assert_eq!(parsed.paths.len(), 3);
        assert_eq!(parsed.paths[0], cwd.join("中文 & $HOME.bin"));
        assert_eq!(parsed.paths[1], cwd.join("-literal.txt"));
    }
    #[test]
    fn unknown_options_and_overflow_do_not_drop_selection() {
        let cwd = std::env::current_dir().unwrap();
        assert_eq!(
            parse_launch_args(["app", "--other"].map(OsString::from), &cwd),
            Err(ShellError::InvalidArguments)
        );
        assert_eq!(
            normalize_open_paths(vec![cwd.join("file"); 33], &cwd),
            Err(ShellError::TooManyFiles)
        );
    }
    #[test]
    fn binary_manifest_is_bounded_and_not_arbitrary_json() {
        let path = std::env::temp_dir().join("中文 space & ' [] 🐈.txt");
        let data = manifest(&[path.to_str().unwrap(), path.to_str().unwrap()]);
        assert_eq!(decode_manifest(&data).unwrap(), vec![path.clone(), path]);
        for invalid in [
            b"{}".to_vec(),
            manifest(&[]),
            manifest(&["relative.txt"]),
            [data.clone(), vec![0]].concat(),
            data[..data.len() - 1].to_vec(),
        ] {
            assert_eq!(decode_manifest(&invalid), Err(ShellError::InvalidManifest));
        }
    }
    #[test]
    fn cleanup_only_consumes_own_regular_valid_drop() {
        let inbox = std::env::temp_dir().join(format!(
            "qtf-shell-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&inbox).unwrap();
        let path = inbox.join(format!("{}.qtfdrop", "a".repeat(32)));
        fs::write(&path, manifest(&[std::env::temp_dir().to_str().unwrap()])).unwrap();
        assert_eq!(read_manifest_in(&path, &inbox).unwrap().len(), 1);
        assert!(!path.exists());
        let outside = inbox.with_extension("json");
        fs::write(&outside, b"{}").unwrap();
        assert_eq!(
            read_manifest_in(&outside, &inbox),
            Err(ShellError::UnsafeManifest)
        );
        assert!(outside.exists());
        fs::remove_file(outside).unwrap();
        fs::remove_dir(inbox).unwrap();
    }
    #[cfg(unix)]
    #[test]
    fn symlink_is_never_followed_or_deleted() {
        use std::os::unix::fs::symlink;
        let inbox = std::env::temp_dir().join(format!("qtf-shell-link-{}", std::process::id()));
        fs::create_dir(&inbox).unwrap();
        let target = inbox.join("keep.bin");
        fs::write(&target, b"user content").unwrap();
        let link = inbox.join(format!("{}.qtfdrop", "b".repeat(32)));
        symlink(&target, &link).unwrap();
        assert_eq!(
            read_manifest_in(&link, &inbox),
            Err(ShellError::UnsafeManifest)
        );
        assert!(link.symlink_metadata().is_ok());
        assert_eq!(fs::read(&target).unwrap(), b"user content");
        fs::remove_file(link).unwrap();
        fs::remove_file(target).unwrap();
        fs::remove_dir(inbox).unwrap();
    }
}
