use quick_transfer_lan::{
    CancellationToken, Device, Direction, FileOutcome, FileStatus, Identity, IncomingOffer,
    LanConfig, LanEvent, LanNode, MAX_FILE_SIZE, MAX_FILES,
};
use serde::Serialize;
use std::{
    collections::BTreeMap,
    ffi::OsString,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;

#[derive(Clone)]
struct Source {
    id: String,
    path: PathBuf,
    name: String,
    size: u64,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceView {
    id: String,
    name: String,
    size: u64,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferView {
    id: String,
    transfer_id: String,
    #[serde(skip)]
    file_id: String,
    name: String,
    peer: String,
    direction: String,
    status: String,
    bytes: u64,
    total: u64,
    saved: bool,
    error: Option<String>,
    #[serde(skip)]
    path: Option<PathBuf>,
}
#[derive(Default)]
struct Model {
    ready: bool,
    alias: String,
    devices: Vec<Device>,
    files: Vec<Source>,
    offers: Vec<IncomingOffer>,
    transfers: Vec<TransferView>,
    error: Option<String>,
    receive_dir: PathBuf,
    data_dir: PathBuf,
    discovery_error: Option<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    discovery_error: Option<String>,
    ready: bool,
    alias: String,
    devices: Vec<Device>,
    files: Vec<SourceView>,
    offers: Vec<IncomingOffer>,
    transfers: Vec<TransferView>,
    busy: bool,
    error: Option<String>,
}

#[derive(Default)]
pub struct DesktopState {
    model: Mutex<Model>,
    node: Mutex<Option<Arc<LanNode>>>,
    jobs: Mutex<BTreeMap<String, CancellationToken>>,
    starting: AtomicBool,
    stopping: Mutex<Option<CancellationToken>>,
    pub exiting: AtomicBool,
    pub quit_prompt: AtomicBool,
    pub installing: AtomicBool,
}
fn row_id() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    format!("row-{}", NEXT.fetch_add(1, Ordering::Relaxed))
}
fn random_id() -> Result<String, String> {
    let mut bytes = [0_u8; 16];
    getrandom::fill(&mut bytes).map_err(|_| "系统随机源暂时不可用。")?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}
fn status(value: FileStatus) -> String {
    serde_json::to_value(value)
        .expect("file status")
        .as_str()
        .unwrap_or("failed")
        .into()
}
fn explain(error: &quick_transfer_lan::Error) -> String {
    match error {
        quick_transfer_lan::Error::Rejected => "对方已拒收。",
        quick_transfer_lan::Error::Cancelled => "传输已取消。",
        quick_transfer_lan::Error::Busy => "对方正在处理其他传输，请稍后重试。",
        quick_transfer_lan::Error::Timeout => "对方未响应或连接超时，请重试。",
        quick_transfer_lan::Error::Io(_) => "无法读取或保存文件，请检查文件权限与可用空间。",
        quick_transfer_lan::Error::Tls(_) => "无法验证对方设备，请重新发现后重试。",
        _ => "传输未完成，请确认对方仍在线后重试。",
    }
    .into()
}

impl DesktopState {
    pub fn snapshot(&self) -> Snapshot {
        let model = self.model.lock().expect("desktop model");
        Snapshot {
            discovery_error: model.discovery_error.clone(),
            ready: model.ready,
            alias: model.alias.clone(),
            devices: model.devices.clone(),
            files: model
                .files
                .iter()
                .map(|file| SourceView {
                    id: file.id.clone(),
                    name: file.name.clone(),
                    size: file.size,
                })
                .collect(),
            offers: model.offers.clone(),
            transfers: model.transfers.clone(),
            busy: !self.jobs.lock().expect("jobs").is_empty()
                || self.installing.load(Ordering::SeqCst),
            error: model.error.clone(),
        }
    }
    fn changed(&self, app: &AppHandle) {
        let _ = app.emit("desktop-changed", ());
    }
    pub fn error(&self, app: &AppHandle, message: String) {
        self.model.lock().expect("desktop model").error = Some(message);
        self.changed(app);
    }
    fn node(&self) -> Result<Arc<LanNode>, String> {
        self.node
            .lock()
            .expect("node")
            .clone()
            .ok_or_else(|| "局域网服务尚未就绪，请稍后重试。".into())
    }
    pub fn launch(self: &Arc<Self>, app: &AppHandle, args: Vec<OsString>, cwd: PathBuf) {
        let state = self.clone();
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let invocation = tauri::async_runtime::spawn_blocking(move || {
                crate::shell::parse_launch_args(args, &cwd)
            })
            .await;
            match invocation {
                Ok(Ok(value)) => state.open_paths(&app, value.paths),
                _ => state.error(&app, "文件打开请求无法读取，请在窗口重新选择文件。".into()),
            }
        });
    }
    pub fn open_paths(self: &Arc<Self>, app: &AppHandle, paths: Vec<PathBuf>) {
        if paths.is_empty() {
            return;
        }
        if self.installing.load(Ordering::SeqCst) {
            self.error(app, "正在安装更新，请稍后重新选择文件。".into());
            return;
        }
        let state = self.clone();
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let result = tauri::async_runtime::spawn_blocking(move || {
                let mut selected = Vec::new();
                for path in paths {
                    let path = std::fs::canonicalize(path)
                        .map_err(|_| "无法读取所选文件，请重新选择。".to_string())?;
                    let info =
                        std::fs::metadata(&path).map_err(|_| "无法读取所选文件。".to_string())?;
                    if !info.is_file() {
                        return Err("首版暂不发送文件夹，请仅选择文件。".into());
                    }
                    if info.len() > MAX_FILE_SIZE {
                        return Err("单个文件不能超过 300 MB。".into());
                    }
                    let name = path
                        .file_name()
                        .ok_or("文件名无效。")?
                        .to_string_lossy()
                        .into_owned();
                    selected.push(Source {
                        id: random_id()?,
                        path,
                        name,
                        size: info.len(),
                    });
                    if selected.len() > MAX_FILES {
                        return Err("每次最多选择 32 个文件。".into());
                    }
                }
                Ok::<_, String>(selected)
            })
            .await;
            match result {
                Ok(Ok(selected)) => {
                    let mut model = state.model.lock().expect("desktop model");
                    if state.installing.load(Ordering::SeqCst) {
                        return;
                    }
                    for file in selected {
                        if !model.files.iter().any(|old| old.path == file.path) {
                            model.files.push(file);
                        }
                    }
                    if model.files.len() > MAX_FILES {
                        model.files.truncate(MAX_FILES);
                        model.error = Some("每次最多选择 32 个文件，超出的项目未加入。".into());
                    }
                    drop(model);
                    state.changed(&app);
                    let _ = app.emit("show-send", ());
                }
                Ok(Err(message)) => state.error(&app, message),
                Err(_) => state.error(&app, "无法读取文件选择，请重试。".into()),
            }
        });
    }
    pub async fn start(self: Arc<Self>, app: AppHandle, data: PathBuf, receive: PathBuf) {
        if self.node.lock().expect("node").is_some() || self.starting.swap(true, Ordering::SeqCst) {
            return;
        }
        let alias = hostname::get()
            .ok()
            .and_then(|name| name.into_string().ok())
            .unwrap_or_else(|| {
                if cfg!(target_os = "macos") {
                    "我的 Mac".into()
                } else {
                    "我的电脑".into()
                }
            });
        let alias: String = alias
            .trim_end_matches(".local")
            .chars()
            .filter(|ch| !ch.is_control())
            .take(32)
            .collect();
        let config = LanConfig::new(alias.clone(), receive.clone());
        {
            let mut model = self.model.lock().expect("desktop model");
            model.alias = alias;
            model.receive_dir = receive;
            model.data_dir = data.clone();
        }
        let identity = Identity::load_or_create(data.join("lan-identity"));
        let result = match identity {
            Ok(identity) => match LanNode::start(config.clone(), identity).await {
                Err(quick_transfer_lan::Error::Io(error))
                    if error.kind() == std::io::ErrorKind::AddrInUse =>
                {
                    let mut alternative = config;
                    alternative.bind.set_port(0);
                    match Identity::load_or_create(data.join("lan-identity")) {
                        Ok(identity) => LanNode::start(alternative, identity).await,
                        Err(error) => Err(error),
                    }
                }
                result => result,
            },
            Err(error) => Err(error),
        };
        let node = match result {
            Ok(node) => Arc::new(node),
            Err(_) => {
                self.starting.store(false, Ordering::SeqCst);
                self.error(
                    &app,
                    "无法启动局域网传输，请允许本地网络访问并检查下载文件夹权限，然后退出并重新打开快传。"
                        .into(),
                );
                return;
            }
        };
        let mut events = node.subscribe();
        let stop = CancellationToken::new();
        *self.stopping.lock().expect("stopping") = Some(stop.clone());
        let issues = node.discovery_issues().await;
        let devices = node.devices().await;
        let offers = node.pending_offers().await;
        {
            let mut model = self.model.lock().expect("desktop model");
            model.discovery_error = discovery_message(&issues);
            write_discovery_diagnostics(&model.data_dir, &issues);
            model.devices = devices;
            for offer in &offers {
                offer_rows(&mut model, offer);
            }
            model.offers = offers;
        }
        *self.node.lock().expect("node") = Some(node.clone());
        self.model.lock().expect("desktop model").ready = true;
        self.starting.store(false, Ordering::SeqCst);
        self.changed(&app);
        let mut last_progress = Instant::now();
        loop {
            match tokio::select! { _ = stop.cancelled() => break, event = events.recv() => event } {
                Ok(event) => {
                    let progress = matches!(event, LanEvent::FileProgress { .. });
                    self.event(&app, event);
                    if !progress || last_progress.elapsed() >= Duration::from_millis(100) {
                        self.changed(&app);
                        last_progress = Instant::now();
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                    let devices = node.devices().await;
                    let offers = node.pending_offers().await;
                    let reports = node.reports().await;
                    let mut model = self.model.lock().expect("desktop model");
                    model.devices = devices;
                    for report in reports {
                        for file in report.files {
                            Self::finish_file(&mut model, &report.id, file);
                        }
                    }
                    for offer in &offers {
                        offer_rows(&mut model, offer);
                    }
                    model.offers = offers;
                    drop(model);
                    self.changed(&app);
                }
                Err(_) => break,
            }
        }
    }
    fn event(&self, app: &AppHandle, event: LanEvent) {
        let mut model = self.model.lock().expect("desktop model");
        match event {
            LanEvent::DevicesChanged { devices } => model.devices = devices,
            LanEvent::DiscoveryChanged { issues } => {
                model.discovery_error = discovery_message(&issues);
                write_discovery_diagnostics(&model.data_dir, &issues);
            }
            LanEvent::OfferReceived { offer } => {
                offer_rows(&mut model, &offer);
                model.offers.retain(|old| old.id != offer.id);
                model.offers.push(offer);
                let _ = app.emit("incoming-offer", ());
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                }
            }
            LanEvent::OfferClosed { id, reason } => {
                model.offers.retain(|offer| offer.id != id);
                if reason != "accepted" {
                    for file in model.transfers.iter_mut().filter(|file| {
                        file.transfer_id == id
                            && ["waiting", "pending", "preparing"].contains(&file.status.as_str())
                    }) {
                        file.status = if reason == "rejected" {
                            "rejected"
                        } else if reason == "cancelled" {
                            "cancelled"
                        } else {
                            "failed"
                        }
                        .into();
                    }
                }
            }
            LanEvent::TransferStarted {
                id,
                peer,
                files,
                direction,
            } => {
                let direction = if direction == Direction::Send {
                    "send"
                } else {
                    "receive"
                };
                for file in files {
                    model.transfers.push(TransferView {
                        id: row_id(),
                        transfer_id: id.clone(),
                        file_id: file.id,
                        name: file.name,
                        peer: peer.alias.clone(),
                        direction: direction.into(),
                        status: "waiting".into(),
                        bytes: 0,
                        total: file.size,
                        saved: false,
                        path: None,
                        error: None,
                    });
                }
            }
            LanEvent::FileProgress {
                transfer_id,
                file_id,
                name,
                status: phase,
                bytes,
                total,
            } => {
                if let Some(file) = model
                    .transfers
                    .iter_mut()
                    .rev()
                    .find(|file| file.transfer_id == transfer_id && file.file_id == file_id)
                {
                    file.name = name;
                    file.status = status(phase);
                    file.bytes = bytes;
                    file.total = total;
                }
            }
            LanEvent::FileFinished { transfer_id, file } => {
                Self::finish_file(&mut model, &transfer_id, file)
            }
            LanEvent::TransferEnded { report } => {
                for file in report.files {
                    Self::finish_file(&mut model, &report.id, file);
                }
            }
        }
        while model.transfers.len() > 256 {
            if let Some(index) = model.transfers.iter().position(|file| {
                !["waiting", "preparing", "pending", "sending", "receiving"]
                    .contains(&file.status.as_str())
            }) {
                model.transfers.remove(index);
            } else {
                break;
            }
        }
    }
    fn finish_file(model: &mut Model, transfer: &str, outcome: FileOutcome) {
        if let Some(file) = model
            .transfers
            .iter_mut()
            .rev()
            .find(|file| file.transfer_id == transfer && file.file_id == outcome.id)
        {
            file.status = status(outcome.status);
            file.bytes = outcome.bytes;
            file.saved = outcome.path.is_some() && outcome.status == FileStatus::Received;
            file.path = outcome.path;
            file.error = match outcome.error.as_deref() {
                Some("REJECTED") => {
                    file.status = "rejected".into();
                    None
                }
                Some(_) => Some(
                    if file.direction == "receive" {
                        "此文件未保存，请让对方重新发送。"
                    } else {
                        "此文件未完成，可从待发文件重新发送。"
                    }
                    .into(),
                ),
                None => None,
            };
        }
    }
    pub fn cancel_all(&self) {
        for token in self.jobs.lock().expect("jobs").values() {
            token.cancel();
        }
    }
    pub async fn shutdown(&self) {
        self.cancel_all();
        if let Some(stop) = self.stopping.lock().expect("stopping").take() {
            stop.cancel();
        }
        let node = self.node.lock().expect("node").take();
        if let Some(node) = node {
            node.shutdown().await;
        }
        self.model.lock().expect("desktop model").ready = false;
    }
    pub async fn prepare_update(&self) -> Result<(), String> {
        if self.installing.swap(true, Ordering::SeqCst) {
            return Err("正在安装更新。".into());
        }
        if self.update_blocked() {
            self.installing.store(false, Ordering::SeqCst);
            return Err("请先完成传输、处理接收请求并移除待发文件，再更新。".into());
        }
        self.shutdown().await;
        Ok(())
    }
    pub fn resume_after_update_failure(self: &Arc<Self>, app: &AppHandle) {
        if !self.installing.swap(false, Ordering::SeqCst) {
            return;
        }
        let (data, receive) = {
            let model = self.model.lock().expect("desktop model");
            (model.data_dir.clone(), model.receive_dir.clone())
        };
        let state = self.clone();
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            state.start(app, data, receive).await;
        });
    }
    pub fn update_blocked(&self) -> bool {
        let model = self.model.lock().expect("desktop model");
        !self.jobs.lock().expect("jobs").is_empty()
            || !model.files.is_empty()
            || !model.offers.is_empty()
            || model.transfers.iter().any(|file| {
                ["waiting", "preparing", "pending", "sending", "receiving"]
                    .contains(&file.status.as_str())
            })
    }
}

