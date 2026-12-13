use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use quick_transfer_core::{FRAME_HEADER_SIZE, GCM_TAG_SIZE, MAX_FILE_SIZE};
use quick_transfer_server::{AppState, Config, router};
use reqwest::{Client, StatusCode};
use serde_json::{Value, json};
use tokio::net::{TcpListener, TcpStream};
use tokio::task::JoinHandle;
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::{Message, client::IntoClientRequest};

const ORIGIN: &str = "http://client.test";
type Socket = WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>;

struct TestServer {
    address: SocketAddr,
    state: Arc<AppState>,
    task: JoinHandle<()>,
    client: Client,
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.state.shutdown();
        self.task.abort();
    }
}

impl TestServer {
    async fn new() -> Self {
        Self::with_trusted_proxies(Vec::new()).await
    }
    async fn with_trusted_proxies(trusted_proxies: Vec<IpAddr>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let state = AppState::new(Config {
            bind: address,
            public_origin: ORIGIN.to_owned(),
            web_dir: PathBuf::from("not-existing-test-web"),
            stun_urls: Vec::new(),
            trusted_proxies,
        });
        let app = router(state.clone());
        let task = tokio::spawn(async move {
            axum::serve(
                listener,
                app.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await
            .unwrap();
        });
        Self {
            address,
            state,
            task,
            client: Client::new(),
        }
    }
    fn url(&self, path: &str) -> String {
        format!("http://{}{path}", self.address)
    }
    async fn post(&self, path: &str, value: Value) -> reqwest::Response {
        self.client
            .post(self.url(path))
            .header("origin", ORIGIN)
            .json(&value)
            .send()
            .await
            .unwrap()
    }
    async fn forwarded_post(
        &self,
        path: &str,
        forwarded: &[&str],
        value: Value,
    ) -> reqwest::Response {
        let mut request = self
            .client
            .post(self.url(path))
            .header("origin", ORIGIN)
            .json(&value);
        for address in forwarded {
            request = request.header("x-forwarded-for", *address);
        }
        request.send().await.unwrap()
    }
    async fn create(&self) -> Value {
        self.post("/api/rooms", json!({}))
            .await
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap()
    }
    async fn join(&self, code: &str) -> Value {
        self.post("/api/rooms/join", json!({"code":code}))
            .await
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap()
    }
    async fn authenticate(&self, lease: &Value) -> Socket {
        let mut request = format!("ws://{}/api/socket", self.address)
            .into_client_request()
            .unwrap();
        request
            .headers_mut()
            .insert("origin", ORIGIN.parse().unwrap());
        let (mut socket, _) = tokio_tungstenite::connect_async(request).await.unwrap();
        socket.send(Message::Text(json!({"type":"authenticate", "code":lease["code"], "role":lease["role"], "token":lease["token"]}).to_string().into())).await.unwrap();
        socket
    }
    async fn socket(&self, lease: &Value) -> Socket {
        let mut socket = self.authenticate(lease).await;
        assert_eq!(event(&mut socket).await["type"], "ready");
        socket
    }
    async fn pair(&self) -> (Socket, Socket, String) {
        let owner = self.create().await;
        let guest = self.join(owner["code"].as_str().unwrap()).await;
        let mut sender = self.socket(&owner).await;
        let mut receiver = self.socket(&guest).await;
        assert_eq!(event(&mut sender).await["type"], "peer-connected");
        assert_eq!(event(&mut receiver).await["type"], "peer-connected");
        hello(&mut sender, &mut receiver).await;
        (sender, receiver, owner["code"].as_str().unwrap().to_owned())
    }
}

async fn event(socket: &mut Socket) -> Value {
    let message = tokio::time::timeout(Duration::from_secs(3), socket.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let Message::Text(text) = message else {
        panic!("expected text event");
    };
    serde_json::from_str(&text).unwrap()
}

async fn send(socket: &mut Socket, value: Value) {
    socket
        .send(Message::Text(value.to_string().into()))
        .await
        .unwrap();
}

async fn hello(sender: &mut Socket, receiver: &mut Socket) {
    send(sender, json!({"type":"signal","data":{"kind":"hello"}})).await;
    assert_eq!(event(receiver).await["data"]["kind"], "hello");
    send(receiver, json!({"type":"signal","data":{"kind":"hello"}})).await;
    assert_eq!(event(sender).await["data"]["kind"], "hello");
}

fn binary(kind: u8, counter: u32, size: usize) -> Vec<u8> {
    let mut bytes = vec![0; FRAME_HEADER_SIZE + GCM_TAG_SIZE + size];
    bytes[0] = 1;
    bytes[1] = kind;
    bytes[2..6].copy_from_slice(&counter.to_be_bytes());
    if kind == 1 {
        bytes[21] = 1;
    }
    bytes
}

#[tokio::test]
async fn trusted_proxy_keeps_create_and_join_limits_per_client_ip() {
    let server = TestServer::with_trusted_proxies(vec!["127.0.0.1".parse().unwrap()]).await;
    for source in ["203.0.113.1", "2001:db8::1"] {
        for _ in 0..10 {
            assert_eq!(
                server
                    .forwarded_post("/api/rooms", &[source], json!({}))
                    .await
                    .status(),
                StatusCode::OK
            );
        }
        assert_eq!(
            server
                .forwarded_post("/api/rooms", &[source], json!({}))
                .await
                .status(),
            StatusCode::TOO_MANY_REQUESTS
        );
        for _ in 0..20 {
            let response = server
                .forwarded_post("/api/rooms/join", &[source], json!({"code":"bad"}))
                .await;
            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
            assert_eq!(
                response.json::<Value>().await.unwrap()["error"],
                "INVALID_CODE"
            );
        }
        assert_eq!(
            server
                .forwarded_post("/api/rooms/join", &[source], json!({"code":"bad"}))
                .await
                .status(),
            StatusCode::TOO_MANY_REQUESTS
        );
    }
    // IPv6 的不同合法写法不能绕过同一个 IP 的限流。
    for (path, body) in [
        ("/api/rooms", json!({})),
        ("/api/rooms/join", json!({"code":"bad"})),
    ] {
        assert_eq!(
            server
                .forwarded_post(path, &["2001:0db8:0:0::1"], body)
                .await
                .status(),
            StatusCode::TOO_MANY_REQUESTS
        );
    }
}

#[tokio::test]
async fn untrusted_connections_cannot_evade_limits_with_forged_headers() {
    for trusted_proxies in [Vec::new(), vec!["192.0.2.1".parse().unwrap()]] {
        let server = TestServer::with_trusted_proxies(trusted_proxies).await;
        for (path, body, limit, allowed) in [
            ("/api/rooms", json!({}), 10, StatusCode::OK),
            (
                "/api/rooms/join",
                json!({"code":"bad"}),
                20,
                StatusCode::BAD_REQUEST,
            ),
        ] {
            for index in 0..=limit {
                let forwarded = if index == 0 {
                    "malformed, forged".to_owned()
                } else {
                    format!("198.51.100.{index}")
                };
                assert_eq!(
                    server
                        .forwarded_post(path, &[&forwarded], body.clone())
                        .await
                        .status(),
                    if index < limit {
                        allowed
                    } else {
                        StatusCode::TOO_MANY_REQUESTS
                    }
                );
            }
        }
    }
}

#[tokio::test]
async fn trusted_proxy_rejects_invalid_forwarding_without_relaxing_origin() {
    let server = TestServer::with_trusted_proxies(vec!["127.0.0.1".parse().unwrap()]).await;
    for (path, body) in [
        ("/api/rooms", json!({})),
        ("/api/rooms/join", json!({"code":"bad"})),
    ] {
        for forwarded in [
            vec!["invalid"],
            vec!["203.0.113.1, 198.51.100.1"],
            vec!["203.0.113.1:1234"],
            vec!["[2001:db8::1]"],
            vec!["203.0.113.1", "203.0.113.1"],
        ] {
            let response = server.forwarded_post(path, &forwarded, body.clone()).await;
            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
            assert_eq!(
                response.json::<Value>().await.unwrap()["error"],
                "INVALID_REQUEST"
            );
        }
        let response = server
            .client
            .post(server.url(path))
            .header("origin", "https://drive.yxswy.com")
            .header("x-forwarded-for", "203.0.113.1")
            .json(&body)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }
}

#[tokio::test]
async fn http_rejects_cross_origin_requests_and_invalid_codes() {
    let server = TestServer::new().await;
    let health = server
        .client
        .get(server.url("/health"))
        .send()
        .await
        .unwrap();
    assert_eq!(health.status(), StatusCode::OK);
    assert_eq!(health.headers()["x-content-type-options"], "nosniff");
    let config: Value = server
        .client
        .get(server.url("/api/config"))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(config["maxFileSize"], MAX_FILE_SIZE);
    assert_eq!(config["maxFiles"], 32);
    let response = server
        .client
        .post(server.url("/api/rooms"))
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let response = server
        .client
        .post(server.url("/api/rooms"))
        .header("origin", "http://untrusted.test")
        .json(&json!({}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    let response = server.post("/api/rooms/join", json!({"code":"bad"})).await;
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        response.json::<Value>().await.unwrap()["error"],
        "INVALID_CODE"
    );
    let lease = server.create().await;
    assert_eq!(lease["role"], "sender");
    server.join(lease["code"].as_str().unwrap()).await;
    assert_eq!(
        server
            .post("/api/rooms/join", json!({"code":lease["code"]}))
            .await
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        server
            .client
            .get(server.url("/api/unknown"))
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn socket_relays_control_manifest_and_bounded_file_data() {
    let server = TestServer::new().await;
    let (mut sender, mut receiver, code) = server.pair().await;
    send(
        &mut sender,
        json!({"type":"signal","data":{"type":"test","value":7}}),
    )
    .await;
    assert_eq!(event(&mut receiver).await["data"]["value"], 7);
    // 应用层加密控制先于文件声明，服务器只能看到帧头和密文长度。
    let control = binary(0, 1, 4);
    sender
        .send(Message::Binary(control.clone().into()))
        .await
        .unwrap();
    let received = tokio::time::timeout(Duration::from_secs(3), receiver.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(received.into_data().as_ref(), control.as_slice());
    send(
        &mut sender,
        json!({"type":"manifest","files":[{"id":"00000000000000000000000000000001","size":3}]}),
    )
    .await;
    assert_eq!(event(&mut receiver).await["type"], "manifest");
    send(&mut receiver, json!({"type":"manifest-ready"})).await;
    assert_eq!(event(&mut sender).await["type"], "manifest-ready");
    let packet = binary(1, 2, 3);
    sender
        .send(Message::Binary(packet.clone().into()))
        .await
        .unwrap();
    let received = tokio::time::timeout(Duration::from_secs(3), receiver.next())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(received.into_data().as_ref(), packet.as_slice());
    sender
        .send(Message::Binary(binary(1, 3, 1).into()))
        .await
        .unwrap();
    assert_eq!(event(&mut sender).await["error"], "TRANSFER_LIMIT");
    assert_eq!(event(&mut receiver).await["type"], "peer-left");
    send(&mut receiver, json!({"type":"ping"})).await;
    assert_eq!(event(&mut receiver).await["type"], "pong");
    assert_eq!(
        server
            .post("/api/rooms/join", json!({"code":code}))
            .await
            .status(),
        StatusCode::OK
    );
}

#[tokio::test]
async fn oversize_manifest_is_rejected_and_leave_notifies_peer() {
    let server = TestServer::new().await;
    let (mut sender, mut receiver, _) = server.pair().await;
    send(&mut sender, json!({"type":"manifest","files":[{"id":"00000000000000000000000000000001","size":MAX_FILE_SIZE+1}]})).await;
    assert_eq!(event(&mut sender).await["error"], "FILE_TOO_LARGE");
    assert_eq!(event(&mut receiver).await["type"], "peer-left");
    let (mut sender, mut receiver, _) = server.pair().await;
    send(&mut sender, json!({"type":"leave"})).await;
    assert_eq!(event(&mut receiver).await["type"], "peer-left");
}

#[tokio::test]
async fn page_refresh_keeps_room_and_same_credential_can_reconnect() {
    let server = TestServer::new().await;
    let owner = server.create().await;
    let guest = server.join(owner["code"].as_str().unwrap()).await;
    let mut sender = server.socket(&owner).await;
    let mut receiver = server.socket(&guest).await;
    assert_eq!(event(&mut sender).await["type"], "peer-connected");
    assert_eq!(event(&mut receiver).await["type"], "peer-connected");
    hello(&mut sender, &mut receiver).await;
    sender
        .send(Message::Binary(binary(0, 50, 1).into()))
        .await
        .unwrap();
    assert!(matches!(
        receiver.next().await.unwrap().unwrap(),
        Message::Binary(_)
    ));
    sender.close(None).await.unwrap();
    assert_eq!(event(&mut receiver).await["type"], "peer-disconnected");
    // 原接收身份保留，不可借刷新向房间再加入第三人。
    assert_eq!(
        server
            .post("/api/rooms/join", json!({"code":owner["code"]}))
            .await
            .status(),
        StatusCode::CONFLICT
    );
    send(&mut receiver, json!({"type":"ping"})).await;
    assert_eq!(event(&mut receiver).await["type"], "pong");
    let mut resumed = server.socket(&owner).await;
    assert_eq!(event(&mut resumed).await["type"], "peer-connected");
    assert_eq!(event(&mut receiver).await["type"], "peer-connected");
    hello(&mut resumed, &mut receiver).await;
    resumed
        .send(Message::Binary(binary(0, 1, 1).into()))
        .await
        .unwrap();
    assert!(matches!(
        receiver.next().await.unwrap().unwrap(),
        Message::Binary(_)
    ));
    send(&mut resumed, json!({"type":"leave"})).await;
    assert_eq!(event(&mut receiver).await["type"], "peer-left");
    send(&mut receiver, json!({"type":"ping"})).await;
    assert_eq!(event(&mut receiver).await["type"], "pong");
    let replacement = server.join(owner["code"].as_str().unwrap()).await;
    assert_eq!(replacement["role"], "sender");
    let mut fresh_sender = server.socket(&replacement).await;
    assert_eq!(event(&mut receiver).await["type"], "peer-connected");
    assert_eq!(event(&mut fresh_sender).await["type"], "peer-connected");
    hello(&mut fresh_sender, &mut receiver).await;
    send(&mut fresh_sender, json!({"type":"leave"})).await;
    assert_eq!(event(&mut receiver).await["type"], "peer-left");
    send(&mut receiver, json!({"type":"leave"})).await;
    // 等待最后成员的关闭握手，保证删除已经落地而不是依赖调度时序。
    assert!(matches!(receiver.next().await, Some(Ok(Message::Close(_)))));
    assert_eq!(
        server
            .post("/api/rooms/join", json!({"code":owner["code"]}))
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn waiting_sender_refresh_does_not_need_a_new_room_code() {
    let server = TestServer::new().await;
    let owner = server.create().await;
    let mut sender = server.socket(&owner).await;
    sender.close(None).await.unwrap();
    // 读取关闭回执，确保服务器已完成 detach，避免把同角色活连接策略当作失败。
    let _ = sender.next().await;
    let mut sender = server.socket(&owner).await;
    let guest = server.join(owner["code"].as_str().unwrap()).await;
    let mut receiver = server.socket(&guest).await;
    assert_eq!(event(&mut sender).await["type"], "peer-connected");
    assert_eq!(event(&mut receiver).await["type"], "peer-connected");
    hello(&mut sender, &mut receiver).await;
    send(&mut sender, json!({"type":"leave"})).await;
    assert_eq!(event(&mut receiver).await["type"], "peer-left");
}

#[tokio::test]
async fn either_member_can_leave_and_replacements_cannot_reuse_old_identity() {
    let server = TestServer::new().await;
    let first = server.create().await;
    let second = server.join(first["code"].as_str().unwrap()).await;
    let mut sender = server.socket(&first).await;
    let mut receiver = server.socket(&second).await;
    assert_eq!(event(&mut sender).await["type"], "peer-connected");
    assert_eq!(event(&mut receiver).await["type"], "peer-connected");
    hello(&mut sender, &mut receiver).await;
    sender
        .send(Message::Binary(binary(0, 99, 1).into()))
        .await
        .unwrap();
    assert!(matches!(
        receiver.next().await.unwrap().unwrap(),
        Message::Binary(_)
    ));
    send(&mut receiver, json!({"type":"leave"})).await;
    assert_eq!(event(&mut sender).await["type"], "peer-left");
    send(&mut sender, json!({"type":"ping"})).await;
    assert_eq!(event(&mut sender).await["type"], "pong");
    let replacement = server.join(first["code"].as_str().unwrap()).await;
    assert_eq!(replacement["role"], "receiver");
    let mut stale = server.authenticate(&second).await;
    assert_eq!(event(&mut stale).await["error"], "UNAUTHORIZED");
    let mut fresh_receiver = server.socket(&replacement).await;
    assert_eq!(event(&mut sender).await["type"], "peer-connected");
    assert_eq!(event(&mut fresh_receiver).await["type"], "peer-connected");
    hello(&mut sender, &mut fresh_receiver).await;
    sender
        .send(Message::Binary(binary(0, 1, 1).into()))
        .await
        .unwrap();
    assert!(matches!(
        fresh_receiver.next().await.unwrap().unwrap(),
        Message::Binary(_)
    ));
    server.state.shutdown();
    assert_eq!(event(&mut sender).await["type"], "room-closed");
    assert_eq!(event(&mut fresh_receiver).await["type"], "room-closed");
}
