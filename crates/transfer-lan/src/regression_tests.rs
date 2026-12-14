use super::*;

#[derive(Clone)]
struct ScriptedDatagram {
    send: Arc<Mutex<tokio::sync::mpsc::UnboundedReceiver<std::io::Result<()>>>>,
    receive: Arc<Mutex<tokio::sync::mpsc::UnboundedReceiver<std::io::Result<Vec<u8>>>>>,
    observed: tokio::sync::mpsc::UnboundedSender<&'static str>,
}

struct DatagramScript {
    send: tokio::sync::mpsc::UnboundedSender<std::io::Result<()>>,
    receive: tokio::sync::mpsc::UnboundedSender<std::io::Result<Vec<u8>>>,
    observed: tokio::sync::mpsc::UnboundedReceiver<&'static str>,
}

fn scripted_datagram() -> (ScriptedDatagram, DatagramScript) {
    let (send, sends) = tokio::sync::mpsc::unbounded_channel();
    let (receive, receives) = tokio::sync::mpsc::unbounded_channel();
    let (observed, observations) = tokio::sync::mpsc::unbounded_channel();
    (
        ScriptedDatagram {
            send: Arc::new(Mutex::new(sends)),
            receive: Arc::new(Mutex::new(receives)),
            observed,
        },
        DatagramScript {
            send,
            receive,
            observed: observations,
        },
    )
}

impl discovery::DatagramIo for ScriptedDatagram {
    async fn send_to(&self, data: &[u8], _target: SocketAddr) -> std::io::Result<usize> {
        let result = self.send.lock().await.try_recv().unwrap_or(Ok(()));
        self.observed.send("send").unwrap();
        result.map(|()| data.len())
    }

    async fn recv_from(&self, data: &mut [u8]) -> std::io::Result<(usize, SocketAddr)> {
        let result = self.receive.lock().await.recv().await.unwrap();
        self.observed.send("receive").unwrap();
        result.map(|bytes| {
            data[..bytes.len()].copy_from_slice(&bytes);
            (bytes.len(), "127.0.0.1:53318".parse().unwrap())
        })
    }
}

impl DatagramScript {
    async fn observed(&mut self, stage: &str) {
        timeout(Duration::from_secs(1), async {
            while self.observed.recv().await.unwrap() != stage {}
        })
        .await
        .expect("expected UDP I/O did not occur");
    }

    fn drain_observations(&mut self) {
        while self.observed.try_recv().is_ok() {}
    }
}

async fn discovery_event(events: &mut broadcast::Receiver<LanEvent>) -> Vec<DiscoveryIssue> {
    let event = timeout(Duration::from_secs(1), events.recv())
        .await
        .expect("missing discovery event")
        .unwrap();
    match event {
        LanEvent::DiscoveryChanged { issues } => issues,
        event => panic!("unexpected event: {event:?}"),
    }
}

