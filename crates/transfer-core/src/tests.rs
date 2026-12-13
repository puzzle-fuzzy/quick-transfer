use super::*;

const FILE_ID: &str = "00000000000000000000000000000001";

fn paired() -> (Rooms<u8>, Handle, Handle, Instant) {
    let now = Instant::now();
    let mut rooms = Rooms::default();
    let sender = rooms.create("sender", now, 1_000).unwrap();
    let receiver = rooms.join(&sender.code, "receiver", now).unwrap();
    let sender_handle = rooms
        .connect(&sender.code, sender.role, &sender.token, 1, now)
        .unwrap();
    assert!(sender_handle.peer.is_none());
    let receiver_handle = rooms
        .connect(&receiver.code, receiver.role, &receiver.token, 2, now)
        .unwrap();
    assert_eq!(receiver_handle.peer, Some(1));
    (rooms, sender_handle.handle, receiver_handle.handle, now)
}

fn packet(kind: u8, counter: u32, length: usize) -> Bytes {
    let mut bytes = vec![0; FRAME_HEADER_SIZE + GCM_TAG_SIZE + length];
    bytes[0] = 1;
    bytes[1] = kind;
    bytes[2..6].copy_from_slice(&counter.to_be_bytes());
    if kind == 1 {
        bytes[21] = 1;
    }
    bytes.into()
}

fn admit(rooms: &mut Rooms<u8>, sender: &Handle, receiver: &Handle, size: u64, now: Instant) {
    let files = vec![FileDeclaration {
        id: FILE_ID.to_owned(),
        size,
    }];
    rooms
        .forward(sender, &ClientEvent::Manifest { files }, now)
        .unwrap();
    rooms
        .forward(receiver, &ClientEvent::ManifestReady, now)
        .unwrap();
}

#[test]
fn room_code_and_credentials_are_distinct_and_single_use() {
    let now = Instant::now();
    let mut rooms = Rooms::default();
    let lease = rooms.create("source", now, 1_000).unwrap();
    assert_eq!(lease.code.len(), 8);
    assert!(lease.code.bytes().all(|byte| byte.is_ascii_digit()));
    assert_eq!(lease.expires_at, 601_000);
    assert_eq!(lease.token.len(), 43);
    assert_eq!(
        rooms
            .connect(&lease.code, Role::Sender, &"x".repeat(43), 1, now)
            .err(),
        Some(Error::Unauthorized)
    );
    rooms
        .connect(&lease.code, Role::Sender, &lease.token, 1, now)
        .unwrap();
    assert_eq!(
        rooms
            .connect(&lease.code, Role::Sender, &lease.token, 2, now)
            .err(),
        Some(Error::Unauthorized)
    );
    assert_eq!(
        rooms
            .connect(&lease.code, Role::Receiver, &lease.token, 2, now)
            .err(),
        Some(Error::Unauthorized)
    );
    rooms.join(&lease.code, "other", now).unwrap();
    assert_eq!(
        rooms.join(&lease.code, "third", now).err(),
        Some(Error::RoomFull)
    );
}

#[test]
fn wrong_codes_and_attempts_are_bounded() {
    let now = Instant::now();
    let mut rooms = Rooms::<u8>::default();
    assert_eq!(
        rooms.join("abcdef12", "source", now).err(),
        Some(Error::InvalidCode)
    );
    for _ in 0..19 {
        assert_eq!(
            rooms.join("12345678", "source", now).err(),
            Some(Error::RoomNotFound)
        );
    }
    assert_eq!(
        rooms.join("12345678", "source", now).err(),
        Some(Error::RateLimited)
    );
    assert_eq!(
        rooms.join("12345678", "source", now + RATE_WINDOW).err(),
        Some(Error::RoomNotFound)
    );
    for _ in 0..10 {
        rooms.create("owner", now, 0).unwrap();
    }
    assert_eq!(
        rooms.create("owner", now, 0).err(),
        Some(Error::RateLimited)
    );
}

#[test]
fn abandoned_invites_and_idle_peers_expire() {
    let now = Instant::now();
    let mut rooms = Rooms::<u8>::default();
    let lease = rooms.create("owner", now, 0).unwrap();
    assert_eq!(
        rooms.join(&lease.code, "other", now + INVITE_TTL).err(),
        Some(Error::RoomExpired)
    );
    let (mut rooms, sender, receiver, now) = paired();
    rooms
        .touch(&sender, now + Duration::from_secs(119))
        .unwrap();
    rooms
        .touch(&receiver, now + Duration::from_secs(119))
        .unwrap();
    assert!(rooms.expire(now + Duration::from_secs(120)).is_empty());
    assert_eq!(rooms.expire(now + Duration::from_secs(239)).len(), 2);
    assert_eq!(
        rooms.touch(&sender, now + Duration::from_secs(240)),
        Err(Error::RoomNotFound)
    );
}