// One local, bounded snapshot for diagnosing OS UDP failures. No device/room/file
// metadata, addresses or identity material is collected or uploaded.
fn write_discovery_diagnostics(
    data: &std::path::Path,
    issues: &[quick_transfer_lan::DiscoveryIssue],
) {
    use std::io::Write;
    if !data.is_absolute() {
        return;
    }
    let Ok(id) = random_id() else {
        return;
    };
    let temp = data.join(format!(".lan-discovery-{id}.tmp"));
    let report = data.join("lan-discovery.json");
    let result = (|| -> std::io::Result<()> {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp)?;
        let content = serde_json::json!({"version":env!("CARGO_PKG_VERSION"),"platform":std::env::consts::OS,"discoveryIssues":issues});
        file.write_all(content.to_string().as_bytes())?;
        drop(file);
        #[cfg(windows)]
        if let Err(error) = std::fs::remove_file(&report)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            return Err(error);
        }
        std::fs::rename(&temp, report)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(temp);
    }
}

fn discovery_message(issues: &[quick_transfer_lan::DiscoveryIssue]) -> Option<String> {
    (!issues.is_empty())
        .then(|| "暂时无法发现附近设备。请允许快传访问本地网络，并检查网络连接。".into())
}
#[tauri::command]
pub fn desktop_platform() -> &'static str {
    std::env::consts::OS
}
#[tauri::command]
pub fn retry_local_network(
    app: AppHandle,
    state: State<'_, Arc<DesktopState>>,
) -> Result<(), String> {
    if state.installing.load(Ordering::SeqCst) {
        return Err("正在安装更新，请稍候。".into());
    }
    let (data, receive) = {
        let mut model = state.model.lock().expect("desktop model");
        if model.ready {
            return Ok(());
        }
        model.error = None;
        (model.data_dir.clone(), model.receive_dir.clone())
    };
    if !data.is_absolute() || !receive.is_absolute() {
        return Err("正在启动，请稍后重试。".into());
    }
    let runtime = state.inner().clone();
    tauri::async_runtime::spawn(async move {
        runtime.start(app, data, receive).await;
    });
    Ok(())
}
#[tauri::command]
pub fn open_local_network_settings() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("/usr/bin/open").arg("x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_LocalNetwork").spawn().map_err(|_| "无法打开系统设置，请在隐私与安全性中允许快传访问本地网络。".to_string())?;
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("请在系统防火墙中允许快传访问当前局域网。".into())
    }
}

