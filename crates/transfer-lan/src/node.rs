use std::{
    collections::{BTreeMap, BTreeSet},
    net::{IpAddr, SocketAddr},
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};

use axum::{
    Extension, Json, Router,
    body::Body,
    extract::{DefaultBodyLimit, Path as AxumPath, State},
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::post,
};
use futures_util::{StreamExt, TryStreamExt};
use hyper_util::{rt::TokioIo, service::TowerToHyperService};
use serde::de::DeserializeOwned;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::{
    fs::File,
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
    net::TcpListener,
    sync::{Mutex, Semaphore, broadcast, oneshot},
    task::JoinHandle,
    time::timeout,
};
use tokio_rustls::TlsAcceptor;
use tokio_util::{io::ReaderStream, sync::CancellationToken};

use crate::{
    Device, DeviceRegistry, Direction, DiscoveryConfig, DiscoveryIssue, Error, FileOutcome,
    FileStatus, Identity, IncomingOffer, LanEvent, MAX_FILE_SIZE, MAX_FILES, OfferedFile,
    PlannedFile, Result, TransferReport,
    discovery::{self, Announcement, local_address, validate_info},
    types::{
        API, Grant, Info, PROTOCOL, Prepare, UploadReceipt, hex, random_id, valid_id, valid_name,
    },
};

const MAX_CONTROL: usize = 65_536;
const IDLE_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Clone, Debug)]
pub struct LanConfig {
    pub alias: String,
    pub bind: SocketAddr,
    pub receive_dir: PathBuf,
    pub discovery: Option<DiscoveryConfig>,
    /// Explicit test-only escape hatch. Native production should leave this false.
    pub allow_loopback: bool,
    pub offer_timeout: Duration,
    pub transfer_timeout: Duration,
}

impl LanConfig {
    pub fn new(alias: impl Into<String>, receive_dir: impl Into<PathBuf>) -> Self {
        Self {
            alias: alias.into(),
            bind: "0.0.0.0:53318".parse().expect("constant address"),
            receive_dir: receive_dir.into(),
            discovery: Some(DiscoveryConfig::default()),
            allow_loopback: false,
            offer_timeout: Duration::from_secs(120),
            transfer_timeout: Duration::from_secs(300),
        }
    }
}

#[derive(Clone)]
struct Peer {
    fingerprint: String,
    ip: IpAddr,
}

struct Pending {
    ticket: Arc<()>,
    offer: IncomingOffer,
    peer: Peer,
    created: Instant,
    decision: Option<oneshot::Sender<Vec<String>>>,
}

struct PendingGuard {
    state: Arc<Inner>,
    id: String,
    ticket: Arc<()>,
}

impl Drop for PendingGuard {
    fn drop(&mut self) {
        let state = self.state.clone();
        let id = self.id.clone();
        let ticket = self.ticket.clone();
        tokio::spawn(async move {
            let mut transfers = state.transfers.lock().await;
            if remove_pending(&mut transfers, &id, &ticket) {
                emit(
                    &state,
                    LanEvent::OfferClosed {
                        id,
                        reason: "disconnected".into(),
                    },
                );
            }
        });
    }
}

fn remove_pending(transfers: &mut Transfers, id: &str, ticket: &Arc<()>) -> bool {
    if transfers
        .pending
        .get(id)
        .is_some_and(|pending| Arc::ptr_eq(&pending.ticket, ticket))
    {
        transfers.pending.remove(id);
        true
    } else {
        false
    }
}

struct Slot {
    info: OfferedFile,
    token: Option<[u8; 32]>,
    status: FileStatus,
    outcome: Option<FileOutcome>,
}

struct Session {
    ticket: Arc<()>,
    peer: Peer,
    created: Instant,
    cancelled: CancellationToken,
    files: BTreeMap<String, Slot>,
}

#[derive(Default)]
struct Transfers {
    pending: BTreeMap<String, Pending>,
    sessions: BTreeMap<String, Session>,
    outgoing: BTreeMap<String, CancellationToken>,
    outgoing_reports: BTreeMap<String, TransferReport>,
    reports: Vec<TransferReport>,
}

impl Transfers {
    /// Transfer ids share one local namespace across both directions and the
    /// retained terminal history. A peer cannot choose another local job's id.
    fn contains_id(&self, id: &str) -> bool {
        self.pending.contains_key(id)
            || self.sessions.contains_key(id)
            || self.outgoing.contains_key(id)
            || self.outgoing_reports.contains_key(id)
            || self.reports.iter().any(|report| report.id == id)
    }
}

struct Inner {
    config: LanConfig,
    identity: Identity,
    info: Info,
    registry: Mutex<DeviceRegistry>,
    discovery_issues: Mutex<discovery::Issues>,
    transfers: Mutex<Transfers>,
    events: broadcast::Sender<LanEvent>,
    shutdown: CancellationToken,
    uploads: Semaphore,
    outbound: Semaphore,
    outgoing_changed: tokio::sync::Notify,
}

/// Owned service handle. Call shutdown when the native application exits.
pub struct LanNode {
    inner: Arc<Inner>,
    tasks: std::sync::Mutex<Vec<JoinHandle<()>>>,
}

