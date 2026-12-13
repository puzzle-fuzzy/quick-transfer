//! 同源 HTTP / WebSocket 适配；服务器只转发短期密文，不落盘保存用户文件。

use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::extract::rejection::JsonRejection;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{ConnectInfo, DefaultBodyLimit, Request, State};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::SinkExt;
use quick_transfer_core::{
    ClientEvent, Error, Handle, MAX_CONTROL_SIZE, MAX_FILE_SIZE, MAX_FILES, MAX_FRAME_SIZE,
    Notification, Rooms, ServerEvent,
};
use serde::Deserialize;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc};
use tokio::time::timeout;
use tower_http::services::{ServeDir, ServeFile};

const WRITE_TIMEOUT: Duration = Duration::from_secs(10);
const AUTH_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_QUEUED_BYTES: usize = 16 * 1024 * 1024;

#[derive(Clone)]
pub struct Config {
    pub bind: SocketAddr,
    pub public_origin: String,
    pub web_dir: PathBuf,
    pub stun_urls: Vec<String>,
    pub trusted_proxies: Vec<IpAddr>,
}

impl Config {
    pub fn from_env() -> Result<Self, String> {
        let bind = std::env::var("QUICK_TRANSFER_BIND")
            .unwrap_or_else(|_| "127.0.0.1:8787".to_owned())
            .parse()
            .map_err(|_| "QUICK_TRANSFER_BIND must be an IP address and port".to_owned())?;
        let public_origin = std::env::var("QUICK_TRANSFER_ORIGIN")
            .unwrap_or_else(|_| "http://127.0.0.1:5173".to_owned());
        let parsed = url::Url::parse(&public_origin)
            .map_err(|_| "QUICK_TRANSFER_ORIGIN must be an HTTP(S) origin".to_owned())?;
        let loopback = parsed
            .host_str()
            .is_some_and(|host| host == "localhost" || host == "127.0.0.1" || host == "[::1]");
        if !matches!(parsed.scheme(), "http" | "https")
            || (parsed.scheme() != "https" && !loopback)
            || parsed.path() != "/"
            || parsed.query().is_some()
            || parsed.fragment().is_some()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
        {
            return Err("QUICK_TRANSFER_ORIGIN must be HTTPS, except on loopback, without a path, credentials or query".to_owned());
        }
        let public_origin = parsed.origin().ascii_serialization();
        let web_dir = std::env::var_os("QUICK_TRANSFER_WEB_DIR")
            .map_or_else(|| PathBuf::from("web/dist"), PathBuf::from);
        let trusted_proxies = match std::env::var("QUICK_TRANSFER_TRUSTED_PROXIES") {
            Ok(value) => parse_trusted_proxies(&value)?,
            Err(std::env::VarError::NotPresent) => Vec::new(),
            Err(std::env::VarError::NotUnicode(_)) => {
                return Err(
                    "QUICK_TRANSFER_TRUSTED_PROXIES must contain comma-separated IP addresses"
                        .to_owned(),
                );
            }
        };
        Ok(Self {
            bind,
            public_origin,
            web_dir,
            stun_urls: vec!["stun:stun.cloudflare.com:3478".to_owned()],
            trusted_proxies,
        })
    }
}

fn parse_trusted_proxies(value: &str) -> Result<Vec<IpAddr>, String> {
    if value.trim().is_empty() {
        return Ok(Vec::new());
    }
    value
        .split(',')
        .map(|address| {
            address.trim().parse().map_err(|_| {
                "QUICK_TRANSFER_TRUSTED_PROXIES must contain comma-separated IP addresses"
                    .to_owned()
            })
        })
        .collect()
}

enum Payload {
    Event(ServerEvent),
    Binary(axum::body::Bytes),
}

struct Outbound {
    payload: Payload,
    // 每个排队帧持有预算，写入完成或连接取消时自动释放。
    _budget: Option<OwnedSemaphorePermit>,
}

type Channel = mpsc::Sender<Outbound>;

pub struct AppState {
    pub config: Config,
    rooms: Mutex<Rooms<Channel>>,
    queue_budget: Arc<Semaphore>,
    sockets: Arc<Semaphore>,
}