fn offer_rows(model: &mut Model, offer: &IncomingOffer) {
    for file in &offer.files {
        if model.transfers.iter().any(|row| {
            row.transfer_id == offer.id
                && row.file_id == file.id
                && ["waiting", "pending", "preparing", "receiving"].contains(&row.status.as_str())
        }) {
            continue;
        }
        model.transfers.push(TransferView {
            id: row_id(),
            transfer_id: offer.id.clone(),
            file_id: file.id.clone(),
            name: file.name.clone(),
            peer: offer.peer.alias.clone(),
            direction: "receive".into(),
            status: "waiting".into(),
            bytes: 0,
            total: file.size,
            saved: false,
            path: None,
            error: None,
        });
    }
}

fn retain_unfinished(
    model: &mut Model,
    sources: &[Source],
    report: &quick_transfer_lan::TransferReport,
) {
    if report.files.len() != sources.len() {
        return;
    }
    let successful: Vec<_> = sources
        .iter()
        .zip(&report.files)
        .filter(|(_, outcome)| outcome.status == FileStatus::Received)
        .map(|(file, _)| &file.id)
        .collect();
    model.files.retain(|file| !successful.contains(&&file.id));
}

#[tauri::command]
pub fn desktop_snapshot(state: State<'_, Arc<DesktopState>>) -> Snapshot {
    state.snapshot()
}
#[tauri::command]
pub async fn choose_files(
    app: AppHandle,
    state: State<'_, Arc<DesktopState>>,
) -> Result<(), String> {
    if !state.jobs.lock().expect("jobs").is_empty() {
        return Err("请等待当前发送结束，或先取消。".into());
    }
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog().file().pick_files(move |files| {
        let _ = tx.send(files);
    });
    if let Some(files) = rx.await.map_err(|_| "文件选择已结束。")? {
        state.open_paths(
            &app,
            files
                .into_iter()
                .filter_map(|file| file.into_path().ok())
                .collect(),
        );
    }
    Ok(())
}
#[tauri::command]
pub fn remove_source(
    app: AppHandle,
    state: State<'_, Arc<DesktopState>>,
    id: String,
) -> Result<(), String> {
    if !state.jobs.lock().expect("jobs").is_empty() {
        return Err("请先取消当前发送。".into());
    }
    state
        .model
        .lock()
        .expect("desktop model")
        .files
        .retain(|file| file.id != id);
    state.changed(&app);
    Ok(())
}
#[tauri::command]
pub async fn send_to_device(
    app: AppHandle,
    state: State<'_, Arc<DesktopState>>,
    fingerprint: String,
) -> Result<(), String> {
    if state.installing.load(Ordering::SeqCst) {
        return Err("正在安装更新，请稍后重试。".into());
    }
    let node = state.node()?;
    let peer = node
        .devices()
        .await
        .into_iter()
        .find(|peer| peer.fingerprint == fingerprint)
        .ok_or("设备已离线，请等待重新发现。")?;
    let files = state.model.lock().expect("desktop model").files.clone();
    if files.is_empty() {
        return Err("请先选择文件。".into());
    }
    let job = random_id()?;
    let token = CancellationToken::new();
    {
        let mut jobs = state.jobs.lock().expect("jobs");
        if !jobs.is_empty() {
            return Err("当前有文件正在发送。".into());
        }
        jobs.insert(job.clone(), token.clone());
    }
    // A newly accepted send supersedes the previous attempt's transient notice.
    // File outcomes and discovery failures remain available in their own views.
    state.model.lock().expect("desktop model").error = None;
    state.changed(&app);
    let state = state.inner().clone();
    tauri::async_runtime::spawn(async move {
        // This desktop allows one outgoing job. Subscribe before starting it so a
        // cancelled send can recover that exact report, never an unrelated receive.
        let mut events = node.subscribe();
        let paths = files.iter().map(|file| file.path.clone()).collect();
        let send = node.send(peer, paths, token);
        tokio::pin!(send);
        let mut transfer_id = None;
        let result = loop {
            tokio::select! {
                result = &mut send => break result,
                event = events.recv() => if let Ok(LanEvent::TransferStarted { id, direction: Direction::Send, .. }) = event { transfer_id = Some(id); },
            }
        };
        if transfer_id.is_none() {
            while let Ok(event) = events.try_recv() {
                if let LanEvent::TransferStarted {
                    id,
                    direction: Direction::Send,
                    ..
                } = event
                {
                    transfer_id = Some(id);
                    break;
                }
            }
        }
        let report = match result {
            Ok(report) => Some(report),
            Err(error) => {
                state.error(&app, explain(&error));
                if let Some(id) = transfer_id {
                    node.reports()
                        .await
                        .into_iter()
                        .find(|report| report.id == id)
                } else {
                    None
                }
            }
        };
        if let Some(report) = report {
            retain_unfinished(
                &mut state.model.lock().expect("desktop model"),
                &files,
                &report,
            );
        }
        state.jobs.lock().expect("jobs").remove(&job);
        state.changed(&app);
    });
    Ok(())
}
#[tauri::command]
pub async fn answer_offer(
    app: AppHandle,
    state: State<'_, Arc<DesktopState>>,
    id: String,
    files: Vec<String>,
) -> Result<(), String> {
    state
        .node()?
        .respond(&id, files.clone())
        .await
        .map_err(|error| explain(&error))?;
    let mut model = state.model.lock().expect("desktop model");
    model.offers.retain(|offer| offer.id != id);
    for row in model
        .transfers
        .iter_mut()
        .filter(|row| row.transfer_id == id && row.status == "waiting")
    {
        row.status = if files.is_empty() {
            "rejected"
        } else if files.contains(&row.file_id) {
            "pending"
        } else {
            "skipped"
        }
        .into();
    }
    drop(model);
    state.changed(&app);
    Ok(())
}
#[tauri::command]
pub async fn cancel_transfer(
    state: State<'_, Arc<DesktopState>>,
    id: String,
) -> Result<(), String> {
    state
        .node()?
        .cancel(&id)
        .await
        .map_err(|error| explain(&error))
}

