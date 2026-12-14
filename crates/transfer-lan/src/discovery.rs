use std::{
    collections::{BTreeMap, BTreeSet},
    future::Future,
    io,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use socket2::{Domain, Protocol, Socket, Type};
use tokio::net::UdpSocket;

use crate::{
    Device, DiscoveryIssue, Error, Result,
    types::{Info, PROTOCOL, valid_id},
};

#[derive(Clone, Copy)]
pub(crate) enum IoStage {
    Send,
    Receive,
}

#[derive(Default)]
pub(crate) struct Issues {
    send: Option<DiscoveryIssue>,
    receive: Option<DiscoveryIssue>,
}

impl Issues {
    pub(crate) fn snapshot(&self) -> Vec<DiscoveryIssue> {
        self.send
            .iter()
            .chain(self.receive.iter())
            .cloned()
            .collect()
    }

    pub(crate) fn update(
        &mut self,
        stage: IoStage,
        error: Option<&io::Error>,
    ) -> Option<Vec<DiscoveryIssue>> {
        let (slot, stage) = match stage {
            IoStage::Send => (&mut self.send, "send"),
            IoStage::Receive => (&mut self.receive, "receive"),
        };
        let issue = error.map(|error| DiscoveryIssue {
            stage: stage.into(),
            kind: error_kind(error.kind()).into(),
            os_code: error.raw_os_error(),
        });
        if *slot == issue {
            return None;
        }
        *slot = issue;
        Some(self.snapshot())
    }
}

fn error_kind(kind: io::ErrorKind) -> &'static str {
    match kind {
        io::ErrorKind::PermissionDenied => "permission_denied",
        io::ErrorKind::NetworkUnreachable => "network_unreachable",
        io::ErrorKind::HostUnreachable => "host_unreachable",
        io::ErrorKind::NetworkDown => "network_down",
        io::ErrorKind::AddrInUse => "addr_in_use",
        io::ErrorKind::AddrNotAvailable => "addr_not_available",
        io::ErrorKind::NotConnected => "not_connected",
        io::ErrorKind::ConnectionRefused => "connection_refused",
        io::ErrorKind::ConnectionReset => "connection_reset",
        io::ErrorKind::ConnectionAborted => "connection_aborted",
        io::ErrorKind::TimedOut => "timed_out",
        io::ErrorKind::WouldBlock => "would_block",
        io::ErrorKind::Interrupted => "interrupted",
        io::ErrorKind::InvalidInput => "invalid_input",
        io::ErrorKind::Unsupported => "unsupported",
        io::ErrorKind::OutOfMemory => "out_of_memory",
        _ => "other",
    }
}

// A narrow I/O boundary keeps failure/recovery tests independent of a host's
// firewall, network permissions and platform-specific error numbers.
pub(crate) trait DatagramIo: Send + Sync {
    fn send_to(
        &self,
        data: &[u8],
        target: SocketAddr,
    ) -> impl Future<Output = io::Result<usize>> + Send;
    fn recv_from(
        &self,
        data: &mut [u8],
    ) -> impl Future<Output = io::Result<(usize, SocketAddr)>> + Send;
}

impl DatagramIo for UdpSocket {
    async fn send_to(&self, data: &[u8], target: SocketAddr) -> io::Result<usize> {
        UdpSocket::send_to(self, data, target).await
    }

    async fn recv_from(&self, data: &mut [u8]) -> io::Result<(usize, SocketAddr)> {
        UdpSocket::recv_from(self, data).await
    }
}

pub(crate) struct DiscoverySocket {
    receiver: UdpSocket,
    senders: Vec<UdpSocket>,
}

impl DatagramIo for DiscoverySocket {
    async fn send_to(&self, data: &[u8], target: SocketAddr) -> io::Result<usize> {
        // A default multicast route can point at a virtual adapter. Announce on
        // every joined LAN interface, even when another adapter has failed.
        let mut failure = None;
        for sender in &self.senders {
            if let Err(error) = sender.send_to(data, target).await {
                failure.get_or_insert(error);
            }
        }
        failure.map_or(Ok(data.len()), Err)
    }

    async fn recv_from(&self, data: &mut [u8]) -> io::Result<(usize, SocketAddr)> {
        self.receiver.recv_from(data).await
    }
}

#[derive(Default)]
pub(crate) struct ReceiveBackoff {
    delay: Duration,
    retry_at: Option<tokio::time::Instant>,
}

impl ReceiveBackoff {
    pub(crate) fn failed(&mut self) {
        self.delay = (self.delay * 2)
            .max(Duration::from_millis(100))
            .min(Duration::from_secs(3));
        self.retry_at = Some(tokio::time::Instant::now() + self.delay);
    }