impl LanNode {
    pub async fn start(config: LanConfig, identity: Identity) -> Result<Self> {
        if config.alias.trim().is_empty()
            || config.alias.len() > 128
            || config.alias.chars().any(char::is_control)
            || config.offer_timeout.is_zero()
            || config.offer_timeout > Duration::from_secs(300)
            || config.transfer_timeout.is_zero()
            || config.transfer_timeout > Duration::from_secs(3600)
        {
            return Err(Error::Invalid("invalid LAN configuration".into()));
        }
        tokio::fs::create_dir_all(&config.receive_dir).await?;
        if tokio::fs::symlink_metadata(&config.receive_dir)
            .await?
            .file_type()
            .is_symlink()
        {
            return Err(Error::Invalid(
                "receive directory cannot be a symlink".into(),
            ));
        }
        let receive_dir = tokio::fs::canonicalize(&config.receive_dir).await?;
        let config = LanConfig {
            receive_dir,
            ..config
        };
        let discovery_socket = config
            .discovery
            .as_ref()
            .map(discovery::socket)
            .transpose()?;
        let listener = TcpListener::bind(config.bind).await?;
        let port = listener.local_addr()?.port();
        let info = Info {
            protocol: PROTOCOL.into(),
            alias: config.alias.clone(),
            fingerprint: identity.fingerprint(),
            port,
        };
        let ttl = config
            .discovery
            .as_ref()
            .map_or(Duration::from_secs(15), |value| value.ttl);
        let (events, _) = broadcast::channel(256);
        let inner = Arc::new(Inner {
            registry: Mutex::new(DeviceRegistry::new(info.fingerprint.clone(), ttl)),
            discovery_issues: Mutex::new(discovery::Issues::default()),
            config,
            identity,
            info,
            transfers: Mutex::new(Transfers::default()),
            events,
            shutdown: CancellationToken::new(),
            uploads: Semaphore::new(2),
            outbound: Semaphore::new(2),
            outgoing_changed: tokio::sync::Notify::new(),
        });
        let tls = TlsAcceptor::from(inner.identity.server_config()?);
        let server = inner.clone();
        let serve = tokio::spawn(async move {
            let connections = Arc::new(Semaphore::new(16));
            let mut running = tokio::task::JoinSet::new();
            loop {
                let accepted = tokio::select! {
                    _ = server.shutdown.cancelled() => break,
                    _ = running.join_next(), if !running.is_empty() => continue,
                    value = listener.accept() => value,
                };
                let Ok((socket, address)) = accepted else {
                    break;
                };
                if !local_address(address.ip(), server.config.allow_loopback) {
                    continue;
                }
                let Ok(permit) = connections.clone().try_acquire_owned() else {
                    continue;
                };
                let tls = tls.clone();
                let state = server.clone();
                running.spawn(async move {
                    let _permit = permit;
                    let Ok(Ok(stream)) = timeout(Duration::from_secs(5), tls.accept(socket)).await
                    else {
                        return;
                    };
                    let Some(cert) = stream
                        .get_ref()
                        .1
                        .peer_certificates()
                        .and_then(|certs| certs.first())
                    else {
                        return;
                    };
                    let peer = Peer {
                        fingerprint: hex(&Sha256::digest(cert.as_ref())),
                        ip: address.ip(),
                    };
                    let app = routes(state.clone()).layer(Extension(peer));
                    let mut http = hyper::server::conn::http1::Builder::new();
                    http.keep_alive(false);
                    let connection =
                        http.serve_connection(TokioIo::new(stream), TowerToHyperService::new(app));
                    tokio::select! { _ = state.shutdown.cancelled() => {}, _ = timeout(state.config.transfer_timeout + state.config.offer_timeout, connection) => {} }
                });
            }
            running.abort_all();
            while running.join_next().await.is_some() {}
        });
        let cleanup_state = inner.clone();
        let cleanup = tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_secs(1));
            loop {
                tokio::select! { _ = cleanup_state.shutdown.cancelled() => break, _ = interval.tick() => {} }
                cleanup(&cleanup_state).await;
            }
        });
        let mut tasks = vec![serve, cleanup];
        if let (Some(config), Some(socket)) = (inner.config.discovery.clone(), discovery_socket) {
            tasks.push(tokio::spawn(discover(inner.clone(), socket, config)));
        }
        Ok(Self {
            inner,
            tasks: std::sync::Mutex::new(tasks),
        })
    }

    pub fn local_device(&self) -> Device {
        Device {
            fingerprint: self.inner.info.fingerprint.clone(),
            alias: self.inner.info.alias.clone(),
            address: SocketAddr::new(self.inner.config.bind.ip(), self.inner.info.port),
            last_seen_ms: 0,
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<LanEvent> {
        self.inner.events.subscribe()
    }

    /// Current local UDP errors, including failures before a listener subscribed.
    /// An empty snapshot means no observed I/O failure, not confirmed reachability.
    pub async fn discovery_issues(&self) -> Vec<DiscoveryIssue> {
        self.inner.discovery_issues.lock().await.snapshot()
    }

    pub async fn devices(&self) -> Vec<Device> {
        let mut registry = self.inner.registry.lock().await;
        let expired = registry.expire(Instant::now());
        let devices = registry.devices();
        if expired {
            emit(
                &self.inner,
                LanEvent::DevicesChanged {
                    devices: devices.clone(),
                },
            );
        }
        devices
    }

    pub async fn pending_offers(&self) -> Vec<IncomingOffer> {
        self.inner
            .transfers
            .lock()
            .await
            .pending
            .values()
            .map(|pending| pending.offer.clone())
            .collect()
    }

    pub async fn reports(&self) -> Vec<TransferReport> {
        self.inner.transfers.lock().await.reports.clone()
    }

    /// Empty selection rejects; unknown or duplicate ids never authorize a file.
    pub async fn respond(&self, id: &str, selected: Vec<String>) -> Result<()> {
        let mut transfers = self.inner.transfers.lock().await;
        let pending = transfers
            .pending
            .get(id)
            .ok_or_else(|| Error::Invalid("offer is no longer pending".into()))?;
        let unique = selected.iter().collect::<BTreeSet<_>>();
        if unique.len() != selected.len()
            || selected
                .iter()
                .any(|id| !pending.offer.files.iter().any(|file| &file.id == id))
        {
            return Err(Error::Invalid("invalid selected files".into()));
        }
        transfers
            .pending
            .get_mut(id)
            .expect("checked pending offer")
            .decision
            .take()
            .ok_or_else(|| Error::Invalid("offer already answered".into()))?
            .send(selected)
            .map_err(|_| Error::Cancelled)
    }

    pub async fn cancel(&self, id: &str) -> Result<()> {
        let mut transfers = self.inner.transfers.lock().await;
        if let Some(token) = transfers.outgoing.get(id) {
            token.cancel();
            return Ok(());
        }
        if let Some(session) = transfers.sessions.get(id) {
            session.cancelled.cancel();
            cancel_session(&self.inner, &mut transfers, id, "CANCELLED");
            return Ok(());
        }
        if transfers.pending.remove(id).is_some() {
            emit(
                &self.inner,
                LanEvent::OfferClosed {
                    id: id.into(),
                    reason: "cancelled".into(),
                },
            );
            return Ok(());
        }
        Err(Error::Invalid("unknown transfer".into()))
    }

    pub async fn send(
        &self,
        peer: Device,
        paths: Vec<PathBuf>,
        cancellation: CancellationToken,
    ) -> Result<TransferReport> {
        let _permit = self.inner.outbound.try_acquire().map_err(|_| Error::Busy)?;
        let devices = self.devices().await;
        if !devices
            .iter()
            .any(|known| known.fingerprint == peer.fingerprint && known.address == peer.address)
        {
            return Err(Error::Invalid(
                "device is not currently TLS-verified by discovery".into(),
            ));
        }
        if paths.is_empty() || paths.len() > MAX_FILES {
            return Err(Error::Invalid("choose between 1 and 32 files".into()));
        }
        let mut plans = Vec::new();
        for path in paths {
            let name = path
                .file_name()
                .and_then(|name| name.to_str())
                .filter(|name| valid_name(name))
                .ok_or_else(|| Error::Invalid("unsafe or unsupported filename".into()))?
                .to_owned();
            let metadata = tokio::fs::symlink_metadata(&path).await?;
            if !metadata.is_file() || metadata.len() > MAX_FILE_SIZE {
                return Err(Error::Invalid(
                    "source is not a regular file of at most 300 MB".into(),
                ));
            }
            plans.push((
                PlannedFile {
                    id: random_id()?,
                    name,
                    size: metadata.len(),
                },
                path,
            ));
        }
        let local = CancellationToken::new();
        let id = {
            let mut transfers = self.inner.transfers.lock().await;
            let id = loop {
                let candidate = random_id()?;
                if !transfers.contains_id(&candidate) {
                    break candidate;
                }
            };
            transfers.outgoing.insert(id.clone(), local.clone());
            transfers.outgoing_reports.insert(
                id.clone(),
                TransferReport {
                    id: id.clone(),
                    files: plans
                        .iter()
                        .map(|plan| FileOutcome {
                            id: plan.0.id.clone(),
                            name: plan.0.name.clone(),
                            status: FileStatus::Pending,
                            bytes: 0,
                            sha256: String::new(),
                            path: None,
                            error: None,
                        })
                        .collect(),
                },
            );
            id
        };
        emit(
            &self.inner,
            LanEvent::TransferStarted {
                id: id.clone(),
                peer: peer.clone(),
                files: plans.iter().map(|(plan, _)| plan.clone()).collect(),
                direction: Direction::Send,
            },
        );
        let result = tokio::select! {
            biased;
            _ = self.inner.shutdown.cancelled() => Err(Error::Cancelled),
            _ = cancellation.cancelled() => Err(Error::Cancelled),
            _ = local.cancelled() => Err(Error::Cancelled),
            value = send_files(&self.inner, &peer, &id, plans) => value,
        };
        if result.is_err() {
            let _ = remote_cancel(&self.inner, &peer, &id).await;
        }
        let mut transfers = self.inner.transfers.lock().await;
        transfers.outgoing.remove(&id);
        self.inner.outgoing_changed.notify_waiters();
        if let Some(mut report) = transfers.outgoing_reports.remove(&id)
            && let Err(ref error) = result
        {
            for file in &mut report.files {
                if !matches!(
                    file.status,
                    FileStatus::Received | FileStatus::Skipped | FileStatus::Failed
                ) {
                    file.status = if matches!(error, Error::Cancelled) {
                        FileStatus::Cancelled
                    } else if matches!(error, Error::Rejected) {
                        FileStatus::Skipped
                    } else {
                        FileStatus::Failed
                    };
                    file.error = Some(
                        if matches!(error, Error::Cancelled) {
                            "CANCELLED"
                        } else if matches!(error, Error::Rejected) {
                            "REJECTED"
                        } else {
                            "TRANSFER_FAILED"
                        }
                        .into(),
                    );
                    emit(
                        &self.inner,
                        LanEvent::FileFinished {
                            transfer_id: id.clone(),
                            file: file.clone(),
                        },
                    );
                }
            }
            push_report(&self.inner, &mut transfers, report);
        }
        drop(transfers);
        result
    }

    pub async fn shutdown(&self) {
        self.inner.shutdown.cancel();
        {
            let mut transfers = self.inner.transfers.lock().await;
            let ids = transfers.sessions.keys().cloned().collect::<Vec<_>>();
            for id in ids {
                cancel_session(&self.inner, &mut transfers, &id, "CANCELLED");
            }
            for token in transfers.outgoing.values() {
                token.cancel();
            }
            for id in transfers.pending.keys() {
                emit(
                    &self.inner,
                    LanEvent::OfferClosed {
                        id: id.clone(),
                        reason: "cancelled".into(),
                    },
                );
            }
            transfers.pending.clear();
        }
        let tasks = std::mem::take(
            &mut *self
                .tasks
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner),
        );
        for task in tasks {
            let _ = task.await;
        }
        // send() futures belong to their callers; allow their cancellation epilogues
        // (including the bounded remote cancel request) to finish before quit returns.
        let deadline = Instant::now() + Duration::from_secs(6);
        loop {
            let changed = self.inner.outgoing_changed.notified();
            if self.inner.transfers.lock().await.outgoing.is_empty() {
                break;
            }
            if timeout(deadline.saturating_duration_since(Instant::now()), changed)
                .await
                .is_err()
            {
                break;
            }
        }
    }
}