#[tauri::command]
pub fn show_received_file(state: State<'_, Arc<DesktopState>>, id: String) -> Result<(), String> {
    let model = state.model.lock().expect("desktop model");
    let path = model
        .transfers
        .iter()
        .find(|file| file.id == id && file.saved)
        .and_then(|file| file.path.clone())
        .ok_or("此文件未保留接收副本。")?;
    let path = received_file_path(&model.receive_dir, &path)?;
    drop(model);
    crate::reveal::open(path, true)
}

fn received_file_path(
    receive_dir: &std::path::Path,
    path: &std::path::Path,
) -> Result<PathBuf, String> {
    // The LAN core returns canonical paths (\\?\ on Windows), while the OS
    // download directory uses an ordinary drive path. Compare the same form,
    // and resolve the file too so an escaped symlink cannot pass containment.
    let receive_dir =
        std::fs::canonicalize(receive_dir).map_err(|_| "文件已被移动或删除。".to_owned())?;
    let path = std::fs::canonicalize(path).map_err(|_| "文件已被移动或删除。".to_owned())?;
    if !path.starts_with(&receive_dir) || !path.is_file() {
        return Err("文件已被移动或删除。".into());
    }
    Ok(path)
}
#[tauri::command]
pub fn open_receive_folder(state: State<'_, Arc<DesktopState>>) -> Result<(), String> {
    let path = state
        .model
        .lock()
        .expect("desktop model")
        .receive_dir
        .clone();
    if !path.is_absolute() || !path.is_dir() {
        return Err("接收文件夹尚未就绪。".into());
    }
    crate::reveal::open(path, false)
}
#[tauri::command]
pub fn clear_desktop_error(app: AppHandle, state: State<'_, Arc<DesktopState>>) {
    state.model.lock().expect("desktop model").error = None;
    state.changed(&app);
}
#[tauri::command]
pub fn desktop_version() -> String {
    env!("CARGO_PKG_VERSION").into()
}
#[tauri::command]
pub fn desktop_update_state(
    updater: State<'_, crate::updates::Updates>,
) -> crate::updates::UpdateState {
    updater.snapshot()
}
#[tauri::command]
pub async fn check_desktop_update(
    app: AppHandle,
    updater: State<'_, crate::updates::Updates>,
) -> Result<(), String> {
    updater.check(&app).await;
    Ok(())
}
#[tauri::command]
pub async fn install_desktop_update(
    app: AppHandle,
    updater: State<'_, crate::updates::Updates>,
    state: State<'_, Arc<DesktopState>>,
) -> Result<(), String> {
    if state.update_blocked() {
        return Err("请先完成传输、处理接收请求并移除待发文件，再更新。".into());
    }
    updater.install(&app).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use quick_transfer_lan::{OfferedFile, TransferReport};

    #[test]
    fn received_file_reveal_accepts_canonical_paths_and_rejects_outside_or_missing_files() {
        let base =
            std::env::temp_dir().join(format!("quick-transfer-reveal-{}", random_id().unwrap()));
        let receive_dir = base.join("received");
        std::fs::create_dir_all(&receive_dir).unwrap();
        let file = receive_dir.join("中文 文件.txt");
        let outside = base.join("outside.txt");
        std::fs::write(&file, b"saved fixture").unwrap();
        std::fs::write(&outside, b"outside fixture").unwrap();
        let canonical_file = std::fs::canonicalize(&file).unwrap();
        let result = received_file_path(&receive_dir, &canonical_file);
        let outside_result = received_file_path(&receive_dir, &outside);
        let missing_result = received_file_path(&receive_dir, &receive_dir.join("missing.txt"));
        std::fs::remove_file(&file).unwrap();
        std::fs::remove_file(&outside).unwrap();
        std::fs::remove_dir(&receive_dir).unwrap();
        std::fs::remove_dir(&base).unwrap();
        assert_eq!(result.unwrap(), canonical_file);
        assert!(outside_result.is_err());
        assert!(missing_result.is_err());
    }

    fn offer() -> IncomingOffer {
        IncomingOffer {
            id: "a".repeat(32),
            peer: Device {
                fingerprint: "b".repeat(64),
                alias: "测试设备".into(),
                address: "192.168.1.8:53318".parse().unwrap(),
                last_seen_ms: 0,
            },
            files: vec![OfferedFile {
                id: "c".repeat(32),
                name: "同名.txt".into(),
                size: 10,
                sha256: "d".repeat(64),
            }],
        }
    }
    fn outcome(id: &str, status: FileStatus) -> FileOutcome {
        FileOutcome {
            id: id.into(),
            name: "同名.txt".into(),
            status,
            bytes: if status == FileStatus::Received {
                10
            } else {
                0
            },
            sha256: "d".repeat(64),
            path: None,
            error: None,
        }
    }
    #[test]
    fn a_new_offer_with_recycled_wire_ids_keeps_the_old_saved_row() {
        let mut model = Model::default();
        let offer = offer();
        offer_rows(&mut model, &offer);
        let old_id = model.transfers[0].id.clone();
        model.transfers[0].status = "received".into();
        model.transfers[0].saved = true;
        model.transfers[0].path = Some(PathBuf::from("already-saved.txt"));
        offer_rows(&mut model, &offer);
        offer_rows(&mut model, &offer); // a snapshot/event race must not create two active rows
        assert_eq!(model.transfers.len(), 2);
        assert_ne!(model.transfers[1].id, old_id);
        DesktopState::finish_file(
            &mut model,
            &offer.id,
            outcome(&offer.files[0].id, FileStatus::Cancelled),
        );
        assert_eq!(model.transfers[0].status, "received");
        assert!(model.transfers[0].saved);
        assert_eq!(model.transfers[1].status, "cancelled");
    }
    #[test]
    fn partial_cancel_removes_only_confirmed_sources_and_preserves_new_queue_items() {
        let sources: Vec<_> = (0..2)
            .map(|n| Source {
                id: format!("source-{n}"),
                path: PathBuf::from(format!("source-{n}.txt")),
                name: "同名.txt".into(),
                size: 10,
            })
            .collect();
        let mut model = Model {
            files: sources.clone(),
            ..Default::default()
        };
        model.files.push(Source {
            id: "new".into(),
            path: "new.txt".into(),
            name: "同名.txt".into(),
            size: 10,
        });
        let report = TransferReport {
            id: "transfer".into(),
            files: vec![
                outcome("file-0", FileStatus::Received),
                outcome("file-1", FileStatus::Cancelled),
            ],
        };
        retain_unfinished(&mut model, &sources, &report);
        assert_eq!(
            model
                .files
                .iter()
                .map(|file| file.id.as_str())
                .collect::<Vec<_>>(),
            ["source-1", "new"]
        );
    }
}
