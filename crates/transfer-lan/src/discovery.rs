use std::{
    collections::BTreeMap,
    net::{IpAddr, Ipv4Addr, SocketAddr},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde::{Deserialize, Serialize};
use socket2::{Domain, Protocol, Socket, Type};
use tokio::net::UdpSocket;

use crate::{
    Device, Error, Result,
    types::{Info, PROTOCOL, valid_id},
};

#[derive(Clone, Debug)]
pub struct DiscoveryConfig {
    pub group: Ipv4Addr,
    pub port: u16,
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

pub(crate) fn socket(config: &DiscoveryConfig) -> Result<UdpSocket> {
    if !config.group.is_multicast()
        || config.port == 0
        || config.interval < Duration::from_millis(100)
        || config.interval > Duration::from_secs(60)
        || config.ttl > Duration::from_secs(300)
        || config.ttl < config.interval * 2
    {
        return Err(Error::Invalid("invalid multicast configuration".into()));
    }
    let socket = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    socket.set_reuse_address(true)?;
    #[cfg(unix)]
    socket.set_reuse_port(true)?;
    socket.bind(&SocketAddr::from((Ipv4Addr::UNSPECIFIED, config.port)).into())?;
    socket.join_multicast_v4(&config.group, &config.interface)?;
    if !config.interface.is_unspecified() {
        socket.set_multicast_if_v4(&config.interface)?;
    }
    socket.set_multicast_ttl_v4(1)?;
    socket.set_multicast_loop_v4(true)?;
    socket.set_nonblocking(true)?;
    Ok(UdpSocket::from_std(socket.into())?)
}

#[cfg(test)]
mod tests {
    use super::*;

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
