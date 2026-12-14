//! Native LAN transport. Discovery is a hint, never account or human authentication.
//! Own protocol inspired by LocalSend v2.2; not a LocalSend interoperability claim.

mod discovery;
mod node;
mod tls;
mod types;

pub use discovery::{DeviceRegistry, DiscoveryConfig};
pub use node::{LanConfig, LanNode};
pub use tls::Identity;
pub use tokio_util::sync::CancellationToken;
pub use types::*;

pub use quick_transfer_core::{MAX_FILE_SIZE, MAX_FILES};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("I/O failed: {0}")]
    Io(#[from] std::io::Error),
    #[error("Invalid LAN request: {0}")]
    Invalid(String),
    #[error("TLS failed: {0}")]
    Tls(String),
    #[error("LAN request failed: {0}")]
    Http(String),
    #[error("Receiver rejected the offer")]
    Rejected,
    #[error("Transfer cancelled")]
    Cancelled,
    #[error("LAN operation timed out")]
    Timeout,
    #[error("Transfer capacity reached")]
    Busy,
}

pub type Result<T> = std::result::Result<T, Error>;
