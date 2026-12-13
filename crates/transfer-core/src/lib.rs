//! 房间码、短期授权及有界传输规则；不依赖 HTTP、文件系统或原生窗口。

use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use bytes::Bytes;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

pub const MAX_FILE_SIZE: u64 = 300_000_000;
pub const MAX_FILES: usize = 32;
pub const MAX_FRAME_SIZE: usize = 65_536;
// 整批文件名可能包含多字节文字；控制帧与 WebSocket 共用 64 KiB 总长上限。
pub const MAX_CONTROL_SIZE: usize = 64 * 1024;
pub const FRAME_HEADER_SIZE: usize = 22;
pub const GCM_TAG_SIZE: usize = 16;
pub const INVITE_TTL: Duration = Duration::from_secs(600);
pub const IDLE_TTL: Duration = Duration::from_secs(120);
const SESSION_TTL: Duration = Duration::from_secs(86_400);
const MAX_ROOMS: usize = 128;
const RATE_WINDOW: Duration = Duration::from_secs(60);
const MAX_RATE_KEYS: usize = 4096;

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
pub enum Error {
    #[error("INVALID_REQUEST")]
    InvalidRequest,
    #[error("INVALID_CODE")]
    InvalidCode,
    #[error("ROOM_NOT_FOUND")]
    RoomNotFound,
    #[error("ROOM_FULL")]
    RoomFull,
    #[error("ROOM_EXPIRED")]
    RoomExpired,
    #[error("RATE_LIMITED")]
    RateLimited,
    #[error("SERVER_BUSY")]
    ServerBusy,
    #[error("FORBIDDEN")]
    Forbidden,
    #[error("UNAUTHORIZED")]
    Unauthorized,
    #[error("PEER_UNAVAILABLE")]
    PeerUnavailable,
    #[error("PROTOCOL_ERROR")]
    ProtocolError,
    #[error("FILE_TOO_LARGE")]
    FileTooLarge,
    #[error("TOO_MANY_FILES")]
    TooManyFiles,
    #[error("TRANSFER_LIMIT")]
    TransferLimit,
    #[error("INTERNAL_ERROR")]
    InternalError,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Sender,
    Receiver,
}

impl Role {
    pub fn index(self) -> usize {
        match self {
            Self::Sender => 0,
            Self::Receiver => 1,
        }
    }
    fn other(self) -> usize {
        1 - self.index()
    }
}

/// 只用于 HTTP 响应，不实现 Debug，防止临时凭据被意外记入日志。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Lease {
    pub code: String,
    pub role: Role,
    pub token: String,
    pub expires_at: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FileDeclaration {
    pub id: String,
    pub size: u64,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case", deny_unknown_fields)]
pub enum ClientEvent {
    Authenticate {
        code: String,
        role: Role,
        token: String,
    },
    Signal {
        data: serde_json::Value,
    },
    Manifest {
        files: Vec<FileDeclaration>,
    },
    ManifestReady,
    Ping,
    Leave,
}

#[derive(Serialize, Clone)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum ServerEvent {
    Ready { code: String, role: Role },
    PeerConnected,
    PeerLeft,
    Signal { data: serde_json::Value },
    Manifest { files: Vec<FileDeclaration> },
    ManifestReady,
    Pong,
    Error { error: String },
}

#[derive(Clone)]
pub struct Handle {
    code: String,
    role: Role,
    credential: [u8; 32],
}

pub struct Connection<T> {
    pub handle: Handle,
    pub peer: Option<T>,
}

struct Peer<T> {
    credential: [u8; 32],
    seen: Instant,
    connection: Option<T>,
    counter: u32,
}

struct DeclaredFile {
    size: u64,
    transferred: u64,
}

struct Room<T> {
    created: Instant,
    expires_at: u64,
    peers: [Option<Peer<T>>; 2],
    files: HashMap<[u8; 16], DeclaredFile>,
    manifest_pending: bool,
    manifest_ready: bool,
    signal_count: usize,
}