#[tokio::test(start_paused = true)]
async fn udp_diagnostics_publish_deduplicate_and_recover_each_stage_independently() {
    let (_directory, node) = test_node("diagnostics", Duration::from_secs(10)).await;
    let (socket, mut script) = scripted_datagram();
    script
        .receive
        .send(Err(std::io::Error::from_raw_os_error(12345)))
        .unwrap();
    let task = tokio::spawn(discover(
        node.inner.clone(),
        socket,
        DiscoveryConfig {
            interval: Duration::from_secs(10),
            ttl: Duration::from_secs(30),
            ..DiscoveryConfig::default()
        },
    ));
    script.observed("receive").await;
    // No subscription existed when the error occurred. Startup can still read it.
    let receive_issue = node.discovery_issues().await;
    assert_eq!(receive_issue.len(), 1);
    assert_eq!(receive_issue[0].stage, "receive");
    let mut events = node.subscribe();
    script.drain_observations();

    script
        .send
        .send(Err(std::io::ErrorKind::PermissionDenied.into()))
        .unwrap();
    tokio::time::advance(Duration::from_secs(10)).await;
    let both = discovery_event(&mut events).await;
    assert_eq!(both.len(), 2);
    assert_eq!(both[0].stage, "send");
    assert_eq!(both[0].kind, "permission_denied");
    assert_eq!(both[1], receive_issue[0]);
    assert_eq!(node.discovery_issues().await, both);
    script.drain_observations();

    script
        .send
        .send(Err(std::io::ErrorKind::PermissionDenied.into()))
        .unwrap();
    script
        .receive
        .send(Err(std::io::Error::from_raw_os_error(12345)))
        .unwrap();
    tokio::time::advance(Duration::from_secs(10)).await;
    // Wait for both actual I/O completions, rather than testing only the reducer.
    let mut completed = BTreeSet::new();
    while completed.len() < 2 {
        completed.insert(
            timeout(Duration::from_secs(1), script.observed.recv())
                .await
                .unwrap()
                .unwrap(),
        );
    }
    assert_eq!(node.discovery_issues().await, both);
    assert!(matches!(
        events.try_recv(),
        Err(broadcast::error::TryRecvError::Empty)
    ));

    // Successful send clears only send, even though receive still has a failure.
    tokio::time::advance(Duration::from_secs(10)).await;
    assert_eq!(discovery_event(&mut events).await, receive_issue);
    // Even a malformed packet is successful receive I/O, not a discovery failure.
    script
        .receive
        .send(Ok(b"not a valid announcement".to_vec()))
        .unwrap();
    assert!(discovery_event(&mut events).await.is_empty());
    assert!(node.discovery_issues().await.is_empty());
    assert!(node.devices().await.is_empty());
    node.shutdown().await;
    task.await.unwrap();
}

#[tokio::test(start_paused = true)]
async fn udp_receive_failures_back_off_without_stopping_announcements_or_delaying_shutdown() {
    let (_directory, node) = test_node("backoff", Duration::from_secs(10)).await;
    let (socket, mut script) = scripted_datagram();
    for _ in 0..8 {
        script
            .receive
            .send(Err(std::io::ErrorKind::PermissionDenied.into()))
            .unwrap();
    }
    let task = tokio::spawn(discover(
        node.inner.clone(),
        socket,
        DiscoveryConfig {
            interval: Duration::from_millis(100),
            ..DiscoveryConfig::default()
        },
    ));
    script.observed("receive").await;
    for millis in [100, 200, 400, 800, 1600, 3000, 3000] {
        script.drain_observations();
        tokio::time::advance(Duration::from_millis(millis - 1)).await;
        tokio::task::yield_now().await;
        let mut saw_send = false;
        while let Ok(stage) = script.observed.try_recv() {
            assert_ne!(stage, "receive", "receive retried before backoff elapsed");
            saw_send |= stage == "send";
        }
        if millis > 100 {
            assert!(saw_send, "receive backoff blocked announcements");
        }
        tokio::time::advance(Duration::from_millis(1)).await;
        script.observed("receive").await;
    }
    // A successful receive resets the accumulated delay, even if its packet is
    // not a valid announcement. The next failure must begin at 100ms again.
    script.receive.send(Ok(vec![])).unwrap();
    tokio::time::advance(Duration::from_secs(3)).await;
    script.observed("receive").await;
    assert!(node.discovery_issues().await.is_empty());
    for _ in 0..2 {
        script
            .receive
            .send(Err(std::io::ErrorKind::PermissionDenied.into()))
            .unwrap();
    }
    script.observed("receive").await;
    script.drain_observations();
    tokio::time::advance(Duration::from_millis(99)).await;
    tokio::task::yield_now().await;
    while let Ok(stage) = script.observed.try_recv() {
        assert_ne!(stage, "receive");
    }
    tokio::time::advance(Duration::from_millis(1)).await;
    script.observed("receive").await;
    let cancelled_at = tokio::time::Instant::now();
    node.inner.shutdown.cancel();
    timeout(Duration::from_millis(1), task)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(tokio::time::Instant::now(), cancelled_at);
    node.shutdown().await;
}

