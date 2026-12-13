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
    handshake(
        &mut rooms,
        &sender_handle.handle,
        &receiver_handle.handle,
        now,
    );
    (rooms, sender_handle.handle, receiver_handle.handle, now)
}

fn handshake(rooms: &mut Rooms<u8>, sender: &Handle, receiver: &Handle, now: Instant) {
    for handle in [sender, receiver] {
        rooms
            .forward(
                handle,
                &ClientEvent::Signal {
                    data: serde_json::json!({ "kind": "hello" }),
                },
                now,
            )
            .unwrap();
    }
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
fn room_code_and_credentials_are_distinct_and_allow_only_one_live_connection() {
    let now = Instant::now();
    let mut rooms = Rooms::default();
    let lease = rooms.create("source", now, 1_000).unwrap();
    assert_eq!(lease.code.len(), 8);
    assert!(lease.code.bytes().all(|byte| byte.is_ascii_digit()));
    assert_eq!(lease.expires_at, 86_401_000);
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
        rooms.join(&lease.code, "other", now + IDLE_TTL).err(),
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
    let notices = rooms.expire(now + Duration::from_secs(239));
    assert_eq!(notices.len(), 2);
    assert!(
        notices
            .iter()
            .all(|notice| matches!(notice.event, ServerEvent::RoomClosed))
    );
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
fn explicit_leave_releases_only_own_slot_and_preserves_the_other_member() {
    let (mut rooms, sender, receiver, now) = paired();
    let code = sender.code.clone();
    let other = rooms.create("third", now, 0).unwrap();
    let notices = rooms.leave(&sender, now);
    assert_eq!(notices.len(), 1);
    assert_eq!(notices[0].target, 2);
    assert!(matches!(notices[0].event, ServerEvent::PeerLeft));
    assert!(rooms.leave(&sender, now).is_empty());
    assert!(rooms.touch(&receiver, now).is_ok());
    let newcomer = rooms.join(&code, "newcomer", now).unwrap();
    assert_eq!(newcomer.role, Role::Sender);
    let replacement = rooms
        .connect(&code, newcomer.role, &newcomer.token, 3, now)
        .unwrap();
    assert_eq!(replacement.peer, Some(2));
    assert!(replacement.handle.member_epoch > sender.member_epoch);
    assert_eq!(rooms.touch(&sender, now), Err(Error::Unauthorized));
    assert!(rooms.leave(&sender, now).is_empty());
    assert!(rooms.touch(&replacement.handle, now).is_ok());
    assert!(rooms.join(&other.code, "fourth", now).is_ok());
    // 换成员必须重建握手，不能沿用上一成员已经通过的密文准入。
    assert_eq!(
        rooms.binary(&receiver, &packet(0, 1, 1), now),
        Err(Error::PeerUnavailable)
    );
    handshake(&mut rooms, &replacement.handle, &receiver, now);
    assert_eq!(
        rooms.binary(&replacement.handle, &packet(0, 1, 1), now),
        Ok(2)
    );
}

#[test]
fn encrypted_transfer_control_keeps_members_until_explicit_leave_and_empty_room_cleanup() {
    let (mut rooms, sender, receiver, now) = paired();
    admit(&mut rooms, &sender, &receiver, 3, now);
    assert_eq!(rooms.binary(&sender, &packet(1, 1, 1), now), Ok(2));

    // 取消等控制内容只有两端能解密；转发控制帧不能等同于成员 leave。
    assert_eq!(rooms.binary(&sender, &packet(0, 2, 40), now), Ok(2));
    assert_eq!(rooms.binary(&receiver, &packet(0, 1, 40), now), Ok(1));
    assert!(rooms.touch(&sender, now).is_ok());
    assert!(rooms.touch(&receiver, now).is_ok());
    assert_eq!(
        rooms.join(&sender.code, "third", now).err(),
        Some(Error::RoomFull)
    );

    // 同房间重试使用新的声明；旧文件字节不能污染下一次传输。
    rooms
        .forward(
            &sender,
            &ClientEvent::Manifest {
                files: vec![FileDeclaration {
                    id: "00000000000000000000000000000002".to_owned(),
                    size: 3,
                }],
            },
            now,
        )
        .unwrap();
    rooms
        .forward(&receiver, &ClientEvent::ManifestReady, now)
        .unwrap();
    assert_eq!(
        rooms.binary(&sender, &packet(1, 3, 1), now),
        Err(Error::ProtocolError)
    );
    let mut next = packet(1, 3, 3).to_vec();
    next[21] = 2;
    assert_eq!(rooms.binary(&sender, &next.into(), now), Ok(2));

    let notices = rooms.leave(&sender, now);
    assert_eq!(notices.len(), 1);
    assert!(matches!(notices[0].event, ServerEvent::PeerLeft));
    assert!(rooms.touch(&receiver, now).is_ok());
    assert!(rooms.join(&sender.code, "replacement", now).is_ok());
    rooms.leave(&receiver, now);
    assert_eq!(
        rooms.join(&sender.code, "after-empty", now).err(),
        Some(Error::RoomNotFound)
    );
}

#[test]
fn last_explicit_member_removes_room_even_if_another_identity_was_temporarily_reserved() {
    let (mut rooms, sender, receiver, now) = paired();
    rooms.disconnect(&receiver, now);
    assert!(rooms.leave(&sender, now).is_empty());
    assert_eq!(
        rooms.join(&sender.code, "next", now).err(),
        Some(Error::RoomNotFound)
    );
    assert_eq!(rooms.touch(&receiver, now), Err(Error::RoomNotFound));

    let (mut rooms, sender, receiver, now) = paired();
    rooms.leave(&sender, now);
    assert!(rooms.leave(&receiver, now).is_empty());
    assert_eq!(
        rooms.join(&receiver.code, "next", now).err(),
        Some(Error::RoomNotFound)
    );
}

#[test]
fn expired_member_and_unclaimed_slot_do_not_end_a_live_members_room() {
    let (mut rooms, sender, receiver, now) = paired();
    rooms.disconnect(&receiver, now);
    rooms
        .touch(&sender, now + IDLE_TTL - Duration::from_secs(1))
        .unwrap();
    let notices = rooms.expire(now + IDLE_TTL);
    assert_eq!(notices.len(), 1);
    assert_eq!(notices[0].target, 1);
    assert!(matches!(notices[0].event, ServerEvent::PeerLeft));
    assert!(rooms.touch(&sender, now + IDLE_TTL).is_ok());
    let replacement = rooms
        .join(&sender.code, "replacement", now + IDLE_TTL)
        .unwrap();
    assert_eq!(replacement.role, Role::Receiver);
    assert_eq!(
        rooms.touch(&receiver, now + IDLE_TTL),
        Err(Error::Unauthorized)
    );
    // 已获得准入但从未连接的标签页也只占用120秒，不会永久封住空槽。
    rooms
        .touch(&sender, now + IDLE_TTL * 2 - Duration::from_secs(1))
        .unwrap();
    let notices = rooms.expire(now + IDLE_TTL * 2);
    assert_eq!(notices.len(), 1);
    assert!(matches!(notices[0].event, ServerEvent::PeerLeft));
    let fresh = rooms
        .join(&sender.code, "fresh", now + IDLE_TTL * 2)
        .unwrap();
    assert_eq!(fresh.role, Role::Receiver);
    assert_eq!(
        rooms
            .connect(
                &fresh.code,
                replacement.role,
                &replacement.token,
                4,
                now + IDLE_TTL * 2
            )
            .err(),
        Some(Error::Unauthorized)
    );
    assert!(
        rooms
            .connect(&fresh.code, fresh.role, &fresh.token, 5, now + IDLE_TTL * 2)
            .is_ok()
    );
}

#[test]
fn idle_socket_expiry_revokes_only_its_member_and_keeps_the_room_online() {
    let (mut rooms, sender, receiver, now) = paired();
    rooms
        .touch(&sender, now + IDLE_TTL - Duration::from_secs(1))
        .unwrap();
    let notices = rooms.expire(now + IDLE_TTL);
    assert_eq!(notices.len(), 2);
    assert!(
        notices
            .iter()
            .any(|notice| notice.target == 2 && matches!(notice.event, ServerEvent::MemberExpired))
    );
    assert!(
        notices
            .iter()
            .any(|notice| notice.target == 1 && matches!(notice.event, ServerEvent::PeerLeft))
    );
    assert!(
        notices
            .iter()
            .all(|notice| !matches!(notice.event, ServerEvent::RoomClosed))
    );
    assert!(rooms.touch(&sender, now + IDLE_TTL).is_ok());
    assert_eq!(
        rooms.touch(&receiver, now + IDLE_TTL),
        Err(Error::Unauthorized)
    );
    let replacement = rooms
        .join(&sender.code, "replacement", now + IDLE_TTL)
        .unwrap();
    assert_eq!(replacement.role, Role::Receiver);
    assert!(
        rooms
            .connect(
                &sender.code,
                replacement.role,
                &replacement.token,
                3,
                now + IDLE_TTL
            )
            .is_ok()
    );
}

#[test]
fn online_single_member_has_no_ten_minute_invitation_cutoff_but_keeps_absolute_lifetime() {
    let now = Instant::now();
    let mut rooms = Rooms::<u8>::default();
    let lease = rooms.create("first", now, 0).unwrap();
    let member = rooms
        .connect(&lease.code, lease.role, &lease.token, 1, now)
        .unwrap()
        .handle;
    for minute in 1..=11 {
        rooms
            .touch(&member, now + Duration::from_secs(minute * 60))
            .unwrap();
        assert!(
            rooms
                .expire(now + Duration::from_secs(minute * 60))
                .is_empty()
        );
    }
    assert!(
        rooms
            .join(&lease.code, "second", now + Duration::from_secs(661))
            .is_ok()
    );
    // 只保留原来的24小时绝对上限，不借持续心跳无限延长同一房间。
    for minute in 12..1440 {
        rooms.expire(now + Duration::from_secs(minute * 60));
        rooms
            .touch(&member, now + Duration::from_secs(minute * 60))
            .unwrap();
    }
    let notices = rooms.expire(now + SESSION_TTL);
    assert_eq!(notices.len(), 1);
    assert!(matches!(notices[0].event, ServerEvent::RoomClosed));
    assert_eq!(
        rooms.join(&lease.code, "new", now + SESSION_TTL).err(),
        Some(Error::RoomNotFound)
    );
}

#[test]
fn waiting_room_refresh_recovers_same_identity_and_old_handle_cannot_close_it() {
    let now = Instant::now();
    let mut rooms = Rooms::<u8>::default();
    let lease = rooms.create("owner", now, 0).unwrap();
    let original = rooms
        .connect(&lease.code, lease.role, &lease.token, 1, now)
        .unwrap()
        .handle;
    assert!(
        rooms
            .disconnect(&original, now + Duration::from_secs(1))
            .is_empty()
    );
    let recovered = rooms
        .connect(
            &lease.code,
            lease.role,
            &lease.token,
            3,
            now + Duration::from_secs(2),
        )
        .unwrap();
    assert!(recovered.peer.is_none());
    assert_eq!(
        rooms.touch(&original, now + Duration::from_secs(3)),
        Err(Error::Unauthorized)
    );
    assert!(
        rooms
            .disconnect(&original, now + Duration::from_secs(3))
            .is_empty()
    );
    assert!(
        rooms
            .leave(&original, now + Duration::from_secs(3))
            .is_empty()
    );
    assert!(
        rooms
            .touch(&recovered.handle, now + Duration::from_secs(3))
            .is_ok()
    );
    assert!(
        rooms
            .join(&lease.code, "guest", now + Duration::from_secs(3))
            .is_ok()
    );
}

#[test]
fn disconnected_room_has_exact_grace_for_the_last_reserved_member() {
    let now = Instant::now();
    let mut rooms = Rooms::<u8>::default();
    let lease = rooms.create("owner", now, 0).unwrap();
    let handle = rooms
        .connect(&lease.code, lease.role, &lease.token, 1, now)
        .unwrap()
        .handle;
    rooms.disconnect(&handle, now);
    assert!(
        rooms
            .connect(
                &lease.code,
                lease.role,
                &lease.token,
                2,
                now + IDLE_TTL - Duration::from_millis(1)
            )
            .is_ok()
    );
    let mut rooms = Rooms::<u8>::default();
    let lease = rooms.create("owner", now, 0).unwrap();
    let handle = rooms
        .connect(&lease.code, lease.role, &lease.token, 1, now)
        .unwrap()
        .handle;
    rooms.disconnect(&handle, now);
    assert_eq!(
        rooms
            .connect(&lease.code, lease.role, &lease.token, 2, now + IDLE_TTL)
            .err(),
        Some(Error::RoomExpired)
    );

    let mut rooms = Rooms::<u8>::default();
    let lease = rooms.create("owner", now, 0).unwrap();
    let handle = rooms
        .connect(
            &lease.code,
            lease.role,
            &lease.token,
            1,
            now + IDLE_TTL - Duration::from_secs(1),
        )
        .unwrap()
        .handle;
    rooms.disconnect(&handle, now + IDLE_TTL - Duration::from_secs(1));
    assert!(
        rooms
            .connect(&lease.code, lease.role, &lease.token, 2, now + IDLE_TTL)
            .is_ok()
    );
}

#[test]
fn late_socket_cleanup_does_not_revive_an_already_expired_pair() {
    let (mut rooms, sender, _, now) = paired();
    assert!(rooms.disconnect(&sender, now + IDLE_TTL).is_empty());
    assert_eq!(
        rooms.touch(&sender, now + IDLE_TTL),
        Err(Error::RoomExpired)
    );
    assert_eq!(rooms.expire(now + IDLE_TTL).len(), 2);
}

#[test]
fn refreshed_pair_waits_for_both_hellos_then_resets_counters_and_file_admission() {
    let now = Instant::now();
    let mut rooms = Rooms::<u8>::default();
    let sender = rooms.create("owner", now, 0).unwrap();
    let receiver = rooms.join(&sender.code, "guest", now).unwrap();
    let original = rooms
        .connect(&sender.code, sender.role, &sender.token, 1, now)
        .unwrap()
        .handle;
    let receiver_handle = rooms
        .connect(&receiver.code, receiver.role, &receiver.token, 2, now)
        .unwrap()
        .handle;
    // 初次配对也不能让未握手的密文进入对端。
    assert_eq!(
        rooms.binary(&original, &packet(0, 30, 1), now),
        Err(Error::PeerUnavailable)
    );
    handshake(&mut rooms, &original, &receiver_handle, now);
    admit(&mut rooms, &original, &receiver_handle, 3, now);
    assert_eq!(rooms.binary(&original, &packet(1, 50, 3), now), Ok(2));
    assert_eq!(
        rooms.binary(&receiver_handle, &packet(0, 60, 1), now),
        Ok(1)
    );

    assert_eq!(rooms.disconnect(&original, now), vec![2]);
    assert_eq!(
        rooms.binary(&receiver_handle, &packet(0, 90, 1), now),
        Err(Error::PeerUnavailable)
    );
    let resumed = rooms
        .connect(&sender.code, sender.role, &sender.token, 3, now)
        .unwrap();
    assert_eq!(resumed.peer, Some(2));
    rooms
        .forward(
            &resumed.handle,
            &ClientEvent::Signal {
                data: serde_json::json!({ "kind": "hello" }),
            },
            now,
        )
        .unwrap();
    assert_eq!(
        rooms.binary(&resumed.handle, &packet(0, 80, 1), now),
        Err(Error::PeerUnavailable)
    );
    rooms
        .forward(
            &receiver_handle,
            &ClientEvent::Signal {
                data: serde_json::json!({ "kind": "hello" }),
            },
            now,
        )
        .unwrap();
    assert_eq!(rooms.binary(&resumed.handle, &packet(0, 1, 1), now), Ok(2));
    assert_eq!(rooms.binary(&receiver_handle, &packet(0, 1, 1), now), Ok(3));
    assert_eq!(
        rooms.binary(&resumed.handle, &packet(1, 2, 1), now),
        Err(Error::Forbidden)
    );
    admit(&mut rooms, &resumed.handle, &receiver_handle, 1, now);
    assert_eq!(rooms.binary(&resumed.handle, &packet(1, 2, 1), now), Ok(2));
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
