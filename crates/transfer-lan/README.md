# Native IPv4 LAN transport

This crate is the native, account-free LAN core used by the Tauri application. It is a **separate protocol**, inspired by [LocalSend v2.2](https://github.com/localsend/protocol/blob/main/README.md), and does not claim LocalSend interoperability. It uses `quick-transfer-lan/1`, IPv4 multicast `239.255.53.18:53318`, and HTTPS `/api/quick-transfer/v1/{register,prepare,upload,cancel}`. It never falls back to HTTP, scans an IP range, uses a proxy, follows a redirect, or accepts a certificate merely because its IP is local. The [LocalSend native authentication advisory](https://github.com/localsend/localsend/security/advisories/GHSA-hxmj-fjxh-v795) informed this boundary.

The existing web room state machine is not reused: its roles, temporary room credentials and opaque WebRTC/relay frames do not represent direct native device identity or disk receipt. Only the existing `MAX_FILE_SIZE=300_000_000` and `MAX_FILES=32` rules are shared.

```rust,no_run
use quick_transfer_lan::{Identity, LanConfig, LanNode, CancellationToken};
# async fn example() -> quick_transfer_lan::Result<()> {
let identity = Identity::load_or_create("/private/per-user-app-data/lan-identity")?;
let node = LanNode::start(
    LanConfig::new("My Mac", "/user-chosen-downloads/快传"),
    identity,
).await?;
let mut events = node.subscribe();
// Forward serialized events to Tauri. A late subscriber can read pending_offers()
// and terminal reports(); the native bridge maintains its live UI state.
if let Some(peer) = node.devices().await.into_iter().next() {
    let cancellation = CancellationToken::new();
    let report = node.send(peer, vec!["/explicitly-selected/file.txt".into()], cancellation).await?;
    assert!(!report.files.is_empty());
}
// On OfferReceived, ask the user and pass only the chosen file ids. Empty rejects.
// node.respond(&offer.id, chosen_ids).await?;
// node.cancel(&transfer_id).await?;
node.shutdown().await;
# Ok(()) }
```

For port conflicts the desktop may retry `start` with `config.bind` using port `0`; `local_device()` and UDP advertisements report the OS-assigned port. By default discovery joins and announces on every operational private/link-local IPv4 interface, instead of relying on the OS default multicast interface (which can be loopback or a virtual adapter). An explicit `DiscoveryConfig.interface` still selects one adapter for isolated tests. An unavailable adapter does not prevent joining healthy adapters. Interfaces are sampled at startup; restart the LAN service after changing adapters. This is not a user-facing API/port setting.

## Identity and acceptance

- Identity is a persistent self-signed certificate and private key in a private per-user application-data directory. It never enters serialized events or IPC. Unix directory/file modes are 0700/0600; symlink/reparse-point identities are rejected. Windows ACL inheritance and real Windows operation still require platform acceptance.
- Every native connection requires mutual TLS and proof of each certificate's private key. The HTTPS client pins the exact leaf DER SHA-256 from discovery and validates handshake signatures. UDP is only a hint: the endpoint comes from the actual UDP source IP plus validated port; only private/link-local addresses are allowed, with loopback explicitly enabled by tests. Only a successful pinned TLS register enters the bounded device list.
- A certificate fingerprint identifies a key, **not a verified person or account**. An unknown person can advertise a similar alias. Alias is never authorization. Receive consent binds the actual TLS fingerprint and TCP source IP to a random transfer id and separate random per-file bearer grants. Grants are never included in events or URLs.
- `OfferReceived` is the receiver's initial state; it is not followed by another receiver `TransferStarted`. Every pending offer closes with `accepted`, `rejected`, `cancelled`, `expired` or `disconnected`. The UI should handle each terminal reason. Approval and cancellation use instance tickets so late callbacks cannot resurrect or modify a different transfer reusing the same id.

## Files and resource boundaries

Files only, at most 32 per batch and 300 MB each. Directories, source symlinks, path traversal, Windows device names and unsafe filename characters are rejected. The sender hashes an open source file before approval. The receiver streams to a private temporary file in the destination directory, checks exact length and SHA-256, flushes and synchronizes it, then commits without replacing an existing path. Collisions preserve the extension (`name (1).ext`). A successful receipt means the receiver committed the native file; it is not the web browser's weaker download-click state.

There are at most 128 discovered devices, four combined incoming offers/sessions, 16 HTTPS connections, two active incoming uploads and two outgoing batches. Discovery verification has four workers and a bounded per-source cooldown. Control bodies are 64 KiB; discovery datagrams are 2 KiB. Progress is throttled to approximately 10 events/second per active file, with initial/final values retained. Device TTL defaults to 15 seconds; receive approval defaults to 120 seconds, session lifetime to 300 seconds and an incoming stream read to 10 seconds idle. Configured limits are checked. State contains only bounded reports and temporary grants, not a database of shared user files.

Transfer ids share one local namespace across incoming offers/sessions, outgoing jobs/reports and retained terminal reports. A reverse prepare reusing an occupied id is rejected before emitting a new offer. Terminal history retains the latest 64 reports in memory, across both directions; it is neither persisted nor a permanent replay database. After an id is evicted, an independently authorized new incoming offer may reuse it. Native UI history must therefore distinguish direction and peer as well as transfer/file ids, and handle new offers replacing older terminal rows instead of mutating those old results. Retrying our own send always generates a fresh id and reserves it atomically against the same namespace.

Explicit cancellation stops unfinished work and removes temporary files. Completed files survive cancellation and subsequent failures. A retry starts a new offer and hash pass, not byte-range resume. Graceful shutdown cancels work, joins the listener/discovery/cleanup tasks and every accepted HTTPS worker, and allows active caller-owned send futures a bounded cancellation epilogue. The application should keep polling/join its own send tasks while shutting down. Process kill or power failure can leave an incomplete `.quick-transfer-*` file; this version does not claim crash recovery or silently delete arbitrary old user files.

## Verification

```sh
cargo test -p quick-transfer-lan --locked --offline
cargo clippy -p quick-transfer-lan --all-targets --locked --offline -- -D warnings
```

`tests/processes.rs` launches two actual headless processes with a shared loopback multicast group. It covers discovery, mTLS, self-exclusion, partial selection, Chinese and zero-byte files, download hashes, collision safety, rejection, cancellation/recovery and stable identity across a process restart. TLS and protocol regression tests exercise wrong pins, missing client certificates, forged metadata identity, request timeout and stale transfer callbacks. Security tests use real HTTPS and synthesized data, not production services.

The headless `quick-transfer-lan-node` binary takes a config JSON path and uses JSON-line commands/events for reproducible native integration tests. It does not accept files automatically. No Windows/Mac pair, physical network adapter, IPv6-only LAN, firewall/NAT traversal, LocalSend interoperability, account system or cross-network transport has been accepted by these loopback tests. Real Windows/Mac LAN acceptance remains separate.
