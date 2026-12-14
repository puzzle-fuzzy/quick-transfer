//! Best-effort normal Local Network prompt, following Apple TN3179.
//! No packets are sent and no system privacy setting is changed.

/// Ask macOS to consider showing its normal Local Network permission prompt.
/// Call from the foreground app after its window is visible. This does not
/// report, grant or reset permission, and cannot guarantee that an alert appears.
/// Other platforms do nothing.
pub fn request_local_network_access() {
    #[cfg(target_os = "macos")]
    macos::request();
}

#[cfg(target_os = "macos")]
mod macos {
    use std::{
        mem::size_of,
        os::fd::{AsRawFd, FromRawFd, OwnedFd},
        ptr,
    };

    struct InterfaceList(*mut libc::ifaddrs);

    impl Drop for InterfaceList {
        fn drop(&mut self) {
            // SAFETY: this non-null head is owned after successful getifaddrs,
            // has not been freed, and is released exactly once by this guard.
            unsafe { libc::freeifaddrs(self.0) };
        }
    }

    fn targets(
        source: &libc::sockaddr_in6,
        flags: u32,
        interface_index: u32,
        hosts: [[u8; 8]; 2],
    ) -> Option<[libc::sockaddr_in6; 2]> {
        if flags & libc::IFF_BROADCAST as u32 == 0
            || source.sin6_family != libc::AF_INET6 as u8
            || usize::from(source.sin6_len) < size_of::<libc::sockaddr_in6>()
            || source.sin6_addr.s6_addr[0] != 0xfe
            || source.sin6_addr.s6_addr[1] & 0xc0 != 0x80
        {
            return None;
        }
        let scope = match source.sin6_scope_id {
            0 => interface_index,
            scope => scope,
        };
        if scope == 0 {
            return None;
        }
        Some(hosts.map(|host| {
            let mut target = *source;
            // Only this concrete structure is passed to connect, regardless of
            // a larger source sockaddr length reported by the OS.
            target.sin6_len = size_of::<libc::sockaddr_in6>() as u8;
            target.sin6_port = 9_u16.to_be();
            target.sin6_flowinfo = 0;
            target.sin6_scope_id = scope;
            target.sin6_addr.s6_addr[8..].copy_from_slice(&host);
            target
        }))
    }