    pub(crate) fn recovered(&mut self) {
        *self = Self::default();
    }

    pub(crate) async fn ready(&self) {
        if let Some(retry_at) = self.retry_at {
            tokio::time::sleep_until(retry_at).await;
        }
    }
}

#[derive(Clone, Debug)]
pub struct DiscoveryConfig {
    pub group: Ipv4Addr,
    pub port: u16,
    /// An explicit adapter, or 0.0.0.0 to use all operational LAN IPv4 adapters.
    pub interface: Ipv4Addr,
    pub interval: Duration,
    pub ttl: Duration,
}

impl Default for DiscoveryConfig {
    fn default() -> Self {
        Self {
            group: Ipv4Addr::new(239, 255, 53, 18),
            port: 53318,
            interface: Ipv4Addr::UNSPECIFIED,
            interval: Duration::from_secs(3),
            ttl: Duration::from_secs(15),
        }
    }
}

pub(crate) fn local_address(ip: IpAddr, allow_loopback: bool) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            ip.is_private() || ip.is_link_local() || (allow_loopback && ip.is_loopback())
        }
        IpAddr::V6(ip) => {
            (ip.segments()[0] & 0xfe00 == 0xfc00)
                || (ip.segments()[0] & 0xffc0 == 0xfe80)
                || (allow_loopback && ip.is_loopback())
        }
    }
}

pub(crate) fn validate_info(info: &Info) -> Result<()> {
    if info.protocol != PROTOCOL
        || !valid_id(&info.fingerprint)
        || info.port == 0
        || info.alias.trim().is_empty()
        || info.alias.len() > 128
        || info.alias.chars().any(char::is_control)
    {
        return Err(Error::Invalid("invalid device announcement".into()));
    }
    Ok(())
}

/// Bounded registry. Only call `verified` after a successful pinned TLS register.
pub struct DeviceRegistry {
    own: String,
    ttl: Duration,
    entries: BTreeMap<String, (Device, Instant)>,
}

