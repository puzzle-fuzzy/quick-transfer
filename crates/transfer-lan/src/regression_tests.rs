use super::*;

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