#[test]
fn file_manifest_enforces_size_count_identity_and_role() {
    let (mut rooms, sender, receiver, now) = paired();
    let files = vec![FileDeclaration {
        id: FILE_ID.to_owned(),
        size: MAX_FILE_SIZE,
    }];
    assert!(
        rooms
            .forward(
                &sender,
                &ClientEvent::Manifest {
                    files: files.clone()
                },
                now
            )
            .is_ok()
    );
    assert_eq!(
        rooms
            .forward(
                &receiver,
                &ClientEvent::Manifest {
                    files: files.clone()
                },
                now
            )
            .err(),
        Some(Error::Forbidden)
    );
    let oversized = vec![FileDeclaration {
        id: FILE_ID.to_owned(),
        size: MAX_FILE_SIZE + 1,
    }];
    assert_eq!(
        rooms
            .forward(&sender, &ClientEvent::Manifest { files: oversized }, now)
            .err(),
        Some(Error::FileTooLarge)
    );
    assert_eq!(
        rooms
            .forward(
                &sender,
                &ClientEvent::Manifest {
                    files: vec![files[0].clone(); 33]
                },
                now
            )
            .err(),
        Some(Error::TooManyFiles)
    );
    assert_eq!(
        rooms
            .forward(
                &sender,
                &ClientEvent::Manifest {
                    files: vec![files[0].clone(); 2]
                },
                now
            )
            .err(),
        Some(Error::ProtocolError)
    );
    assert_eq!(
        rooms
            .forward(&sender, &ClientEvent::ManifestReady, now)
            .err(),
        Some(Error::ProtocolError)
    );
    rooms
        .forward(&receiver, &ClientEvent::ManifestReady, now)
        .unwrap();
    assert_eq!(
        rooms
            .forward(&receiver, &ClientEvent::ManifestReady, now)
            .err(),
        Some(Error::ProtocolError)
    );
}

#[test]
fn relay_requires_receiver_admission_and_tracks_exact_file_bytes() {
    let (mut rooms, sender, receiver, now) = paired();
    assert_eq!(
        rooms.binary(&sender, &packet(1, 1, 1), now),
        Err(Error::Forbidden)
    );
    // 验证码确认等控制消息应在文件声明前可用。
    assert_eq!(rooms.binary(&sender, &packet(0, 1, 5), now), Ok(2));
    admit(&mut rooms, &sender, &receiver, 3, now);
    assert_eq!(rooms.binary(&sender, &packet(1, 2, 3), now), Ok(2));
    assert_eq!(
        rooms.binary(&sender, &packet(1, 3, 1), now),
        Err(Error::TransferLimit)
    );
    assert_eq!(
        rooms.binary(&sender, &packet(1, 2, 3), now),
        Err(Error::ProtocolError)
    );
    assert_eq!(
        rooms.binary(&receiver, &packet(1, 1, 1), now),
        Err(Error::Forbidden)
    );
    let mut unknown = packet(1, 3, 1).to_vec();
    unknown[21] = 2;
    assert_eq!(
        rooms.binary(&sender, &unknown.into(), now),
        Err(Error::ProtocolError)
    );
}

#[test]
fn disconnect_removes_room_and_does_not_affect_another_room() {
    let (mut rooms, sender, _, now) = paired();
    let other = rooms.create("third", now, 0).unwrap();
    assert_eq!(rooms.disconnect(&sender).len(), 2);
    assert!(rooms.disconnect(&sender).is_empty());
    assert!(rooms.join(&other.code, "fourth", now).is_ok());
}

#[test]
fn long_unicode_batch_control_fits_without_relaxing_frame_limit() {
    let (mut rooms, sender, _, now) = paired();
    let files: Vec<_> = (1..=MAX_FILES)
        .map(|index| {
            serde_json::json!({
                "id": format!("{index:032x}"),
                "name": "文".repeat(240),
                "size": 1,
            })
        })
        .collect();
    let offer =
        serde_json::to_vec(&serde_json::json!({ "type": "offer", "files": files })).unwrap();
    assert!(offer.len() > 16 * 1024);
    // GCM 密文在明文长度之外另有固定 tag；后端不解析文件名，只验证帧总长。
    let control = packet(0, 1, offer.len());
    assert!(control.len() < MAX_FRAME_SIZE);
    assert_eq!(rooms.binary(&sender, &control, now), Ok(2));
    let exact_limit = packet(0, 2, MAX_FRAME_SIZE - FRAME_HEADER_SIZE - GCM_TAG_SIZE);
    assert_eq!(exact_limit.len(), 64 * 1024);
    assert_eq!(rooms.binary(&sender, &exact_limit, now), Ok(2));
    let oversized = packet(0, 3, MAX_FRAME_SIZE - FRAME_HEADER_SIZE - GCM_TAG_SIZE + 1);
    assert_eq!(oversized.len(), 64 * 1024 + 1);
    assert_eq!(
        rooms.binary(&sender, &oversized, now),
        Err(Error::ProtocolError)
    );
}

#[test]
fn frames_reject_oversized_invalid_headers_and_zero_counters() {
    let (mut rooms, sender, _, now) = paired();
    assert_eq!(
        rooms.binary(&sender, &Bytes::new(), now),
        Err(Error::ProtocolError)
    );
    assert_eq!(
        rooms.binary(&sender, &packet(0, 0, 1), now),
        Err(Error::ProtocolError)
    );
    assert_eq!(
        rooms.binary(&sender, &packet(0, 1, MAX_CONTROL_SIZE), now),
        Err(Error::ProtocolError)
    );
    assert_eq!(
        rooms.binary(&sender, &packet(1, 1, MAX_FRAME_SIZE), now),
        Err(Error::ProtocolError)
    );
    let mut invalid = packet(0, 1, 0).to_vec();
    invalid[21] = 1;
    assert_eq!(
        rooms.binary(&sender, &invalid.into(), now),
        Err(Error::ProtocolError)
    );
}