impl Drop for LanNode {
    fn drop(&mut self) {
        self.inner.shutdown.cancel();
        for task in self
            .tasks
            .get_mut()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
        {
            task.abort();
        }
    }
}

fn emit(state: &Inner, event: LanEvent) {
    let _ = state.events.send(event);
}

fn progress_due(last: &mut Option<Instant>, bytes: u64, total: u64) -> bool {
    let now = Instant::now();
    if bytes == total
        || last.is_none_or(|previous| {
            now.saturating_duration_since(previous) >= Duration::from_millis(100)
        })
    {
        *last = Some(now);
        true
    } else {
        false
    }
}

fn client(state: &Inner, fingerprint: &str, duration: Duration) -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .use_preconfigured_tls((*state.identity.client_config(fingerprint)?).clone())
        .https_only(true)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(5))
        .timeout(duration)
        .pool_max_idle_per_host(0)
        .build()
        .map_err(|_| Error::Tls("cannot construct pinned HTTPS client".into()))
}

fn url(peer: &Device, path: &str) -> String {
    format!("https://{}{API}/{path}", peer.address)
}

async fn json<T: DeserializeOwned>(response: reqwest::Response) -> Result<T> {
    let mut stream = response.bytes_stream();
    let mut body = Vec::new();
    while let Some(bytes) = stream.next().await {
        let bytes = bytes.map_err(|_| Error::Http("response body failed".into()))?;
        if body.len() + bytes.len() > MAX_CONTROL {
            return Err(Error::Invalid("oversized control response".into()));
        }
        body.extend_from_slice(&bytes);
    }
    serde_json::from_slice(&body).map_err(|_| Error::Invalid("invalid control response".into()))
}