impl<T> Room<T> {
    fn expired(&self, now: Instant) -> bool {
        if self.peers[1].is_none() {
            return now.saturating_duration_since(self.created) >= INVITE_TTL;
        }
        now.saturating_duration_since(self.created) >= SESSION_TTL
            || self
                .peers
                .iter()
                .flatten()
                .any(|peer| now.saturating_duration_since(peer.seen) >= IDLE_TTL)
    }
}

#[derive(Default)]
struct Rate {
    started: Option<Instant>,
    creates: u16,
    joins: u16,
}

pub struct Rooms<T> {
    rooms: HashMap<String, Room<T>>,
    rates: HashMap<String, Rate>,
}

impl<T> Default for Rooms<T> {
    fn default() -> Self {
        Self {
            rooms: HashMap::new(),
            rates: HashMap::new(),
        }
    }
}

fn random<const N: usize>() -> Result<[u8; N], Error> {
    let mut bytes = [0_u8; N];
    getrandom::fill(&mut bytes).map_err(|_| Error::InternalError)?;
    Ok(bytes)
}

fn digest(token: &str) -> [u8; 32] {
    Sha256::digest(token.as_bytes()).into()
}

fn peer<T>(token: &str, now: Instant) -> Peer<T> {
    Peer {
        credential: digest(token),
        seen: now,
        connection: None,
        counter: 0,
    }
}

fn parse_id(value: &str) -> Result<[u8; 16], Error> {
    if value.len() != 32
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return Err(Error::ProtocolError);
    }
    let mut result = [0_u8; 16];
    for (i, pair) in value.as_bytes().as_chunks::<2>().0.iter().enumerate() {
        let digit = |value: u8| {
            if value <= b'9' {
                value - b'0'
            } else {
                value - b'a' + 10
            }
        };
        result[i] = digit(pair[0]) * 16 + digit(pair[1]);
    }
    if result == [0; 16] {
        return Err(Error::ProtocolError);
    }
    Ok(result)
}

impl<T: Clone> Rooms<T> {
    fn rate(&mut self, source: &str, create: bool, now: Instant) -> Result<(), Error> {
        self.rates.retain(|_, value| {
            value
                .started
                .is_some_and(|started| now.saturating_duration_since(started) < RATE_WINDOW)
        });
        if self.rates.len() >= MAX_RATE_KEYS && !self.rates.contains_key(source) {
            return Err(Error::ServerBusy);
        }
        let rate = self.rates.entry(source.to_owned()).or_default();
        rate.started.get_or_insert(now);
        let (count, limit) = if create {
            (&mut rate.creates, 10)
        } else {
            (&mut rate.joins, 20)
        };
        if *count >= limit {
            return Err(Error::RateLimited);
        }
        *count += 1;
        Ok(())
    }

    /// 清理时返回连接，使适配层可以通知并关闭两端，不保留传输内容。
    pub fn expire(&mut self, now: Instant) -> Vec<T> {
        let mut connections = Vec::new();
        self.rooms.retain(|_, room| {
            if !room.expired(now) {
                return true;
            }
            connections.extend(
                room.peers
                    .iter()
                    .flatten()
                    .filter_map(|peer| peer.connection.clone()),
            );
            false
        });
        connections
    }

    pub fn clear(&mut self) -> Vec<T> {
        self.rooms
            .drain()
            .flat_map(|(_, room)| {
                room.peers
                    .into_iter()
                    .flatten()
                    .filter_map(|peer| peer.connection)
            })
            .collect()
    }