async fn test_node(alias: &str, offer_timeout: Duration) -> (tempfile::TempDir, LanNode) {
    let directory = tempfile::tempdir().unwrap();
    let mut config = LanConfig::new(alias, directory.path());
    config.bind = "127.0.0.1:0".parse().unwrap();
    config.discovery = None;
    config.allow_loopback = true;
    config.offer_timeout = offer_timeout;
    let node = LanNode::start(config, Identity::generate().unwrap())
        .await
        .unwrap();
    (directory, node)
}

fn offered_file() -> OfferedFile {
    OfferedFile {
        id: "a".repeat(64),
        name: "empty.bin".into(),
        size: 0,
        sha256: hex(&Sha256::digest([])),
    }
}

fn pending(
    node: &LanNode,
    id: &str,
    ticket: Arc<()>,
    file: OfferedFile,
) -> (Pending, oneshot::Receiver<Vec<String>>) {
    let (decision, response) = oneshot::channel();
    (
        Pending {
            ticket,
            offer: IncomingOffer {
                id: id.into(),
                peer: node.local_device(),
                files: vec![file],
            },
            peer: Peer {
                fingerprint: node.inner.info.fingerprint.clone(),
                ip: "127.0.0.1".parse().unwrap(),
            },
            created: Instant::now(),
            decision: Some(decision),
        },
        response,
    )
}

#[tokio::test]
async fn cancelled_prepare_ticket_cannot_remove_a_reused_id() {
    let (_directory, node) = test_node("receiver", Duration::from_secs(10)).await;
    let id = "1".repeat(64);
    let new_ticket = Arc::new(());
    let mut events = node.subscribe();
    let state = node.inner.clone();
    let request = Prepare {
        id: id.clone(),
        info: node.inner.info.clone(),
        files: vec![offered_file()],
    };
    let peer = Peer {
        fingerprint: node.inner.info.fingerprint.clone(),
        ip: "127.0.0.1".parse().unwrap(),
    };
    let old_handler =
        tokio::spawn(async move { prepare(State(state), Extension(peer), Json(request)).await });
    assert!(matches!(
        timeout(Duration::from_secs(1), events.recv()).await.unwrap().unwrap(),
        LanEvent::OfferReceived { offer } if offer.id == id
    ));
    let mut transfers = node.inner.transfers.lock().await;
    let old_pending = transfers.pending.get_mut(&id).unwrap();
    let old_ticket = old_pending.ticket.clone();
    old_pending
        .decision
        .take()
        .unwrap()
        .send(vec![offered_file().id])
        .unwrap();
    // Keep the lock until cancellation and the replacement prepare are both
    // installed, so the old approved handler deterministically resumes last.
    assert!(remove_pending(&mut transfers, &id, &old_ticket));
    let mut next_file = offered_file();
    next_file.name = "new-offer.bin".into();
    let (next_pending, mut next_response) = pending(&node, &id, new_ticket.clone(), next_file);
    transfers.pending.insert(id.clone(), next_pending);

    assert!(!remove_pending(&mut transfers, &id, &old_ticket));
    drop(transfers);
    assert!(old_handler.await.unwrap().is_err());
    tokio::task::yield_now().await;
    let mut transfers = node.inner.transfers.lock().await;
    assert!(transfers.sessions.is_empty());
    let current = transfers.pending.get(&id).unwrap();
    assert!(Arc::ptr_eq(&current.ticket, &new_ticket));
    assert_eq!(current.offer.files[0].name, "new-offer.bin");
    assert!(matches!(
        next_response.try_recv(),
        Err(oneshot::error::TryRecvError::Empty)
    ));
    assert!(remove_pending(&mut transfers, &id, &new_ticket));
    assert!(next_response.await.is_err());
    drop(transfers);
    node.shutdown().await;
}