async fn discovery_io_result<T>(
    state: &Inner,
    stage: discovery::IoStage,
    result: &std::io::Result<T>,
) {
    let mut issues = state.discovery_issues.lock().await;
    if let Some(issues) = issues.update(stage, result.as_ref().err()) {
        // Publish under the state lock so event order matches snapshot order.
        emit(state, LanEvent::DiscoveryChanged { issues });
    }
}

async fn discover(state: Arc<Inner>, socket: impl discovery::DatagramIo, config: DiscoveryConfig) {
    let mut interval = tokio::time::interval(config.interval);
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    let registrations = Arc::new(Semaphore::new(4));
    let mut data = [0_u8; 2049];
    let mut running = tokio::task::JoinSet::new();
    let mut attempted = BTreeMap::<IpAddr, Instant>::new();
    let mut receive_backoff = discovery::ReceiveBackoff::default();
    loop {
        tokio::select! {
            _ = state.shutdown.cancelled() => break,
            _ = running.join_next(), if !running.is_empty() => {},
            _ = interval.tick() => {
                if let Ok(data) = serde_json::to_vec(&Announcement { info: state.info.clone(), announce: true }) {
                    let sent = tokio::select! {
                        _ = state.shutdown.cancelled() => break,
                        sent = socket.send_to(&data, SocketAddr::from((config.group, config.port))) => sent,
                    };
                    discovery_io_result(&state, discovery::IoStage::Send, &sent).await;
                }
            }
            received = async {
                receive_backoff.ready().await;
                socket.recv_from(&mut data).await
            } => {
                discovery_io_result(&state, discovery::IoStage::Receive, &received).await;
                let (size, source) = match received {
                    Ok(received) => {
                        receive_backoff.recovered();
                        received
                    }
                    Err(_) => {
                        // Delay only the receive branch; announcements, workers
                        // and shutdown stay live while a persistent error backs off.
                        receive_backoff.failed();
                        continue;
                    }
                };
                if size > 2048 || !local_address(source.ip(), state.config.allow_loopback) { continue; }
                let Ok(message) = serde_json::from_slice::<Announcement>(&data[..size]) else { continue; };
                if validate_info(&message.info).is_err() || message.info.fingerprint == state.info.fingerprint { continue; }
                let now = Instant::now();
                attempted.retain(|_, when| now.saturating_duration_since(*when) < config.ttl);
                if attempted.get(&source.ip()).is_some_and(|when| now.saturating_duration_since(*when) < config.interval) || (attempted.len() >= 128 && !attempted.contains_key(&source.ip())) { continue; }
                let Ok(permit) = registrations.clone().try_acquire_owned() else { continue; };
                attempted.insert(source.ip(), now);
                let state = state.clone();
                running.spawn(async move {
                    let _permit = permit;
                    let peer = Device { fingerprint: message.info.fingerprint, alias: message.info.alias, address: SocketAddr::new(source.ip(), message.info.port), last_seen_ms: 0 };
                    let result = async {
                        let response = client(&state, &peer.fingerprint, Duration::from_secs(5))?.post(url(&peer, "register")).json(&state.info).send().await.map_err(|_| Error::Http("register failed".into()))?;
                        if !response.status().is_success() { return Err(Error::Http("register rejected".into())); }
                        let info: Info = json(response).await?;
                        validate_info(&info)?;
                        if info.fingerprint != peer.fingerprint || info.port != peer.address.port() { return Err(Error::Invalid("registered identity changed".into())); }
                        let mut registry = state.registry.lock().await;
                        if registry.verified(&info, source.ip(), Instant::now())? { emit(&state, LanEvent::DevicesChanged { devices: registry.devices() }); }
                        Ok::<_, Error>(())
                    };
                    tokio::select! { _ = state.shutdown.cancelled() => {}, _ = result => {} }
                });
            }
        }
    }
    running.abort_all();
    while running.join_next().await.is_some() {}
}

async fn cleanup(state: &Inner) {
    let now = Instant::now();
    let mut registry = state.registry.lock().await;
    if registry.expire(now) {
        emit(
            state,
            LanEvent::DevicesChanged {
                devices: registry.devices(),
            },
        );
    }
    drop(registry);
    let mut transfers = state.transfers.lock().await;
    transfers.pending.retain(|id, pending| {
        let keep = now.saturating_duration_since(pending.created) < state.config.offer_timeout;
        if !keep {
            emit(
                state,
                LanEvent::OfferClosed {
                    id: id.clone(),
                    reason: "expired".into(),
                },
            );
        }
        keep
    });
    let expired = transfers
        .sessions
        .iter()
        .filter(|(_, session)| {
            now.saturating_duration_since(session.created) >= state.config.transfer_timeout
        })
        .map(|(id, _)| id.clone())
        .collect::<Vec<_>>();
    for id in expired {
        cancel_session(state, &mut transfers, &id, "TIMEOUT");
    }
}

