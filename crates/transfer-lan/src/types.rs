use std::{net::SocketAddr, path::PathBuf};

use serde::{Deserialize, Serialize};

pub const PROTOCOL: &str = "quick-transfer-lan/1";
pub(crate) const API: &str = "/api/quick-transfer/v1";

/// The fingerprint identifies the certificate, not an authenticated person/account.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Device {
    pub fingerprint: String,
    pub alias: String,
    pub address: SocketAddr,
    pub last_seen_ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OfferedFile {
    pub id: String,
    pub name: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingOffer {
    pub id: String,
    pub peer: Device,
    pub files: Vec<OfferedFile>,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum FileStatus {
    Preparing,
    Pending,
    Sending,
    Receiving,
    Received,
    Failed,
    Cancelled,
    Skipped,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Direction {
    Send,
    Receive,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannedFile {
    pub id: String,
    pub name: String,
    pub size: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileOutcome {
    pub id: String,
    pub name: String,
    pub status: FileStatus,
    pub bytes: u64,
    pub sha256: String,
    /// Only receiver-side events contain its local committed path.
    pub path: Option<PathBuf>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferReport {
    pub id: String,
    pub files: Vec<FileOutcome>,
}

/// A local UDP I/O failure, without peer addresses or raw operating-system text.
/// `stage` is `send` or `receive`; `kind` is a bounded snake_case error category.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DiscoveryIssue {
    pub stage: String,
    pub kind: String,
    pub os_code: Option<i32>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum LanEvent {
    TransferStarted {
        id: String,
        peer: Device,
        files: Vec<PlannedFile>,
        direction: Direction,
    },
    DevicesChanged {
        devices: Vec<Device>,
    },
    DiscoveryChanged {
        issues: Vec<DiscoveryIssue>,
    },
    OfferReceived {
        offer: IncomingOffer,
    },
    OfferClosed {
        id: String,
        reason: String,
    },
    FileProgress {
        transfer_id: String,
        file_id: String,
        name: String,
        status: FileStatus,
        bytes: u64,
        total: u64,
    },
    FileFinished {
        transfer_id: String,
        file: FileOutcome,
    },
    TransferEnded {
        report: TransferReport,
    },
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Info {
    pub protocol: String,
    pub alias: String,
    pub fingerprint: String,
    pub port: u16,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Prepare {
    pub id: String,
    pub info: Info,
    pub files: Vec<OfferedFile>,
}

// Grants contain transient secrets; intentionally no Debug or events.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Grant {
    pub id: String,
    pub files: std::collections::BTreeMap<String, String>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct UploadReceipt {
    pub size: u64,
    pub sha256: String,
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8] = b"0123456789abcdef";
    let mut value = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        value.push(DIGITS[(byte >> 4) as usize] as char);
        value.push(DIGITS[(byte & 15) as usize] as char);
    }
    value
}

pub(crate) fn random_id() -> crate::Result<String> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes)
        .map_err(|_| crate::Error::Invalid("random source unavailable".into()))?;
    Ok(hex(&bytes))
}

pub(crate) fn valid_id(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

pub(crate) fn valid_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").to_ascii_uppercase();
    !name.is_empty()
        && name.len() <= 180
        && name.trim() == name
        && !name.ends_with('.')
        && name != "."
        && name != ".."
        && !name
            .chars()
            .any(|ch| ch.is_control() || "<>:\"/\\|?*".contains(ch))
        && !matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        && !(stem.len() == 4
            && (stem.starts_with("COM") || stem.starts_with("LPT"))
            && matches!(stem.as_bytes()[3], b'1'..=b'9'))
}