#[tokio::test]
async fn stale_upload_result_does_not_cancel_or_complete_a_new_session() {
    let (_directory, node) = test_node("receiver", Duration::from_secs(10)).await;
    let id = "2".repeat(64);
    let file = offered_file();
    let old_ticket = Arc::new(());
    let new_ticket = Arc::new(());
    let mut events = node.subscribe();
    node.inner.transfers.lock().await.sessions.insert(
        id.clone(),
        Session {
            ticket: new_ticket.clone(),
            peer: Peer {
                fingerprint: node.inner.info.fingerprint.clone(),
                ip: "127.0.0.1".parse().unwrap(),
            },
            created: Instant::now(),
            cancelled: CancellationToken::new(),
            files: BTreeMap::from([(
                file.id.clone(),
                Slot {
                    info: file.clone(),
                    token: Some([1; 32]),
                    status: FileStatus::Receiving,
                    outcome: None,
                },
            )]),
        },
    );
    let mut outcome = FileOutcome {
        id: file.id.clone(),
        name: file.name.clone(),
        status: FileStatus::Cancelled,
        bytes: 0,
        sha256: file.sha256.clone(),
        path: None,
        error: Some("CANCELLED".into()),
    };
    record(&node.inner, &id, &old_ticket, outcome.clone()).await;
    let transfers = node.inner.transfers.lock().await;
    let session = transfers.sessions.get(&id).unwrap();
    assert!(Arc::ptr_eq(&session.ticket, &new_ticket));
    assert_eq!(session.files[&file.id].status, FileStatus::Receiving);
    assert!(session.files[&file.id].outcome.is_none());
    assert!(!session.cancelled.is_cancelled());
    assert!(transfers.reports.is_empty());
    assert!(matches!(
        events.try_recv(),
        Err(broadcast::error::TryRecvError::Empty)
    ));
    drop(transfers);

    // A current callback still records a real terminal result: the guard must
    // distinguish the two generations rather than suppress every callback.
    outcome.status = FileStatus::Received;
    outcome.error = None;
    record(&node.inner, &id, &new_ticket, outcome).await;
    let transfers = node.inner.transfers.lock().await;
    assert!(!transfers.sessions.contains_key(&id));
    assert_eq!(transfers.reports.len(), 1);
    assert_eq!(transfers.reports[0].files[0].status, FileStatus::Received);
    drop(transfers);
    assert!(matches!(
        events.try_recv().unwrap(),
        LanEvent::FileFinished { file, .. } if file.status == FileStatus::Received
    ));
    assert!(matches!(
        events.try_recv().unwrap(),
        LanEvent::TransferEnded { .. }
    ));
    node.shutdown().await;
}

#[tokio::test]
async fn unanswered_prepare_is_408_and_closes_once_as_expired() {
    let (sender_directory, sender) = test_node("sender", Duration::from_secs(2)).await;
    let (_receiver_directory, receiver) = test_node("receiver", Duration::from_millis(50)).await;
    let peer = receiver.local_device();
    let http = client(&sender.inner, &peer.fingerprint, Duration::from_secs(2)).unwrap();
    let id = "3".repeat(64);
    let mut events = receiver.subscribe();
    let response = http
        .post(url(&peer, "prepare"))
        .json(&Prepare {
            id: id.clone(),
            info: sender.inner.info.clone(),
            files: vec![offered_file()],
        })
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::REQUEST_TIMEOUT);
    let error: serde_json::Value = json(response).await.unwrap();
    assert_eq!(error["error"], "OFFER_TIMEOUT");
    assert!(receiver.pending_offers().await.is_empty());

    sender
        .inner
        .registry
        .lock()
        .await
        .verified(&receiver.inner.info, peer.address.ip(), Instant::now())
        .unwrap();
    let source = sender_directory.path().join("empty.bin");
    tokio::fs::write(&source, []).await.unwrap();
    let result = sender
        .send(peer, vec![source], CancellationToken::new())
        .await;
    assert!(matches!(result, Err(Error::Timeout)));

    // Let the periodic reaper run too: it must not close the already-removed
    // offer a second time after the prepare handler's own 50 ms deadline.
    tokio::time::sleep(Duration::from_millis(1100)).await;
    let mut opened = 0;
    let mut closed = Vec::new();
    while let Ok(event) = events.try_recv() {
        match event {
            LanEvent::OfferReceived { offer } if offer.id == id => opened += 1,
            LanEvent::OfferClosed {
                id: current,
                reason,
            } if current == id => {
                closed.push(reason);
            }
            _ => {}
        }
    }
    assert_eq!(opened, 1);
    assert_eq!(closed, vec!["expired"]);
    sender.shutdown().await;
    receiver.shutdown().await;
}