    pub(super) fn request() {
        // Apple TN3179, "Trigger the local network alert": connecting a UDP
        // socket to randomized link-local IPv6 hosts performs no data transfer.
        // https://developer.apple.com/documentation/technotes/tn3179-understanding-local-network-privacy
        let mut random = [0_u8; 16];
        if getrandom::fill(&mut random).is_err() {
            return;
        }
        let mut hosts = [[0_u8; 8]; 2];
        hosts[0].copy_from_slice(&random[..8]);
        hosts[1].copy_from_slice(&random[8..]);
        if hosts[0] == hosts[1] {
            hosts[1][7] ^= 1;
        }

        let mut head = ptr::null_mut();
        // SAFETY: head is a valid writable out-pointer. No list is traversed
        // unless libc reports success and returns a non-null owned list.
        if unsafe { libc::getifaddrs(&mut head) } != 0 || head.is_null() {
            return;
        }
        let _interfaces = InterfaceList(head);
        let mut current = head;
        while !current.is_null() {
            // SAFETY: current is an entry in the live getifaddrs allocation;
            // the owning guard outlives the loop and only libc supplies links.
            let interface = unsafe { &*current };
            current = interface.ifa_next;
            let address = interface.ifa_addr;
            if interface.ifa_flags & libc::IFF_BROADCAST as u32 == 0 || address.is_null() {
                continue;
            }
            // SAFETY: a non-null ifa_addr supplied by getifaddrs points to a
            // sockaddr header. Read only its two byte fields before checking
            // the advertised length and family for the full IPv6 copy below.
            let (length, family) = unsafe { ((*address).sa_len, (*address).sa_family) };
            if family != libc::AF_INET6 as u8
                || usize::from(length) < size_of::<libc::sockaddr_in6>()
            {
                continue;
            }
            // SAFETY: family/length above identify a complete sockaddr_in6
            // within the live list. Unaligned read avoids assuming alignment.
            let source = unsafe { address.cast::<libc::sockaddr_in6>().read_unaligned() };
            let index = if source.sin6_scope_id == 0 && !interface.ifa_name.is_null() {
                // SAFETY: getifaddrs owns a NUL-terminated interface name that
                // remains live here. It is neither recorded nor exposed.
                unsafe { libc::if_nametoindex(interface.ifa_name) }
            } else {
                0
            };
            let Some(addresses) = targets(&source, interface.ifa_flags, index, hosts) else {
                continue;
            };
            for target in addresses {
                // SAFETY: constant domain/type/protocol request an IPv6 UDP
                // socket. A failed result is never treated as an owned fd.
                let raw = unsafe { libc::socket(libc::AF_INET6, libc::SOCK_DGRAM, 0) };
                if raw < 0 {
                    return;
                }
                // SAFETY: raw is a newly created valid descriptor, uniquely
                // transferred to OwnedFd, which closes it on every exit path.
                let socket = unsafe { OwnedFd::from_raw_fd(raw) };
                // SAFETY: the valid fd is still owned here; F_SETFD takes this
                // integer flag. Failure is harmless for this short-lived socket.
                unsafe { libc::fcntl(socket.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) };
                // SAFETY: target is an initialized scoped link-local IPv6
                // sockaddr and the exact structure size stays valid through the
                // call. UDP connect sets a peer without sending a payload.
                let _ = unsafe {
                    libc::connect(
                        socket.as_raw_fd(),
                        ptr::from_ref(&target).cast(),
                        size_of::<libc::sockaddr_in6>() as libc::socklen_t,
                    )
                };
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn source() -> libc::sockaddr_in6 {
            libc::sockaddr_in6 {
                sin6_len: size_of::<libc::sockaddr_in6>() as u8,
                sin6_family: libc::AF_INET6 as u8,
                sin6_port: 1234_u16.to_be(),
                sin6_flowinfo: 42,
                sin6_addr: libc::in6_addr {
                    s6_addr: [0xfe, 0x80, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8],
                },
                sin6_scope_id: 7,
            }
        }

        #[test]
        fn prompt_targets_preserve_local_prefix_and_scope_with_two_hosts() {
            let source = source();
            let hosts = [[11; 8], [22; 8]];
            let addresses = targets(&source, libc::IFF_BROADCAST as u32, 99, hosts).unwrap();
            for (index, address) in addresses.iter().enumerate() {
                assert_eq!(
                    address.sin6_addr.s6_addr[..8],
                    source.sin6_addr.s6_addr[..8]
                );
                assert_eq!(address.sin6_addr.s6_addr[8..], hosts[index]);
                assert_eq!(u16::from_be(address.sin6_port), 9);
                assert_eq!(address.sin6_scope_id, 7);
                assert_eq!(address.sin6_flowinfo, 0);
                assert_eq!(
                    usize::from(address.sin6_len),
                    size_of::<libc::sockaddr_in6>()
                );
            }
            let mut missing_scope = source;
            missing_scope.sin6_scope_id = 0;
            assert_eq!(
                targets(&missing_scope, libc::IFF_BROADCAST as u32, 99, hosts).unwrap()[0]
                    .sin6_scope_id,
                99
            );
            assert!(targets(&missing_scope, libc::IFF_BROADCAST as u32, 0, hosts).is_none());
        }

        #[test]
        fn prompt_targets_reject_nonlocal_wrong_family_short_or_nonbroadcast_addresses() {
            let flags = libc::IFF_BROADCAST as u32;
            let hosts = [[11; 8], [22; 8]];
            assert!(targets(&source(), 0, 7, hosts).is_none());
            let mut address = source();
            address.sin6_len -= 1;
            assert!(targets(&address, flags, 7, hosts).is_none());
            address = source();
            address.sin6_family = libc::AF_INET as u8;
            assert!(targets(&address, flags, 7, hosts).is_none());
            for ip in ["::1", "::", "2001:db8::1", "fc00::1", "ff02::1", "fec0::1"] {
                address = source();
                address.sin6_addr.s6_addr = ip.parse::<std::net::Ipv6Addr>().unwrap().octets();
                assert!(targets(&address, flags, 7, hosts).is_none());
            }
            address = source();
            address.sin6_addr.s6_addr[1] = 0xbf;
            assert!(targets(&address, flags, 7, hosts).is_some());
        }
    }
}