    pub fn create(&mut self, source: &str, now: Instant, unix_ms: u64) -> Result<Lease, Error> {
        self.rate(source, true, now)?;
        self.expire(now);
        if self.rooms.len() >= MAX_ROOMS {
            return Err(Error::ServerBusy);
        }
        // 拒绝采样避免取模偏差，同时保留前导零，完整使用八位数字空间。
        let code = loop {
            let value = u32::from_be_bytes(random()?);
            if value >= 4_200_000_000 {
                continue;
            }
            let code = format!("{:08}", value % 100_000_000);
            if !self.rooms.contains_key(&code) {
                break code;
            }
        };
        let token = URL_SAFE_NO_PAD.encode(random::<32>()?);
        let expires_at = unix_ms.saturating_add(INVITE_TTL.as_millis() as u64);
        self.rooms.insert(
            code.clone(),
            Room {
                created: now,
                expires_at,
                peers: [Some(peer(&token, now)), None],
                files: HashMap::new(),
                manifest_pending: false,
                manifest_ready: false,
                signal_count: 0,
            },
        );
        Ok(Lease {
            code,
            role: Role::Sender,
            token,
            expires_at,
        })
    }

    pub fn join(&mut self, code: &str, source: &str, now: Instant) -> Result<Lease, Error> {
        self.rate(source, false, now)?;
        if code.len() != 8 || !code.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err(Error::InvalidCode);
        }
        let room = self.rooms.get_mut(code).ok_or(Error::RoomNotFound)?;
        if room.expired(now) {
            return Err(Error::RoomExpired);
        }
        if room.peers[1].is_some() {
            return Err(Error::RoomFull);
        }
        let token = URL_SAFE_NO_PAD.encode(random::<32>()?);
        room.peers[1] = Some(peer(&token, now));
        Ok(Lease {
            code: code.to_owned(),
            role: Role::Receiver,
            token,
            expires_at: room.expires_at,
        })
    }

    pub fn connect(
        &mut self,
        code: &str,
        role: Role,
        token: &str,
        connection: T,
        now: Instant,
    ) -> Result<Connection<T>, Error> {
        if token.len() != 43 {
            return Err(Error::Unauthorized);
        }
        let room = self.rooms.get_mut(code).ok_or(Error::RoomNotFound)?;
        if room.expired(now) {
            return Err(Error::RoomExpired);
        }
        let member = room.peers[role.index()]
            .as_mut()
            .ok_or(Error::Unauthorized)?;
        let credential = digest(token);
        if !bool::from(member.credential.ct_eq(&credential)) || member.connection.is_some() {
            return Err(Error::Unauthorized);
        }
        member.seen = now;
        member.connection = Some(connection);
        Ok(Connection {
            handle: Handle {
                code: code.to_owned(),
                role,
                credential,
            },
            peer: room.peers[role.other()]
                .as_ref()
                .and_then(|peer| peer.connection.clone()),
        })
    }

    fn room(&mut self, handle: &Handle, now: Instant) -> Result<&mut Room<T>, Error> {
        let room = self
            .rooms
            .get_mut(&handle.code)
            .ok_or(Error::RoomNotFound)?;
        if room.expired(now) {
            return Err(Error::RoomExpired);
        }
        let member = room.peers[handle.role.index()]
            .as_mut()
            .ok_or(Error::Unauthorized)?;
        if !bool::from(member.credential.ct_eq(&handle.credential)) || member.connection.is_none() {
            return Err(Error::Unauthorized);
        }
        member.seen = now;
        Ok(room)
    }

    pub fn touch(&mut self, handle: &Handle, now: Instant) -> Result<(), Error> {
        self.room(handle, now).map(|_| ())
    }

    pub fn forward(
        &mut self,
        handle: &Handle,
        event: &ClientEvent,
        now: Instant,
    ) -> Result<(T, ServerEvent), Error> {
        let room = self.room(handle, now)?;
        let target = room.peers[handle.role.other()]
            .as_ref()
            .and_then(|peer| peer.connection.clone())
            .ok_or(Error::PeerUnavailable)?;
        let event = match event {
            ClientEvent::Signal { data } => {
                if serde_json::to_vec(data)
                    .map_err(|_| Error::ProtocolError)?
                    .len()
                    > 12_288
                    || room.signal_count >= 256
                {
                    return Err(Error::ProtocolError);
                }
                room.signal_count += 1;
                ServerEvent::Signal { data: data.clone() }
            }
            ClientEvent::Manifest { files } => {
                if handle.role != Role::Sender {
                    return Err(Error::Forbidden);
                }
                if files.is_empty() {
                    return Err(Error::InvalidRequest);
                }
                if files.len() > MAX_FILES {
                    return Err(Error::TooManyFiles);
                }
                let mut ids = HashSet::new();
                let mut declarations = HashMap::new();
                for file in files {
                    if file.size > MAX_FILE_SIZE {
                        return Err(Error::FileTooLarge);
                    }
                    let id = parse_id(&file.id)?;
                    if !ids.insert(id) {
                        return Err(Error::ProtocolError);
                    }
                    declarations.insert(
                        id,
                        DeclaredFile {
                            size: file.size,
                            transferred: 0,
                        },
                    );
                }
                room.files = declarations;
                room.manifest_pending = true;
                room.manifest_ready = false;
                ServerEvent::Manifest {
                    files: files.clone(),
                }
            }
            ClientEvent::ManifestReady => {
                if handle.role != Role::Receiver || !room.manifest_pending {
                    return Err(Error::ProtocolError);
                }
                room.manifest_pending = false;
                room.manifest_ready = true;
                ServerEvent::ManifestReady
            }
            _ => return Err(Error::ProtocolError),
        };
        Ok((target, event))
    }

    pub fn binary(&mut self, handle: &Handle, bytes: &Bytes, now: Instant) -> Result<T, Error> {
        if bytes.len() < FRAME_HEADER_SIZE + GCM_TAG_SIZE
            || bytes.len() > MAX_FRAME_SIZE
            || bytes[0] != 1
        {
            return Err(Error::ProtocolError);
        }
        let counter = u32::from_be_bytes(bytes[2..6].try_into().map_err(|_| Error::ProtocolError)?);
        let id: [u8; 16] = bytes[6..22].try_into().map_err(|_| Error::ProtocolError)?;
        let room = self.room(handle, now)?;
        let target = room.peers[handle.role.other()]
            .as_ref()
            .and_then(|peer| peer.connection.clone())
            .ok_or(Error::PeerUnavailable)?;
        let member = room.peers[handle.role.index()]
            .as_mut()
            .ok_or(Error::Unauthorized)?;
        if counter == 0 || counter <= member.counter {
            return Err(Error::ProtocolError);
        }
        match bytes[1] {
            0 => {
                if id != [0; 16] || bytes.len() > MAX_CONTROL_SIZE {
                    return Err(Error::ProtocolError);
                }
            }
            1 => {
                if handle.role != Role::Sender || !room.manifest_ready {
                    return Err(Error::Forbidden);
                }
                let plain_len = (bytes.len() - FRAME_HEADER_SIZE - GCM_TAG_SIZE) as u64;
                if plain_len == 0 {
                    return Err(Error::ProtocolError);
                }
                let file = room.files.get_mut(&id).ok_or(Error::ProtocolError)?;
                let total = file
                    .transferred
                    .checked_add(plain_len)
                    .ok_or(Error::TransferLimit)?;
                if total > file.size {
                    return Err(Error::TransferLimit);
                }
                file.transferred = total;
            }
            _ => return Err(Error::ProtocolError),
        }
        member.counter = counter;
        Ok(target)
    }

    pub fn disconnect(&mut self, handle: &Handle) -> Vec<T> {
        let valid = self
            .rooms
            .get(&handle.code)
            .and_then(|room| room.peers[handle.role.index()].as_ref())
            .is_some_and(|peer| bool::from(peer.credential.ct_eq(&handle.credential)));
        if !valid {
            return Vec::new();
        }
        self.rooms
            .remove(&handle.code)
            .into_iter()
            .flat_map(|room| {
                room.peers
                    .into_iter()
                    .flatten()
                    .filter_map(|peer| peer.connection)
            })
            .collect()
    }
}

#[cfg(test)]
mod tests;