#[tokio::test]
async fn authenticated_certificate_cannot_claim_another_devices_fingerprint() {
    let (_sender_directory, sender) = test_node("sender", Duration::from_secs(2)).await;
    let (_receiver_directory, receiver) = test_node("receiver", Duration::from_secs(2)).await;
    let peer = receiver.local_device();
    let http = client(&sender.inner, &peer.fingerprint, Duration::from_secs(2)).unwrap();
    let mut claim = sender.inner.info.clone();
    claim.fingerprint = Identity::generate().unwrap().fingerprint();
    let mut events = receiver.subscribe();
    for (route, body) in [
        ("register", serde_json::to_value(&claim).unwrap()),
        (
            "prepare",
            serde_json::to_value(Prepare {
                id: "4".repeat(64),
                info: claim,
                files: vec![offered_file()],
            })
            .unwrap(),
        ),
    ] {
        let response = http
            .post(url(&peer, route))
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        let error: serde_json::Value = json(response).await.unwrap();
        assert_eq!(error["error"], "NOT_AUTHORIZED");
    }
    assert!(receiver.devices().await.is_empty());
    assert!(receiver.pending_offers().await.is_empty());
    assert!(matches!(
        events.try_recv(),
        Err(broadcast::error::TryRecvError::Empty)
    ));

    // The same real TLS identity with an honest claim can still register.
    let response = http
        .post(url(&peer, "register"))
        .json(&sender.inner.info)
        .send()
        .await
        .unwrap();
    assert!(response.status().is_success());
    assert_eq!(receiver.devices().await.len(), 1);
    sender.shutdown().await;
    receiver.shutdown().await;
}

