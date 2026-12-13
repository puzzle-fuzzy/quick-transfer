use super::*;

#[test]
fn proxy_configuration_accepts_only_exact_ip_addresses() {
    assert!(parse_trusted_proxies("").unwrap().is_empty());
    assert!(parse_trusted_proxies("  ").unwrap().is_empty());
    assert_eq!(
        parse_trusted_proxies("127.0.0.1, ::1").unwrap(),
        vec![
            "127.0.0.1".parse::<IpAddr>().unwrap(),
            "::1".parse().unwrap()
        ]
    );
    for invalid in [
        "localhost",
        "127.0.0.0/8",
        "127.0.0.1:8791",
        "[::1]",
        "127.0.0.1,",
        ",127.0.0.1",
        "127.0.0.1,,::1",
    ] {
        assert!(parse_trusted_proxies(invalid).is_err(), "{invalid}");
    }
}

#[test]
fn untrusted_connections_ignore_all_forwarded_headers() {
    let peer = "192.0.2.10".parse().unwrap();
    let mut headers = HeaderMap::new();
    headers.insert("x-forwarded-for", "203.0.113.1".parse().unwrap());
    headers.insert("x-real-ip", "203.0.113.2".parse().unwrap());
    headers.insert("forwarded", "for=203.0.113.3".parse().unwrap());
    for trusted_proxies in [Vec::new(), vec!["127.0.0.1".parse().unwrap()]] {
        assert_eq!(
            client_ip(&trusted_proxies, peer, &headers).map_err(|error| error.0),
            Ok(peer)
        );
        headers.append("x-forwarded-for", "malformed, values".parse().unwrap());
        assert_eq!(
            client_ip(&trusted_proxies, peer, &headers).map_err(|error| error.0),
            Ok(peer)
        );
    }
}

#[test]
fn trusted_connections_accept_one_ip_and_fall_back_when_header_is_absent() {
    for peer in ["127.0.0.1", "::1"] {
        let peer = peer.parse().unwrap();
        let mut headers = HeaderMap::new();
        headers.insert("x-real-ip", "203.0.113.2".parse().unwrap());
        headers.insert("forwarded", "for=203.0.113.3".parse().unwrap());
        assert_eq!(
            client_ip(&[peer], peer, &headers).map_err(|error| error.0),
            Ok(peer)
        );
        for ip in ["203.0.113.10", "2001:0db8:0:0::1"] {
            headers.insert("x-forwarded-for", ip.parse().unwrap());
            assert_eq!(
                client_ip(&[peer], peer, &headers).map_err(|error| error.0),
                Ok(ip.parse().unwrap())
            );
        }
    }
}

#[test]
fn trusted_connections_reject_malformed_or_multiple_forwarded_addresses() {
    let peer = "127.0.0.1".parse().unwrap();
    for invalid in [
        "",
        "unknown",
        "203.0.113.1, 198.51.100.2",
        "203.0.113.1:1234",
        "[2001:db8::1]",
        "[2001:db8::1]:1234",
        " 203.0.113.1",
        "203.0.113.1 ",
        "for=203.0.113.1",
        "203.0.113.0/24",
    ] {
        let mut headers = HeaderMap::new();
        headers.insert("x-forwarded-for", invalid.parse().unwrap());
        assert_eq!(
            client_ip(&[peer], peer, &headers).map_err(|error| error.0),
            Err(Error::InvalidRequest),
            "{invalid}"
        );
    }
    let mut headers = HeaderMap::new();
    headers.append("x-forwarded-for", "203.0.113.1".parse().unwrap());
    headers.append("x-forwarded-for", "203.0.113.1".parse().unwrap());
    assert_eq!(
        client_ip(&[peer], peer, &headers).map_err(|error| error.0),
        Err(Error::InvalidRequest)
    );
    headers.insert("x-forwarded-for", HeaderValue::from_bytes(b"\xff").unwrap());
    assert_eq!(
        client_ip(&[peer], peer, &headers).map_err(|error| error.0),
        Err(Error::InvalidRequest)
    );
}