fn cancel_session(state: &Inner, transfers: &mut Transfers, id: &str, reason: &str) {
    if let Some(session) = transfers.sessions.remove(id) {
        session.cancelled.cancel();
        let report = TransferReport {
            id: id.into(),
            files: session
                .files
                .into_values()
                .map(|slot| {
                    if let Some(outcome) = slot.outcome {
                        return outcome;
                    }
                    let status = if slot.status == FileStatus::Skipped {
                        FileStatus::Skipped
                    } else if reason == "CANCELLED" {
                        FileStatus::Cancelled
                    } else {
                        FileStatus::Failed
                    };
                    let outcome = FileOutcome {
                        id: slot.info.id,
                        name: slot.info.name,
                        status,
                        bytes: 0,
                        sha256: slot.info.sha256,
                        path: None,
                        error: (status != FileStatus::Skipped).then(|| reason.into()),
                    };
                    emit(
                        state,
                        LanEvent::FileFinished {
                            transfer_id: id.into(),
                            file: outcome.clone(),
                        },
                    );
                    outcome
                })
                .collect(),
        };
        push_report(state, transfers, report);
    }
}

#[derive(Clone, Copy)]
struct ApiError(StatusCode, &'static str);
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, Json(serde_json::json!({"error":self.1}))).into_response()
    }
}
type ApiResult<T> = std::result::Result<T, ApiError>;
fn bad() -> ApiError {
    ApiError(StatusCode::BAD_REQUEST, "INVALID_REQUEST")
}
fn denied() -> ApiError {
    ApiError(StatusCode::FORBIDDEN, "NOT_AUTHORIZED")
}

fn routes(state: Arc<Inner>) -> Router {
    Router::new()
        .route(&format!("{API}/register"), post(register))
        .route(&format!("{API}/prepare"), post(prepare))
        .route(&format!("{API}/cancel/{{id}}"), post(cancel_remote))
        .layer(DefaultBodyLimit::max(MAX_CONTROL))
        .route(
            &format!("{API}/upload/{{id}}/{{file}}"),
            post(upload).layer(DefaultBodyLimit::disable()),
        )
        .with_state(state)
}

fn bound(info: &Info, peer: &Peer) -> ApiResult<()> {
    validate_info(info).map_err(|_| bad())?;
    if info.fingerprint != peer.fingerprint {
        return Err(denied());
    }
    Ok(())
}

async fn register(
    State(state): State<Arc<Inner>>,
    Extension(peer): Extension<Peer>,
    Json(info): Json<Info>,
) -> ApiResult<Json<Info>> {
    bound(&info, &peer)?;
    let mut registry = state.registry.lock().await;
    if registry
        .verified(&info, peer.ip, Instant::now())
        .map_err(|_| ApiError(StatusCode::TOO_MANY_REQUESTS, "CAPACITY"))?
    {
        emit(
            &state,
            LanEvent::DevicesChanged {
                devices: registry.devices(),
            },
        );
    }
    Ok(Json(state.info.clone()))
}

async fn prepare(
    State(state): State<Arc<Inner>>,
    Extension(peer): Extension<Peer>,
    Json(request): Json<Prepare>,
) -> ApiResult<Json<Grant>> {
    bound(&request.info, &peer)?;
    if !valid_id(&request.id) || request.files.is_empty() || request.files.len() > MAX_FILES {
        return Err(bad());
    }
    let mut ids = BTreeSet::new();
    if request.files.iter().any(|file| {
        !valid_id(&file.id)
            || !ids.insert(file.id.clone())
            || !valid_name(&file.name)
            || file.size > MAX_FILE_SIZE
            || !valid_id(&file.sha256)
    }) {
        return Err(bad());
    }
    let (decision, response) = oneshot::channel();
    let ticket = Arc::new(());
    let offer = IncomingOffer {
        id: request.id.clone(),
        peer: Device {
            fingerprint: peer.fingerprint.clone(),
            alias: request.info.alias,
            address: SocketAddr::new(peer.ip, request.info.port),
            last_seen_ms: 0,
        },
        files: request.files.clone(),
    };
    {
        let mut transfers = state.transfers.lock().await;
        if transfers.pending.len() + transfers.sessions.len() >= 4
            || transfers.contains_id(&request.id)
        {
            return Err(ApiError(StatusCode::CONFLICT, "BUSY"));
        }
        transfers.pending.insert(
            request.id.clone(),
            Pending {
                ticket: ticket.clone(),
                offer: offer.clone(),
                peer: peer.clone(),
                created: Instant::now(),
                decision: Some(decision),
            },
        );
    }
    let _pending_guard = PendingGuard {
        state: state.clone(),
        id: request.id.clone(),
        ticket: ticket.clone(),
    };
    emit(&state, LanEvent::OfferReceived { offer });
    let decision = tokio::select! {
        _ = state.shutdown.cancelled() => Err(denied()),
        result = timeout(state.config.offer_timeout, response) => match result {
            Ok(Ok(selected)) => Ok(selected),
            Ok(Err(_)) => Err(ApiError(StatusCode::CONFLICT, "OFFER_CLOSED")),
            Err(_) => Err(ApiError(StatusCode::REQUEST_TIMEOUT, "OFFER_TIMEOUT")),
        },
    };
    let selected = match decision {
        Ok(selected) => selected,
        Err(error) => {
            if remove_pending(&mut *state.transfers.lock().await, &request.id, &ticket) {
                emit(
                    &state,
                    LanEvent::OfferClosed {
                        id: request.id.clone(),
                        reason: if error.0 == StatusCode::REQUEST_TIMEOUT {
                            "expired"
                        } else {
                            "disconnected"
                        }
                        .into(),
                    },
                );
            }
            return Err(error);
        }
    };
    if selected.is_empty() {
        if !remove_pending(&mut *state.transfers.lock().await, &request.id, &ticket) {
            return Err(denied());
        }
        emit(
            &state,
            LanEvent::OfferClosed {
                id: request.id,
                reason: "rejected".into(),
            },
        );
        return Err(ApiError(StatusCode::FORBIDDEN, "REJECTED"));
    }
    let mut grant = Grant {
        id: request.id.clone(),
        files: BTreeMap::new(),
    };
    let mut files = BTreeMap::new();
    for file in request.files {
        let approved = selected.contains(&file.id);
        let token = if approved {
            let token = random_id()
                .map_err(|_| ApiError(StatusCode::INTERNAL_SERVER_ERROR, "RANDOM_FAILED"))?;
            let digest: [u8; 32] = Sha256::digest(token.as_bytes()).into();
            grant.files.insert(file.id.clone(), token);
            Some(digest)
        } else {
            None
        };
        files.insert(
            file.id.clone(),
            Slot {
                info: file,
                token,
                status: if approved {
                    FileStatus::Pending
                } else {
                    FileStatus::Skipped
                },
                outcome: None,
            },
        );
    }
    let mut transfers = state.transfers.lock().await;
    // Cancel can remove pending after the UI responds but before this handler resumes.
    if !remove_pending(&mut transfers, &request.id, &ticket) || state.shutdown.is_cancelled() {
        return Err(denied());
    }
    transfers.sessions.insert(
        request.id.clone(),
        Session {
            ticket,
            peer,
            created: Instant::now(),
            cancelled: CancellationToken::new(),
            files,
        },
    );
    emit(
        &state,
        LanEvent::OfferClosed {
            id: request.id,
            reason: "accepted".into(),
        },
    );
    Ok(Json(grant))
}

