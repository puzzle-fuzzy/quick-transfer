use std::{io, path::Path, time::Duration};

use bytes::Bytes;
use futures_util::{StreamExt, stream};
use quick_transfer_lan::{FileStatus, Identity, LanConfig, LanEvent, LanNode, MAX_FILE_SIZE};
use reqwest::{Client, Response, StatusCode};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

const API: &str = "/api/quick-transfer/v1";

fn id(value: u64) -> String {
    format!("{value:064x}")
}
fn digest(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}
fn file(value: u64, name: &str, bytes: &[u8]) -> Value {
    json!({"id":id(value),"name":name,"size":bytes.len(),"sha256":digest(bytes)})
}

fn client(identity: &Identity, pin: &str) -> Client {
    Client::builder()
        .use_preconfigured_tls((*identity.client_config(pin).unwrap()).clone())
        .https_only(true)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(2))
        .timeout(Duration::from_secs(5))
        .build()
        .unwrap()
}

struct Fixture {
    directory: tempfile::TempDir,
    node: LanNode,
    sender: Identity,
    client: Client,
    base: String,
    pin: String,
}

impl Fixture {
    async fn new() -> Self {
        let directory = tempfile::tempdir().unwrap();
        let identity = Identity::generate().unwrap();
        let pin = identity.fingerprint();
        let mut config = LanConfig::new("receiver", directory.path());
        config.bind = "127.0.0.1:0".parse().unwrap();
        config.discovery = None;
        config.allow_loopback = true;
        config.offer_timeout = Duration::from_secs(2);
        config.transfer_timeout = Duration::from_secs(10);
        let node = LanNode::start(config, identity).await.unwrap();
        let sender = Identity::generate().unwrap();
        let client = client(&sender, &pin);
        let base = format!("https://{}{API}", node.local_device().address);
        Self {
            directory,
            node,
            sender,
            client,
            base,
            pin,
        }
    }

    fn prepare_body(&self, session: u64, files: Vec<Value>) -> Value {
        json!({"id":id(session),"info":{"protocol":"quick-transfer-lan/1","alias":"sender","fingerprint":self.sender.fingerprint(),"port":53318},"files":files})
    }

    async fn offer(&self, session: u64, files: Vec<Value>, selected: Vec<String>) -> Value {
        let http = self.client.clone();
        let url = format!("{}/prepare", self.base);
        let body = self.prepare_body(session, files);
        let request = tokio::spawn(async move { http.post(url).json(&body).send().await.unwrap() });
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if self
                    .node
                    .pending_offers()
                    .await
                    .iter()
                    .any(|offer| offer.id == id(session))
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        self.node.respond(&id(session), selected).await.unwrap();
        request
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap()
    }

    async fn upload(
        &self,
        http: &Client,
        grant: &Value,
        file_id: &str,
        token: &str,
        bytes: &[u8],
    ) -> Response {
        http.post(format!(
            "{}/upload/{}/{}",
            self.base,
            grant["id"].as_str().unwrap(),
            file_id
        ))
        .bearer_auth(token)
        .body(bytes.to_vec())
        .send()
        .await
        .unwrap()
    }

    async fn half_upload(
        &self,
        grant: &Value,
        file_id: &str,
        bytes: &[u8],
    ) -> (oneshot::Sender<()>, JoinHandle<reqwest::Result<Response>>) {
        let mut events = self.node.subscribe();
        let transfer_id = grant["id"].as_str().unwrap();
        let token = grant["files"][file_id].as_str().unwrap().to_owned();
        let url = format!("{}/upload/{}/{}", self.base, transfer_id, file_id);
        let (release, wait) = oneshot::channel();
        let split = bytes.len() / 2;
        assert!(split > 0 && split < bytes.len());
        let first = Bytes::copy_from_slice(&bytes[..split]);
        let last = Bytes::copy_from_slice(&bytes[split..]);
        let body = stream::once(async move { Ok::<_, io::Error>(first) }).chain(stream::once(
            async move {
                wait.await
                    .map_err(|_| io::Error::other("test upload gate closed"))?;
                Ok::<_, io::Error>(last)
            },
        ));
        let http = self.client.clone();
        let size = bytes.len();
        let request = tokio::spawn(async move {
            http.post(url)
                .bearer_auth(token)
                .header("content-length", size)
                .body(reqwest::Body::wrap_stream(body))
                .send()
                .await
        });
        // Observe consumed bytes, not the directory metadata of a still-open file.
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                if matches!(
                    events.recv().await.expect("receiver event stream closed"),
                    LanEvent::FileProgress {
                        transfer_id: observed_transfer,
                        file_id: observed_file,
                        status: FileStatus::Receiving,
                        bytes: received,
                        total,
                        ..
                    } if observed_transfer == transfer_id
                        && observed_file == file_id
                        && received > 0
                        && received == split as u64
                        && total == size as u64
                ) {
                    break;
                }
            }
        })
        .await
        .expect("receiver did not consume the gated upload's first chunk");
        assert!(
            names(self.directory.path())
                .await
                .iter()
                .any(|name| name.starts_with(".quick-transfer-")),
            "receiving progress must have a temporary file before cancellation"
        );
        (release, request)
    }
}

async fn names(directory: &Path) -> Vec<String> {
    let mut entries = tokio::fs::read_dir(directory).await.unwrap();
    let mut names = Vec::new();
    while let Some(entry) = entries.next_entry().await.unwrap() {
        names.push(entry.file_name().to_str().unwrap().to_owned());
    }
    names.sort();
    names
}