impl AppState {
    pub fn new(config: Config) -> Arc<Self> {
        Arc::new(Self {
            config,
            rooms: Mutex::new(Rooms::default()),
            queue_budget: Arc::new(Semaphore::new(MAX_QUEUED_BYTES)),
            sockets: Arc::new(Semaphore::new(256)),
        })
    }
    fn rooms(&self) -> MutexGuard<'_, Rooms<Channel>> {
        self.rooms
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
    fn with_rooms<R>(&self, action: impl FnOnce(&mut Rooms<Channel>) -> R) -> R {
        let mut rooms = self.rooms();
        // 回收及通知与新加入使用同一把锁，避免新配对通知抢在旧成员离开之前。
        notify_members(rooms.expire(Instant::now()));
        action(&mut rooms)
    }
    pub fn expire(&self) {
        self.with_rooms(|_| {});
    }
    pub fn shutdown(&self) {
        let channels = self.rooms().clear();
        notify_closed(channels);
    }
}

fn notify_closed(channels: Vec<Channel>) {
    for channel in channels {
        let _ = channel.try_send(Outbound {
            payload: Payload::Event(ServerEvent::RoomClosed),
            _budget: None,
        });
    }
}

fn notify_members(notifications: Vec<Notification<Channel>>) {
    for notification in notifications {
        let _ = notification.target.try_send(Outbound {
            payload: Payload::Event(notification.event),
            _budget: None,
        });
    }
}

#[derive(Clone, Copy)]
struct ApiError(Error);

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let status = match self.0 {
            Error::InvalidRequest
            | Error::InvalidCode
            | Error::ProtocolError
            | Error::FileTooLarge
            | Error::TooManyFiles
            | Error::TransferLimit => StatusCode::BAD_REQUEST,
            Error::RoomNotFound => StatusCode::NOT_FOUND,
            Error::RoomExpired => StatusCode::GONE,
            Error::RoomFull | Error::PeerUnavailable => StatusCode::CONFLICT,
            Error::Forbidden => StatusCode::FORBIDDEN,
            Error::Unauthorized => StatusCode::UNAUTHORIZED,
            Error::RateLimited => StatusCode::TOO_MANY_REQUESTS,
            Error::ServerBusy => StatusCode::SERVICE_UNAVAILABLE,
            Error::InternalError => StatusCode::INTERNAL_SERVER_ERROR,
        };
        (
            status,
            Json(serde_json::json!({ "error": self.0.to_string() })),
        )
            .into_response()
    }
}

impl From<Error> for ApiError {
    fn from(error: Error) -> Self {
        Self(error)
    }
}

fn client_ip(
    trusted_proxies: &[IpAddr],
    peer: IpAddr,
    headers: &HeaderMap,
) -> Result<IpAddr, ApiError> {
    if !trusted_proxies.contains(&peer) {
        return Ok(peer);
    }
    // 可信代理须覆盖此头为单个客户端 IP，不接受客户端自带的链或重复头。
    let mut forwarded = headers.get_all("x-forwarded-for").iter();
    let Some(address) = forwarded.next() else {
        return Ok(peer);
    };
    if forwarded.next().is_some() {
        return Err(ApiError(Error::InvalidRequest));
    }
    address
        .to_str()
        .ok()
        .and_then(|address| address.parse().ok())
        .ok_or(ApiError(Error::InvalidRequest))
}

fn origin(config: &Config, headers: &HeaderMap, required: bool) -> Result<(), ApiError> {
    let given = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok());
    if (required && given.is_none())
        || given.is_some_and(|value| value != config.public_origin)
        || headers
            .get("sec-fetch-site")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| !matches!(value, "same-origin" | "none"))
    {
        return Err(ApiError(Error::Forbidden));
    }
    Ok(())
}

async fn api_origin(State(state): State<Arc<AppState>>, request: Request, next: Next) -> Response {
    if let Err(error) = origin(
        &state.config,
        request.headers(),
        request.method() != Method::GET && request.method() != Method::HEAD,
    ) {
        return error.into_response();
    }
    next.run(request).await
}

async fn security_headers(
    State(state): State<Arc<AppState>>,
    request: Request,
    next: Next,
) -> Response {
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    headers.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    headers.insert(
        "permissions-policy",
        HeaderValue::from_static("camera=(), microphone=(), geolocation=()"),
    );
    // 某些浏览器不会将 connect-src self 自动映射为 WebSocket 来源，显式只放行本站。
    let socket_origin = state
        .config
        .public_origin
        .replacen("https://", "wss://", 1)
        .replacen("http://", "ws://", 1);
    let policy = format!(
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self' {socket_origin}; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
    );
    if let Ok(policy) = HeaderValue::from_str(&policy) {
        headers.insert("content-security-policy", policy);
    }
    response
}