async fn cancel_remote(
    State(state): State<Arc<Inner>>,
    Extension(peer): Extension<Peer>,
    AxumPath(id): AxumPath<String>,
) -> ApiResult<StatusCode> {
    let mut transfers = state.transfers.lock().await;
    if let Some(pending) = transfers.pending.get(&id) {
        if pending.peer.fingerprint != peer.fingerprint || pending.peer.ip != peer.ip {
            return Err(denied());
        }
        transfers.pending.remove(&id);
        emit(
            &state,
            LanEvent::OfferClosed {
                id,
                reason: "cancelled".into(),
            },
        );
        return Ok(StatusCode::OK);
    }
    let session = transfers.sessions.get(&id).ok_or_else(denied)?;
    if session.peer.fingerprint != peer.fingerprint || session.peer.ip != peer.ip {
        return Err(denied());
    }
    session.cancelled.cancel();
    cancel_session(&state, &mut transfers, &id, "CANCELLED");
    Ok(StatusCode::OK)
}

async fn upload(
    State(state): State<Arc<Inner>>,
    Extension(peer): Extension<Peer>,
    AxumPath((id, file_id)): AxumPath<(String, String)>,
    headers: HeaderMap,
    body: Body,
) -> ApiResult<Json<UploadReceipt>> {
    let _permit = state
        .uploads
        .try_acquire()
        .map_err(|_| ApiError(StatusCode::TOO_MANY_REQUESTS, "CAPACITY"))?;
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .filter(|token| valid_id(token))
        .ok_or_else(denied)?;
    let digest: [u8; 32] = Sha256::digest(token.as_bytes()).into();
    let (file, cancelled, ticket) = {
        let mut transfers = state.transfers.lock().await;
        let session = transfers.sessions.get_mut(&id).ok_or_else(denied)?;
        if session.cancelled.is_cancelled()
            || session.peer.fingerprint != peer.fingerprint
            || session.peer.ip != peer.ip
        {
            return Err(denied());
        }
        let slot = session.files.get_mut(&file_id).ok_or_else(denied)?;
        if slot.status != FileStatus::Pending
            || !slot
                .token
                .is_some_and(|expected| bool::from(expected.ct_eq(&digest)))
        {
            return Err(denied());
        }
        if headers
            .get(header::CONTENT_LENGTH)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok())
            != Some(slot.info.size)
        {
            return Err(bad());
        }
        slot.status = FileStatus::Receiving;
        (
            slot.info.clone(),
            session.cancelled.clone(),
            session.ticket.clone(),
        )
    };
    let result = receive_file(&state, &id, &file, body, &cancelled, &ticket).await;
    match result {
        Ok(receipt) => Ok(Json(receipt)),
        Err(error) => {
            let status = if matches!(error, Error::Cancelled) {
                FileStatus::Cancelled
            } else {
                FileStatus::Failed
            };
            let code = match error {
                Error::Invalid(_) => "INTEGRITY_ERROR",
                Error::Cancelled => "CANCELLED",
                Error::Timeout => "TIMEOUT",
                _ => "SAVE_UNAVAILABLE",
            };
            let outcome = FileOutcome {
                id: file.id.clone(),
                name: file.name.clone(),
                status,
                bytes: 0,
                sha256: file.sha256.clone(),
                path: None,
                error: Some(code.into()),
            };
            record(&state, &id, &ticket, outcome).await;
            Err(ApiError(
                if code == "INTEGRITY_ERROR" {
                    StatusCode::UNPROCESSABLE_ENTITY
                } else {
                    StatusCode::BAD_REQUEST
                },
                code,
            ))
        }
    }
}