impl DeviceRegistry {
    pub fn new(own: String, ttl: Duration) -> Self {
        Self {
            own,
            ttl,
            entries: BTreeMap::new(),
        }
    }
    pub(crate) fn verified(&mut self, info: &Info, ip: IpAddr, now: Instant) -> Result<bool> {
        validate_info(info)?;
        if info.fingerprint == self.own {
            return Ok(false);
        }
        self.expire(now);
        if self.entries.len() >= 128 && !self.entries.contains_key(&info.fingerprint) {
            return Err(Error::Busy);
        }
        let device = Device {
            fingerprint: info.fingerprint.clone(),
            alias: info.alias.clone(),
            address: SocketAddr::new(ip, info.port),
            last_seen_ms: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
        };
        let changed = self
            .entries
            .get(&info.fingerprint)
            .is_none_or(|(old, _)| old.address != device.address || old.alias != device.alias);
        self.entries.insert(info.fingerprint.clone(), (device, now));
        Ok(changed)
    }
    pub fn expire(&mut self, now: Instant) -> bool {
        let count = self.entries.len();
        self.entries
            .retain(|_, (_, seen)| now.saturating_duration_since(*seen) < self.ttl);
        count != self.entries.len()
    }
    pub fn devices(&mut self) -> Vec<Device> {
        self.expire(Instant::now());
        self.entries
            .values()
            .map(|(device, _)| device.clone())
            .collect()
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Announcement {
    pub info: Info,
    pub announce: bool,
}

fn automatic_interfaces(
    interfaces: impl IntoIterator<Item = if_addrs::Interface>,
) -> Vec<Ipv4Addr> {
    interfaces
        .into_iter()
        .filter(|interface| interface.is_oper_up())
        .filter_map(|interface| match interface.ip() {
            IpAddr::V4(ip) if local_address(IpAddr::V4(ip), false) => Some(ip),
            _ => None,
        })
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

pub(crate) fn socket(config: &DiscoveryConfig) -> Result<DiscoverySocket> {
    if !config.group.is_multicast()
        || config.port == 0
        || config.interval < Duration::from_millis(100)
        || config.interval > Duration::from_secs(60)
        || config.ttl > Duration::from_secs(300)
        || config.ttl < config.interval * 2
    {
        return Err(Error::Invalid("invalid multicast configuration".into()));
    }
    let interfaces = if config.interface.is_unspecified() {
        automatic_interfaces(if_addrs::get_if_addrs()?)
    } else {
        vec![config.interface]
    };
    socket_on_interfaces(config, &interfaces)
}

fn socket_on_interfaces(
    config: &DiscoveryConfig,
    interfaces: &[Ipv4Addr],
) -> Result<DiscoverySocket> {
    let receiver = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    receiver.set_reuse_address(true)?;
    #[cfg(unix)]
    receiver.set_reuse_port(true)?;
    receiver.bind(&SocketAddr::from((Ipv4Addr::UNSPECIFIED, config.port)).into())?;
    let mut senders = Vec::new();
    let mut failure = io::Error::new(
        io::ErrorKind::AddrNotAvailable,
        "no active LAN IPv4 interface",
    );
    for interface in interfaces {
        let sender = (|| -> io::Result<UdpSocket> {
            let sender = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
            sender.bind(&SocketAddr::from((*interface, 0)).into())?;
            sender.set_multicast_if_v4(interface)?;
            sender.set_multicast_ttl_v4(1)?;
            sender.set_multicast_loop_v4(true)?;
            sender.set_nonblocking(true)?;
            let sender = UdpSocket::from_std(sender.into())?;
            receiver.join_multicast_v4(&config.group, interface)?;
            Ok(sender)
        })();
        match sender {
            Ok(sender) => senders.push(sender),
            // One unusable adapter must not prevent discovery on healthy ones.
            Err(error) => failure = error,
        }
    }
    if senders.is_empty() {
        return Err(failure.into());
    }
    receiver.set_nonblocking(true)?;
    Ok(DiscoverySocket {
        receiver: UdpSocket::from_std(receiver.into())?,
        senders,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn interface(ip: &str, up: bool) -> if_addrs::Interface {
        if_addrs::Interface {
            name: "test adapter".into(),
            addr: if_addrs::IfAddr::V4(if_addrs::Ifv4Addr {
                ip: ip.parse().unwrap(),
                netmask: Ipv4Addr::new(255, 255, 255, 0),
                prefixlen: 24,
                broadcast: None,
            }),
            index: None,
            oper_status: if up {
                if_addrs::IfOperStatus::Up
            } else {
                if_addrs::IfOperStatus::Down
            },
            is_p2p: false,
            mac_addr: None,
            #[cfg(windows)]
            adapter_name: "test adapter".into(),
        }
    }

    #[test]
    fn automatic_discovery_joins_all_live_lan_interfaces_once() {
        let interfaces = automatic_interfaces([
            interface("127.0.0.1", true),
            interface("192.168.10.2", true),
            interface("172.20.0.1", true),
            interface("192.168.10.2", true),
            interface("10.0.0.2", false),
            interface("169.254.10.2", false),
            interface("8.8.8.8", true),
        ]);
        assert_eq!(
            interfaces,
            [Ipv4Addr::new(172, 20, 0, 1), Ipv4Addr::new(192, 168, 10, 2)]
        );
    }

    #[tokio::test]
    async fn explicit_interface_sends_and_receives_real_multicast() {
        let free = std::net::UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = free.local_addr().unwrap().port();
        drop(free);
        let config = DiscoveryConfig {
            interface: Ipv4Addr::LOCALHOST,
            port,
            ..Default::default()
        };
        let socket = socket(&config).unwrap();
        let target = SocketAddr::from((config.group, config.port));
        socket
            .send_to(b"interface regression", target)
            .await
            .unwrap();
        let mut data = [0; 64];
        let (length, source) =
            tokio::time::timeout(Duration::from_secs(2), socket.recv_from(&mut data))
                .await
                .unwrap()
                .unwrap();
        assert_eq!(&data[..length], b"interface regression");
        assert_eq!(source.ip(), IpAddr::V4(Ipv4Addr::LOCALHOST));
    }

    #[tokio::test]
    async fn unavailable_adapter_does_not_prevent_a_healthy_multicast_join() {
        let config = DiscoveryConfig::default();
        let free = std::net::UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let port = free.local_addr().unwrap().port();
        drop(free);
        let config = DiscoveryConfig { port, ..config };
        let socket =
            socket_on_interfaces(&config, &[Ipv4Addr::new(192, 0, 2, 1), Ipv4Addr::LOCALHOST])
                .unwrap();
        socket
            .send_to(
                b"healthy adapter",
                SocketAddr::from((config.group, config.port)),
            )
            .await
            .unwrap();
        let mut data = [0; 64];
        let (length, source) =
            tokio::time::timeout(Duration::from_secs(2), socket.recv_from(&mut data))
                .await
                .unwrap()
                .unwrap();
        assert_eq!(&data[..length], b"healthy adapter");
        assert_eq!(source.ip(), IpAddr::V4(Ipv4Addr::LOCALHOST));
    }

    #[test]
    fn io_issues_deduplicate_codes_and_never_include_raw_error_text() {
        let mut issues = Issues::default();
        let secret_text = "sensitive path, address or payload must stay private";
        let denied = io::Error::new(io::ErrorKind::PermissionDenied, secret_text);
        let first = issues.update(IoStage::Send, Some(&denied)).unwrap();
        assert_eq!(first[0].kind, "permission_denied");
        assert_eq!(first[0].os_code, None);
        let serialized = serde_json::to_value(&first).unwrap();
        assert_eq!(serialized[0]["osCode"], serde_json::Value::Null);
        assert!(!serialized.to_string().contains(secret_text));
        assert!(issues.update(IoStage::Send, Some(&denied)).is_none());

        let os_error = io::Error::from_raw_os_error(12345);
        let changed = issues.update(IoStage::Send, Some(&os_error)).unwrap();
        assert_eq!(changed[0].os_code, Some(12345));
        assert!(issues.update(IoStage::Send, Some(&os_error)).is_none());
        let changed_code = io::Error::from_raw_os_error(12346);
        assert_eq!(
            issues.update(IoStage::Send, Some(&changed_code)).unwrap()[0].os_code,
            Some(12346)
        );
        let both = issues.update(IoStage::Receive, Some(&denied)).unwrap();
        assert_eq!(both.len(), 2);
        // Receiving a packet cannot clear a simultaneous send failure.
        assert_eq!(
            issues.update(IoStage::Receive, None),
            Some(vec![both[0].clone()])
        );
        assert_eq!(issues.update(IoStage::Send, None), Some(vec![]));
        assert!(issues.update(IoStage::Send, None).is_none());
    }

    fn info(fingerprint: &str) -> Info {
        Info {
            protocol: PROTOCOL.into(),
            alias: "nearby".into(),
            fingerprint: fingerprint.into(),
            port: 53318,
        }
    }

    #[test]
    fn registry_excludes_self_deduplicates_and_expires_at_ttl() {
        let now = Instant::now();
        let ttl = Duration::from_secs(15);
        let mut registry = DeviceRegistry::new("a".repeat(64), ttl);
        let ip = "192.168.1.8".parse().unwrap();
        assert!(!registry.verified(&info(&"a".repeat(64)), ip, now).unwrap());
        assert!(registry.verified(&info(&"b".repeat(64)), ip, now).unwrap());
        assert!(!registry.verified(&info(&"b".repeat(64)), ip, now).unwrap());
        assert_eq!(registry.entries.len(), 1);
        assert!(!registry.expire(now + ttl - Duration::from_millis(1)));
        assert!(registry.expire(now + ttl));
        assert!(registry.entries.is_empty());
    }

    #[test]
    fn registry_capacity_and_untrusted_discovery_values_are_bounded() {
        let now = Instant::now();
        let mut registry = DeviceRegistry::new("f".repeat(64), Duration::from_secs(15));
        let ip = "10.0.0.2".parse().unwrap();
        for number in 0..128 {
            registry
                .verified(&info(&format!("{number:064x}")), ip, now)
                .unwrap();
        }
        assert!(matches!(
            registry.verified(&info(&format!("{:064x}", 128)), ip, now),
            Err(Error::Busy)
        ));
        let mut invalid = info(&"a".repeat(64));
        invalid.protocol = "http".into();
        assert!(validate_info(&invalid).is_err());
        invalid.protocol = PROTOCOL.into();
        invalid.port = 0;
        assert!(validate_info(&invalid).is_err());
        invalid.port = 53318;
        invalid.fingerprint = "https://public.example".into();
        assert!(validate_info(&invalid).is_err());
    }

    #[test]
    fn discovery_cannot_redirect_to_public_or_implicitly_trust_loopback() {
        for ip in [
            "8.8.8.8",
            "1.1.1.1",
            "0.0.0.0",
            "224.0.0.1",
            "127.0.0.1",
            "::1",
            "2001:4860:4860::8888",
        ] {
            assert!(!local_address(ip.parse().unwrap(), false), "{ip}");
        }
        for ip in [
            "192.168.1.8",
            "10.4.3.2",
            "172.16.0.1",
            "169.254.8.2",
            "fd12::1",
            "fe80::1",
        ] {
            assert!(local_address(ip.parse().unwrap(), false), "{ip}");
        }
        assert!(local_address("127.0.0.1".parse().unwrap(), true));
    }
}