pub fn router(state: Arc<AppState>) -> Router {
    let api = Router::new()
        .route("/config", get(config))
        .route("/rooms", post(create))
        .route("/rooms/join", post(join))
        .route("/socket", get(socket))
        .fallback(|| async {
            (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({"error":"NOT_FOUND"})),
            )
        })
        .layer(DefaultBodyLimit::max(MAX_CONTROL_SIZE))
        .layer(middleware::from_fn_with_state(state.clone(), api_origin));
    let web = ServeDir::new(&state.config.web_dir)
        .not_found_service(ServeFile::new(state.config.web_dir.join("index.html")));
    Router::new()
        .route(
            "/health",
            get(|| async { Json(serde_json::json!({"status":"ok"})) }),
        )
        .nest("/api", api)
        .fallback_service(web)
        .layer(middleware::from_fn_with_state(
            state.clone(),
            security_headers,
        ))
        .with_state(state)
}

async fn config(State(state): State<Arc<AppState>>) -> Json<serde_json::Value> {
    Json(
        serde_json::json!({ "maxFileSize": MAX_FILE_SIZE, "maxFiles": MAX_FILES, "stunUrls": state.config.stun_urls }),
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Create {}

async fn create(
    State(state): State<Arc<AppState>>,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Result<Json<Create>, JsonRejection>,
) -> Result<Json<quick_transfer_core::Lease>, ApiError> {
    let _ = body.map_err(|_| ApiError(Error::InvalidRequest))?;
    let source = client_ip(&state.config.trusted_proxies, address.ip(), &headers)?;
    let unix_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| ApiError(Error::InternalError))?
        .as_millis()
        .try_into()
        .map_err(|_| ApiError(Error::InternalError))?;
    let lease =
        state.with_rooms(|rooms| rooms.create(&source.to_string(), Instant::now(), unix_ms))?;
    Ok(Json(lease))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Join {
    code: String,
}

async fn join(
    State(state): State<Arc<AppState>>,
    ConnectInfo(address): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    body: Result<Json<Join>, JsonRejection>,
) -> Result<Json<quick_transfer_core::Lease>, ApiError> {
    let Json(body) = body.map_err(|_| ApiError(Error::InvalidRequest))?;
    let source = client_ip(&state.config.trusted_proxies, address.ip(), &headers)?;
    let lease =
        state.with_rooms(|rooms| rooms.join(&body.code, &source.to_string(), Instant::now()))?;
    Ok(Json(lease))
}

async fn socket(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Result<Response, ApiError> {
    origin(&state.config, &headers, true)?;
    let permit = state
        .sockets
        .clone()
        .try_acquire_owned()
        .map_err(|_| ApiError(Error::ServerBusy))?;
    Ok(ws
        .max_message_size(MAX_FRAME_SIZE)
        .max_frame_size(MAX_FRAME_SIZE)
        .on_upgrade(move |socket| async move {
            let _permit = permit;
            socket_session(socket, state).await;
        }))
}

async fn send_event(socket: &mut WebSocket, event: ServerEvent) -> bool {
    let Ok(encoded) = serde_json::to_string(&event) else {
        return false;
    };
    matches!(
        timeout(WRITE_TIMEOUT, socket.send(Message::Text(encoded.into()))).await,
        Ok(Ok(()))
    )
}

async fn send_error(socket: &mut WebSocket, error: Error) {
    send_event(
        socket,
        ServerEvent::Error {
            error: error.to_string(),
        },
    )
    .await;
}

async fn enqueue(state: &AppState, channel: &Channel, payload: Payload) -> Result<(), Error> {
    let size = match &payload {
        Payload::Binary(bytes) => bytes.len(),
        Payload::Event(event) => serde_json::to_vec(event)
            .map_err(|_| Error::InternalError)?
            .len(),
    };
    let permit = timeout(
        WRITE_TIMEOUT,
        state.queue_budget.clone().acquire_many_owned(size as u32),
    )
    .await
    .map_err(|_| Error::ServerBusy)?
    .map_err(|_| Error::ServerBusy)?;
    timeout(
        WRITE_TIMEOUT,
        channel.send(Outbound {
            payload,
            _budget: Some(permit),
        }),
    )
    .await
    .map_err(|_| Error::ServerBusy)?
    .map_err(|_| Error::PeerUnavailable)
}

async fn socket_session(mut socket: WebSocket, state: Arc<AppState>) {
    let authentication = match timeout(AUTH_TIMEOUT, socket.recv()).await {
        Ok(Some(Ok(Message::Text(text)))) if text.len() <= MAX_CONTROL_SIZE => {
            serde_json::from_str::<ClientEvent>(&text).ok()
        }
        _ => None,
    };
    let Some(ClientEvent::Authenticate { code, role, token }) = authentication else {
        send_error(&mut socket, Error::Unauthorized).await;
        return;
    };
    let (outbound, mut inbox) = mpsc::channel(16);
    let connected =
        state.with_rooms(|rooms| rooms.connect(&code, role, &token, outbound, Instant::now()));
    // 原始凭据只用于首次认证，之后用核心返回的会话句柄。
    drop(token);
    let connection = match connected {
        Ok(connection) => connection,
        Err(error) => {
            send_error(&mut socket, error).await;
            return;
        }
    };
    let handle = connection.handle;
    if !send_event(&mut socket, ServerEvent::Ready { code, role }).await {
        detach_peer(&state, &handle);
        return;
    }
    if let Some(peer) = connection.peer
        && (enqueue(&state, &peer, Payload::Event(ServerEvent::PeerConnected))
            .await
            .is_err()
            || !send_event(&mut socket, ServerEvent::PeerConnected).await)
    {
        detach_peer(&state, &handle);
        return;
    }
    let mut leave_member = false;
    loop {
        tokio::select! {
            outgoing = inbox.recv() => {
                let Some(outgoing) = outgoing else { break; };
                let should_close = matches!(&outgoing.payload, Payload::Event(ServerEvent::RoomClosed | ServerEvent::MemberExpired));
                let written = match outgoing.payload {
                    Payload::Event(event) => send_event(&mut socket, event).await,
                    Payload::Binary(bytes) => matches!(timeout(WRITE_TIMEOUT, socket.send(Message::Binary(bytes))).await, Ok(Ok(()))),
                };
                if !written || should_close { break; }
            }
            incoming = socket.recv() => {
                let Some(Ok(incoming)) = incoming else { break; };
                let result = match incoming {
                    Message::Text(text) if text.len() <= MAX_CONTROL_SIZE => {
                        match serde_json::from_str::<ClientEvent>(&text) {
                            Ok(ClientEvent::Ping) => {
                                let touched = state.with_rooms(|rooms| rooms.touch(&handle, Instant::now()));
                                match touched {
                                    Ok(()) if send_event(&mut socket, ServerEvent::Pong).await => Ok(()),
                                    Ok(()) => Err(Error::PeerUnavailable),
                                    Err(error) => Err(error),
                                }
                            }
                            Ok(ClientEvent::Leave) => { leave_member = true; break; },
                            Ok(event) => {
                                let forwarded = state.with_rooms(|rooms| rooms.forward(&handle, &event, Instant::now()));
                                match forwarded {
                                    Ok((peer, event)) => enqueue(&state, &peer, Payload::Event(event)).await,
                                    Err(Error::PeerUnavailable) => Ok(()),
                                    Err(error) => Err(error),
                                }
                            }
                            Err(_) => Err(Error::ProtocolError),
                        }
                    }
                    Message::Binary(bytes) => {
                        let target = state.with_rooms(|rooms| rooms.binary(&handle, &bytes, Instant::now()));
                        match target {
                            Ok(peer) => enqueue(&state, &peer, Payload::Binary(bytes)).await,
                            Err(Error::PeerUnavailable) => Ok(()),
                            Err(error) => Err(error),
                        }
                    }
                    Message::Ping(payload) => {
                        let touched = state.with_rooms(|rooms| rooms.touch(&handle, Instant::now()));
                        if touched.is_err() || !matches!(timeout(WRITE_TIMEOUT, socket.send(Message::Pong(payload))).await, Ok(Ok(()))) { break; }
                        Ok(())
                    }
                    Message::Pong(_) => state.with_rooms(|rooms| rooms.touch(&handle, Instant::now())),
                    Message::Close(_) => break,
                    _ => Err(Error::ProtocolError),
                };
                if let Err(error) = result {
                    send_error(&mut socket, error).await;
                    // 写入/队列超时可由原身份恢复；非法协议和授权不能继续沿用。
                    leave_member = !matches!(error, Error::PeerUnavailable | Error::ServerBusy);
                    break;
                }
            }
        }
    }
    if leave_member {
        remove_member(&state, &handle);
    } else {
        detach_peer(&state, &handle);
    }
    let _ = timeout(Duration::from_secs(1), socket.close()).await;
}

fn remove_member(state: &AppState, handle: &Handle) {
    state.with_rooms(|rooms| notify_members(rooms.leave(handle, Instant::now())));
}

fn detach_peer(state: &AppState, handle: &Handle) {
    state.with_rooms(|rooms| {
        let peers = rooms.disconnect(handle, Instant::now());
        // 在锁内先排入暂离通知，防止后续 connect 的 PeerConnected 抢在它前面。
        for peer in peers {
            let _ = peer.try_send(Outbound {
                payload: Payload::Event(ServerEvent::PeerDisconnected),
                _budget: None,
            });
        }
    });
}

#[cfg(test)]
mod tests;