async fn receive_file(
    state: &Inner,
    id: &str,
    info: &OfferedFile,
    body: Body,
    cancelled: &CancellationToken,
    ticket: &Arc<()>,
) -> Result<UploadReceipt> {
    let mut temporary = tempfile::Builder::new()
        .prefix(".quick-transfer-")
        .tempfile_in(&state.config.receive_dir)?;
    let mut output = File::from_std(temporary.reopen()?);
    let mut stream = body.into_data_stream();
    let mut bytes = 0_u64;
    let mut hash = Sha256::new();
    let mut last_progress = None;
    while let Some(chunk) = tokio::select! {
        biased;
        _ = cancelled.cancelled() => return Err(Error::Cancelled),
        _ = state.shutdown.cancelled() => return Err(Error::Cancelled),
        chunk = timeout(IDLE_TIMEOUT, stream.next()) => chunk.map_err(|_| Error::Timeout)?,
    } {
        let chunk = chunk.map_err(|_| Error::Http("upload body interrupted".into()))?;
        bytes = bytes
            .checked_add(chunk.len() as u64)
            .filter(|bytes| *bytes <= info.size && *bytes <= MAX_FILE_SIZE)
            .ok_or_else(|| Error::Invalid("received length exceeded declaration".into()))?;
        output.write_all(&chunk).await?;
        if cancelled.is_cancelled() || state.shutdown.is_cancelled() {
            return Err(Error::Cancelled);
        }
        hash.update(&chunk);
        if progress_due(&mut last_progress, bytes, info.size) {
            emit(
                state,
                LanEvent::FileProgress {
                    transfer_id: id.into(),
                    file_id: info.id.clone(),
                    name: info.name.clone(),
                    status: FileStatus::Receiving,
                    bytes,
                    total: info.size,
                },
            );
        }
    }
    let actual = hex(&hash.finalize());
    if bytes != info.size || actual != info.sha256 {
        return Err(Error::Invalid("received hash or length mismatch".into()));
    }
    output.flush().await?;
    output.sync_all().await?;
    drop(output);
    // Commit and cancellation are ordered under the same lock. Completed files survive cancel.
    let mut transfers = state.transfers.lock().await;
    let session = transfers.sessions.get(id).ok_or(Error::Cancelled)?;
    if !Arc::ptr_eq(ticket, &session.ticket)
        || cancelled.is_cancelled()
        || state.shutdown.is_cancelled()
        || !session
            .files
            .get(&info.id)
            .is_some_and(|slot| slot.status == FileStatus::Receiving)
    {
        return Err(Error::Cancelled);
    }
    let mut saved = None;
    for suffix in 0..1000 {
        let name = if suffix == 0 {
            info.name.clone()
        } else {
            let path = std::path::Path::new(&info.name);
            match (
                path.file_stem().and_then(|value| value.to_str()),
                path.extension().and_then(|value| value.to_str()),
            ) {
                (Some(stem), Some(extension)) => format!("{stem} ({suffix}).{extension}"),
                _ => format!("{} ({suffix})", info.name),
            }
        };
        let destination = state.config.receive_dir.join(name);
        match temporary.persist_noclobber(&destination) {
            Ok(_) => {
                saved = Some(destination);
                break;
            }
            Err(error) if error.error.kind() == std::io::ErrorKind::AlreadyExists => {
                temporary = error.file
            }
            Err(error) => return Err(Error::Io(error.error)),
        }
    }
    let path = saved.ok_or_else(|| Error::Invalid("no free destination filename".into()))?;
    let outcome = FileOutcome {
        id: info.id.clone(),
        name: info.name.clone(),
        status: FileStatus::Received,
        bytes,
        sha256: actual.clone(),
        path: Some(path),
        error: None,
    };
    record_locked(state, &mut transfers, id, outcome);
    Ok(UploadReceipt {
        size: bytes,
        sha256: actual,
    })
}

fn record_locked(state: &Inner, transfers: &mut Transfers, id: &str, outcome: FileOutcome) {
    if let Some(session) = transfers.sessions.get_mut(id) {
        if let Some(slot) = session.files.get_mut(&outcome.id) {
            slot.status = outcome.status;
            slot.outcome = Some(outcome.clone());
        }
        emit(
            state,
            LanEvent::FileFinished {
                transfer_id: id.into(),
                file: outcome,
            },
        );
        if session.files.values().all(|slot| {
            matches!(
                slot.status,
                FileStatus::Received
                    | FileStatus::Failed
                    | FileStatus::Cancelled
                    | FileStatus::Skipped
            )
        }) {
            let report = TransferReport {
                id: id.into(),
                files: session
                    .files
                    .values()
                    .map(|slot| {
                        slot.outcome.clone().unwrap_or_else(|| FileOutcome {
                            id: slot.info.id.clone(),
                            name: slot.info.name.clone(),
                            status: slot.status,
                            bytes: 0,
                            sha256: slot.info.sha256.clone(),
                            path: None,
                            error: None,
                        })
                    })
                    .collect(),
            };
            transfers.sessions.remove(id);
            push_report(state, transfers, report);
        }
    }
}

async fn record(state: &Inner, id: &str, ticket: &Arc<()>, outcome: FileOutcome) {
    let mut transfers = state.transfers.lock().await;
    if transfers
        .sessions
        .get(id)
        .is_some_and(|session| Arc::ptr_eq(ticket, &session.ticket))
    {
        record_locked(state, &mut transfers, id, outcome);
    }
}

fn push_report(state: &Inner, transfers: &mut Transfers, report: TransferReport) {
    transfers.reports.push(report.clone());
    if transfers.reports.len() > 64 {
        transfers.reports.remove(0);
    }
    emit(state, LanEvent::TransferEnded { report });
}

async fn remote_cancel(state: &Inner, peer: &Device, id: &str) -> Result<()> {
    client(state, &peer.fingerprint, Duration::from_secs(5))?
        .post(url(peer, &format!("cancel/{id}")))
        .send()
        .await
        .map_err(|_| Error::Http("cancel failed".into()))?;
    Ok(())
}

async fn open_source(path: PathBuf) -> Result<File> {
    let file = tokio::task::spawn_blocking(move || {
        let mut options = std::fs::OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW);
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.custom_flags(0x0020_0000);
        }
        let file = options.open(path)?;
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if file.metadata()?.file_attributes() & 0x400 != 0 {
                return Err(std::io::Error::other(
                    "source reparse points are not supported",
                ));
            }
        }
        Ok::<_, std::io::Error>(file)
    })
    .await
    .map_err(|_| Error::Io(std::io::Error::other("source open failed")))??;
    Ok(File::from_std(file))
}