#[tokio::test]
async fn shutdown_waits_for_half_upload_cleanup_without_committing() {
    let value = Fixture::new().await;
    let bytes = b"synthetic half-upload data";
    let grant = value
        .offer(1, vec![file(11, "partial.bin", bytes)], vec![id(11)])
        .await;
    let (gate, request) = value.half_upload(&grant, &id(11), bytes).await;
    tokio::time::timeout(Duration::from_secs(3), value.node.shutdown())
        .await
        .unwrap();
    assert!(
        names(value.directory.path()).await.is_empty(),
        "shutdown returned before temporary files were removed"
    );
    drop(gate);
    let result = tokio::time::timeout(Duration::from_secs(2), request)
        .await
        .unwrap()
        .unwrap();
    assert!(result.is_err() || !result.unwrap().status().is_success());
}

#[tokio::test]
async fn cancel_half_second_file_keeps_the_first_committed_file() {
    let value = Fixture::new().await;
    let first = b"completed synthetic file";
    let second = b"cancel this synthetic partial file";
    let grant = value
        .offer(
            2,
            vec![file(21, "first.bin", first), file(22, "second.bin", second)],
            vec![id(21), id(22)],
        )
        .await;
    let response = value
        .upload(
            &value.client,
            &grant,
            &id(21),
            grant["files"][id(21)].as_str().unwrap(),
            first,
        )
        .await;
    assert!(response.status().is_success());
    let receipt: Value = response.json().await.unwrap();
    assert_eq!(receipt["sha256"], digest(first));
    let (gate, request) = value.half_upload(&grant, &id(22), second).await;
    value
        .node
        .cancel(grant["id"].as_str().unwrap())
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            if names(value.directory.path()).await == ["first.bin"] {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        tokio::fs::read(value.directory.path().join("first.bin"))
            .await
            .unwrap(),
        first
    );
    drop(gate);
    let result = tokio::time::timeout(Duration::from_secs(2), request)
        .await
        .unwrap()
        .unwrap();
    assert!(result.is_err() || !result.unwrap().status().is_success());
    let report = value.node.reports().await.pop().unwrap();
    assert_eq!(
        report
            .files
            .iter()
            .find(|row| row.id == id(21))
            .unwrap()
            .status,
        quick_transfer_lan::FileStatus::Received
    );
    assert_eq!(
        report
            .files
            .iter()
            .find(|row| row.id == id(22))
            .unwrap()
            .status,
        quick_transfer_lan::FileStatus::Cancelled
    );
    value.node.shutdown().await;
}

#[tokio::test]
async fn wrong_peer_token_and_unselected_file_do_not_consume_the_grant() {
    let value = Fixture::new().await;
    let bytes = b"good";
    let grant = value
        .offer(
            3,
            vec![
                file(31, "allowed.bin", bytes),
                file(32, "unselected.bin", b"no"),
            ],
            vec![id(31)],
        )
        .await;
    let token = grant["files"][id(31)].as_str().unwrap();
    let stranger = client(&Identity::generate().unwrap(), &value.pin);
    assert_eq!(
        value
            .upload(&stranger, &grant, &id(31), token, bytes)
            .await
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        value
            .upload(&value.client, &grant, &id(31), &"0".repeat(64), bytes)
            .await
            .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        value
            .upload(&value.client, &grant, &id(32), token, b"no")
            .await
            .status(),
        StatusCode::FORBIDDEN
    );
    assert!(names(value.directory.path()).await.is_empty());
    let response = value
        .upload(&value.client, &grant, &id(31), token, bytes)
        .await;
    assert!(response.status().is_success());
    assert_eq!(names(value.directory.path()).await, ["allowed.bin"]);
    assert_eq!(
        tokio::fs::read(value.directory.path().join("allowed.bin"))
            .await
            .unwrap(),
        bytes
    );
    value.node.shutdown().await;
}

#[tokio::test]
async fn checksum_mismatch_returns_422_without_a_partial_or_committed_file() {
    let value = Fixture::new().await;
    let grant = value
        .offer(4, vec![file(41, "wrong.bin", b"good")], vec![id(41)])
        .await;
    let response = value
        .upload(
            &value.client,
            &grant,
            &id(41),
            grant["files"][id(41)].as_str().unwrap(),
            b"evil",
        )
        .await;
    assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
    let body: Value = response.json().await.unwrap();
    assert_eq!(body["error"], "INTEGRITY_ERROR");
    assert!(names(value.directory.path()).await.is_empty());
    assert_eq!(
        value.node.reports().await[0].files[0].status,
        quick_transfer_lan::FileStatus::Failed
    );
    value.node.shutdown().await;
}

#[tokio::test]
async fn unsafe_names_and_metadata_limits_fail_before_receiver_approval() {
    let value = Fixture::new().await;
    let mut cases = Vec::new();
    for name in ["../escape", "bad\\path", "CON.txt", "bad:name", ".."] {
        cases.push(vec![file(51, name, b"")]);
    }
    let mut oversized = file(52, "large.bin", b"");
    oversized["size"] = json!(MAX_FILE_SIZE + 1);
    cases.push(vec![oversized]);
    cases.push(
        (0..33)
            .map(|index| file(100 + index, "many.bin", b""))
            .collect(),
    );
    for (index, files) in cases.into_iter().enumerate() {
        let response = value
            .client
            .post(format!("{}/prepare", value.base))
            .json(&value.prepare_body(1000 + index as u64, files))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }
    assert!(value.node.pending_offers().await.is_empty());
    assert!(names(value.directory.path()).await.is_empty());
    value.node.shutdown().await;
}