async fn wait_offer(node: &LanNode) -> IncomingOffer {
    timeout(Duration::from_secs(2), async {
        loop {
            if let Some(offer) = node.pending_offers().await.into_iter().next() {
                return offer;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("receiver must see the original offer")
}

#[tokio::test]
async fn reverse_prepare_cannot_reuse_an_outgoing_or_historical_transfer_and_file_id() {
    let (sender_directory, sender) = test_node("local", Duration::from_secs(5)).await;
    let (_receiver_directory, receiver) = test_node("remote", Duration::from_secs(5)).await;
    let sender = Arc::new(sender);
    let receiver = Arc::new(receiver);
    let local = sender.local_device();
    let remote = receiver.local_device();
    let reverse = client(&receiver.inner, &local.fingerprint, Duration::from_secs(2)).unwrap();
    // Register the real remote certificate so the public send path uses a TLS-
    // authenticated device rather than a hand-inserted registry entry.
    assert!(
        reverse
            .post(url(&local, "register"))
            .json(&receiver.inner.info)
            .send()
            .await
            .unwrap()
            .status()
            .is_success()
    );
    let source = sender_directory.path().join("outgoing.bin");
    let bytes = b"original outgoing bytes must survive reverse prepare";
    tokio::fs::write(&source, bytes).await.unwrap();
    let mut events = sender.subscribe();
    let source_for_send = source.clone();
    let active_sender = sender.clone();
    let sending = tokio::spawn(async move {
        active_sender
            .send(remote, vec![source_for_send], CancellationToken::new())
            .await
    });
    let offer = wait_offer(&receiver).await;
    {
        let transfers = sender.inner.transfers.lock().await;
        assert!(transfers.outgoing.contains_key(&offer.id));
        assert!(transfers.outgoing_reports.contains_key(&offer.id));
        assert!(transfers.reports.is_empty());
    }
    let attack = Prepare {
        id: offer.id.clone(),
        info: receiver.inner.info.clone(),
        files: offer.files.clone(),
    };
    let response = reverse
        .post(url(&local, "prepare"))
        .json(&attack)
        .send()
        .await
        .expect("reused outgoing id must be rejected before asking for consent");
    assert_eq!(response.status(), StatusCode::CONFLICT);
    assert!(sender.pending_offers().await.is_empty());
    assert!(sender.reports().await.is_empty());
    assert_eq!(tokio::fs::read(&source).await.unwrap(), bytes);
    receiver
        .respond(
            &offer.id,
            offer.files.iter().map(|file| file.id.clone()).collect(),
        )
        .await
        .unwrap();
    let report = timeout(Duration::from_secs(3), sending)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(report.id, offer.id);
    assert!(
        report
            .files
            .iter()
            .all(|file| file.status == FileStatus::Received)
    );
    let before = serde_json::to_value(sender.reports().await).unwrap();
    assert_eq!(before.as_array().unwrap().len(), 1);

    // The same certificate knows both ids and attempts the reverse direction
    // after the original transfer has moved out of the active maps.
    let response = reverse
        .post(url(&local, "prepare"))
        .json(&attack)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CONFLICT);
    assert!(sender.pending_offers().await.is_empty());
    assert_eq!(
        serde_json::to_value(sender.reports().await).unwrap(),
        before
    );
    assert!(sender.cancel(&offer.id).await.is_err());
    while let Ok(event) = events.try_recv() {
        assert!(!matches!(event, LanEvent::OfferReceived { .. }));
    }

    // Reusing only a file id under a fresh transfer id remains legitimate.
    let fresh_id = random_id().unwrap();
    let body = Prepare {
        id: fresh_id.clone(),
        info: receiver.inner.info.clone(),
        files: offer.files.clone(),
    };
    let incoming_http = reverse.clone();
    let prepare_url = url(&local, "prepare");
    let incoming = tokio::spawn(async move {
        incoming_http
            .post(prepare_url)
            .json(&body)
            .send()
            .await
            .unwrap()
    });
    let fresh = wait_offer(&sender).await;
    assert_eq!(fresh.id, fresh_id);
    sender
        .respond(&fresh.id, vec![fresh.files[0].id.clone()])
        .await
        .unwrap();
    let grant: Grant = json(incoming.await.unwrap().error_for_status().unwrap())
        .await
        .unwrap();
    let response = reverse
        .post(url(
            &local,
            &format!("upload/{}/{}", fresh.id, fresh.files[0].id),
        ))
        .bearer_auth(&grant.files[&fresh.files[0].id])
        .body(bytes.to_vec())
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let after = sender.reports().await;
    assert_eq!(after.len(), 2);
    assert_eq!(serde_json::to_value(&after[0]).unwrap(), before[0]);
    assert_eq!(after[1].id, fresh_id);
    assert_eq!(after[1].files[0].id, report.files[0].id);
    assert_eq!(tokio::fs::read(&source).await.unwrap(), bytes);
    sender.shutdown().await;
    receiver.shutdown().await;
}

#[tokio::test]
async fn reverse_prepare_also_rejects_an_id_reserved_only_by_an_outgoing_report() {
    let (_local_directory, local) = test_node("local", Duration::from_secs(3)).await;
    let (_remote_directory, remote) = test_node("remote", Duration::from_secs(3)).await;
    let id = random_id().unwrap();
    let reservation = TransferReport {
        id: id.clone(),
        files: Vec::new(),
    };
    local
        .inner
        .transfers
        .lock()
        .await
        .outgoing_reports
        .insert(id.clone(), reservation.clone());
    let mut events = local.subscribe();
    let http = client(
        &remote.inner,
        &local.inner.info.fingerprint,
        Duration::from_secs(2),
    )
    .unwrap();
    let response = http
        .post(url(&local.local_device(), "prepare"))
        .json(&Prepare {
            id: id.clone(),
            info: remote.inner.info.clone(),
            files: vec![offered_file()],
        })
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CONFLICT);
    let transfers = local.inner.transfers.lock().await;
    assert!(transfers.pending.is_empty());
    assert!(transfers.outgoing.is_empty());
    assert_eq!(
        serde_json::to_value(transfers.outgoing_reports.get(&id).unwrap()).unwrap(),
        serde_json::to_value(&reservation).unwrap()
    );
    assert!(matches!(
        events.try_recv(),
        Err(broadcast::error::TryRecvError::Empty)
    ));
    drop(transfers);
    local.shutdown().await;
    remote.shutdown().await;
}