async fn send_files(
    state: &Inner,
    peer: &Device,
    id: &str,
    paths: Vec<(PlannedFile, PathBuf)>,
) -> Result<TransferReport> {
    let mut sources = Vec::new();
    for (plan, path) in paths {
        let name = plan.name;
        if tokio::fs::symlink_metadata(&path)
            .await?
            .file_type()
            .is_symlink()
        {
            return Err(Error::Invalid("source symlinks are not supported".into()));
        }
        let mut file = open_source(path).await?;
        let metadata = file.metadata().await?;
        if !metadata.is_file() || metadata.len() != plan.size {
            return Err(Error::Invalid("source changed after selection".into()));
        }
        let file_id = plan.id;
        let mut hash = Sha256::new();
        let mut buffer = [0_u8; 65_536];
        let mut bytes = 0_u64;
        let mut last_progress = None;
        loop {
            let read = file.read(&mut buffer).await?;
            if read == 0 {
                break;
            }
            bytes += read as u64;
            if bytes > metadata.len() {
                return Err(Error::Invalid("source changed during hashing".into()));
            }
            hash.update(&buffer[..read]);
            if progress_due(&mut last_progress, bytes, metadata.len()) {
                emit(
                    state,
                    LanEvent::FileProgress {
                        transfer_id: id.into(),
                        file_id: file_id.clone(),
                        name: name.clone(),
                        status: FileStatus::Preparing,
                        bytes,
                        total: metadata.len(),
                    },
                );
            }
        }
        if bytes != metadata.len() {
            return Err(Error::Invalid("source changed during hashing".into()));
        }
        file.rewind().await?;
        sources.push((
            OfferedFile {
                id: file_id,
                name,
                size: bytes,
                sha256: hex(&hash.finalize()),
            },
            file,
        ));
    }
    let client = client(
        state,
        &peer.fingerprint,
        state.config.transfer_timeout + state.config.offer_timeout,
    )?;
    let response = client
        .post(url(peer, "prepare"))
        .timeout(state.config.offer_timeout + Duration::from_secs(5))
        .json(&Prepare {
            id: id.into(),
            info: state.info.clone(),
            files: sources.iter().map(|(info, _)| info.clone()).collect(),
        })
        .send()
        .await
        .map_err(|_| Error::Http("prepare failed".into()))?;
    if !response.status().is_success() {
        let status = response.status();
        let body: serde_json::Value = json(response).await?;
        return Err(
            match (
                status,
                body.get("error").and_then(serde_json::Value::as_str),
            ) {
                (reqwest::StatusCode::FORBIDDEN, Some("REJECTED")) => Error::Rejected,
                (reqwest::StatusCode::REQUEST_TIMEOUT, _) => Error::Timeout,
                (reqwest::StatusCode::CONFLICT, Some("OFFER_CLOSED")) => Error::Cancelled,
                _ => Error::Busy,
            },
        );
    }
    let grant: Grant = json(response).await?;
    if grant.id != id
        || grant.files.is_empty()
        || grant.files.iter().any(|(file, token)| {
            !sources.iter().any(|(info, _)| &info.id == file) || !valid_id(token)
        })
    {
        return Err(Error::Invalid("invalid per-file grant".into()));
    }
    let mut report = TransferReport {
        id: id.into(),
        files: Vec::new(),
    };
    let file_count = sources.len();
    for (info, file) in sources {
        let mut outcome = FileOutcome {
            id: info.id.clone(),
            name: info.name.clone(),
            status: FileStatus::Skipped,
            bytes: 0,
            sha256: info.sha256.clone(),
            path: None,
            error: None,
        };
        if let Some(token) = grant.files.get(&info.id) {
            let sent = Arc::new(std::sync::atomic::AtomicU64::new(0));
            let progress = sent.clone();
            let events = state.events.clone();
            let transfer_id = id.to_owned();
            let file_id = info.id.clone();
            let name = info.name.clone();
            let total = info.size;
            let mut last_progress = None;
            let stream =
                ReaderStream::with_capacity(file.take(info.size), 65_536).map_ok(move |bytes| {
                    let count = progress
                        .fetch_add(bytes.len() as u64, std::sync::atomic::Ordering::Relaxed)
                        + bytes.len() as u64;
                    if progress_due(&mut last_progress, count, total) {
                        let _ = events.send(LanEvent::FileProgress {
                            transfer_id: transfer_id.clone(),
                            file_id: file_id.clone(),
                            name: name.clone(),
                            status: FileStatus::Sending,
                            bytes: count,
                            total,
                        });
                    }
                    bytes
                });
            let result = async {
                let response = client
                    .post(url(peer, &format!("upload/{id}/{}", info.id)))
                    .timeout(state.config.transfer_timeout)
                    .bearer_auth(token)
                    .header(header::CONTENT_LENGTH, info.size)
                    .body(reqwest::Body::wrap_stream(stream))
                    .send()
                    .await
                    .map_err(|_| Error::Http("upload interrupted".into()))?;
                if !response.status().is_success() {
                    return Err(Error::Http("receiver did not commit file".into()));
                }
                let receipt: UploadReceipt = json(response).await?;
                if receipt.size != info.size || receipt.sha256 != info.sha256 {
                    return Err(Error::Invalid("invalid receipt".into()));
                }
                Ok::<_, Error>(())
            }
            .await;
            outcome.status = if result.is_ok() {
                FileStatus::Received
            } else {
                FileStatus::Failed
            };
            outcome.bytes = if result.is_ok() {
                info.size
            } else {
                sent.load(std::sync::atomic::Ordering::Relaxed)
            };
            if result.is_err() {
                outcome.error = Some("TRANSFER_FAILED".into());
            }
        }
        let mut transfers = state.transfers.lock().await;
        if let Some(current) = transfers.outgoing_reports.get_mut(id)
            && let Some(file) = current.files.iter_mut().find(|file| file.id == outcome.id)
        {
            *file = outcome.clone();
        }
        emit(
            state,
            LanEvent::FileFinished {
                transfer_id: id.into(),
                file: outcome.clone(),
            },
        );
        report.files.push(outcome);
        if report.files.len() == file_count {
            // No await after the final published file: a late cancel must not
            // change an already completed send into a cancelled return value.
            transfers.outgoing.remove(id);
            transfers.outgoing_reports.remove(id);
            push_report(state, &mut transfers, report.clone());
            state.outgoing_changed.notify_waiters();
        }
    }
    Ok(report)
}

#[cfg(test)]
#[path = "regression_tests.rs"]
mod tests;
