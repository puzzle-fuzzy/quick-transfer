use std::{
    collections::VecDeque,
    io::{BufRead, BufReader, Write},
    net::{Ipv4Addr, UdpSocket},
    path::Path,
    process::{Child, ChildStdin, Command, Stdio},
    sync::mpsc::{self, Receiver},
    thread,
    time::{Duration, Instant},
};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

struct NodeProcess {
    child: Child,
    stdin: ChildStdin,
    lines: Receiver<Value>,
    pending: VecDeque<Value>,
    sequence: u64,
    fingerprint: String,
}

impl Drop for NodeProcess {
    fn drop(&mut self) {
        let _ = self.stdin.write_all(b"{\"op\":\"shutdown\"}\n");
        let _ = self.stdin.flush();
        for _ in 0..30 {
            if self.child.try_wait().ok().flatten().is_some() {
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl NodeProcess {
    fn spawn(base: &Path, alias: &str, port: u16) -> Self {
        std::fs::create_dir_all(base).unwrap();
        let config = base.join("config.json");
        std::fs::write(
            &config,
            serde_json::to_vec(&json!({
                "alias": alias, "bind":"127.0.0.1:0", "receiveDir":base.join("received"),
                "identityDir":base.join("identity"), "discoveryPort":port,
                "interface":"127.0.0.1", "allowLoopback":true,"intervalMs":200
            }))
            .unwrap(),
        )
        .unwrap();
        let mut child = Command::new(env!("CARGO_BIN_EXE_quick-transfer-lan-node"))
            .arg(config)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        let (send, lines) = mpsc::channel();
        thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else {
                    break;
                };
                let Ok(value) = serde_json::from_str(&line) else {
                    continue;
                };
                if send.send(value).is_err() {
                    break;
                }
            }
        });
        let mut process = Self {
            child,
            stdin,
            lines,
            pending: VecDeque::new(),
            sequence: 0,
            fingerprint: String::new(),
        };
        let ready = process.wait(|value| value["type"] == "ready");
        process.fingerprint = ready["device"]["fingerprint"].as_str().unwrap().to_owned();
        process
    }

    fn wait(&mut self, predicate: impl Fn(&Value) -> bool) -> Value {
        if let Some(position) = self.pending.iter().position(&predicate) {
            return self.pending.remove(position).unwrap();
        }
        let until = Instant::now() + Duration::from_secs(12);
        loop {
            let value = self
                .lines
                .recv_timeout(until.saturating_duration_since(Instant::now()))
                .expect("native process response deadline");
            if predicate(&value) {
                return value;
            }
            self.pending.push_back(value);
        }
    }

    fn start(&mut self, mut value: Value) -> String {
        self.sequence += 1;
        let id = self.sequence.to_string();
        value["requestId"] = Value::String(id.clone());
        let mut line = serde_json::to_vec(&value).unwrap();
        line.push(b'\n');
        self.stdin.write_all(&line).unwrap();
        self.stdin.flush().unwrap();
        id
    }

    fn response(&mut self, id: &str) -> Value {
        self.wait(|value| value["type"] == "response" && value["requestId"] == id)
    }
    fn request(&mut self, value: Value) -> Value {
        let id = self.start(value);
        self.response(&id)
    }

    fn peer(&mut self, fingerprint: &str) -> Value {
        let until = Instant::now() + Duration::from_secs(10);
        loop {
            let peers = self.request(json!({"op":"devices"}));
            if let Some(peer) = peers["data"]
                .as_array()
                .unwrap()
                .iter()
                .find(|peer| peer["fingerprint"] == fingerprint)
            {
                return peer.clone();
            }
            assert!(
                Instant::now() < until,
                "multicast + pinned TLS discovery did not converge"
            );
            thread::sleep(Duration::from_millis(100));
        }
    }

    fn offer(&mut self) -> Value {
        let until = Instant::now() + Duration::from_secs(10);
        loop {
            let offers = self.request(json!({"op":"offers"}));
            if let Some(offer) = offers["data"].as_array().unwrap().first() {
                return offer.clone();
            }
            assert!(Instant::now() < until, "prepare did not reach receiver");
            thread::sleep(Duration::from_millis(10));
        }
    }
}

fn port() -> u16 {
    UdpSocket::bind((Ipv4Addr::LOCALHOST, 0))
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

#[test]
fn two_process_multicast_mutual_tls_partial_files_rejection_cancel_and_recovery() {
    let temp = tempfile::tempdir().unwrap();
    let discovery = port();
    let left = temp.path().join("left");
    let right = temp.path().join("right");
    let mut sender = NodeProcess::spawn(&left, "Sender", discovery);
    let mut receiver = NodeProcess::spawn(&right, "Receiver", discovery);
    let peer = sender.peer(&receiver.fingerprint);
    receiver.peer(&sender.fingerprint);
    assert_eq!(
        sender.request(json!({"op":"devices"}))["data"]
            .as_array()
            .unwrap()
            .len(),
        1,
        "self must not appear"
    );
    let bytes = (0..102_400)
        .map(|value| (value % 251) as u8)
        .collect::<Vec<_>>();
    let source = temp.path().join("中文.bin");
    let empty = temp.path().join("empty.bin");
    let skipped = temp.path().join("skip.txt");
    std::fs::write(&source, &bytes).unwrap();
    std::fs::write(&empty, []).unwrap();
    std::fs::write(&skipped, b"not authorized").unwrap();
    std::fs::write(right.join("received/中文.bin"), b"existing user content").unwrap();
    let sending = sender.start(
        json!({"op":"send","fingerprint":peer["fingerprint"],"paths":[source,empty,skipped]}),
    );
    let offer = receiver.offer();
    assert_eq!(
        std::fs::read_dir(right.join("received")).unwrap().count(),
        1,
        "no data before explicit approval"
    );
    let selected = offer["files"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|file| file["name"] != "skip.txt")
        .map(|file| file["id"].clone())
        .collect::<Vec<_>>();
    assert_eq!(
        receiver.request(json!({"op":"respond","id":offer["id"],"files":selected}))["ok"],
        true
    );
    let response = sender.response(&sending);
    assert_eq!(response["ok"], true, "{response}");
    let results = response["data"]["files"].as_array().unwrap();
    assert_eq!(
        results
            .iter()
            .filter(|file| file["status"] == "received")
            .count(),
        2
    );
    assert_eq!(
        results
            .iter()
            .filter(|file| file["status"] == "skipped")
            .count(),
        1
    );
    assert_eq!(
        std::fs::read(right.join("received/中文.bin")).unwrap(),
        b"existing user content"
    );
    assert_eq!(
        Sha256::digest(std::fs::read(right.join("received/中文 (1).bin")).unwrap()),
        Sha256::digest(&bytes)
    );
    assert_eq!(
        std::fs::metadata(right.join("received/empty.bin"))
            .unwrap()
            .len(),
        0
    );
    assert!(!right.join("received/skip.txt").exists());

    let reject =
        sender.start(json!({"op":"send","fingerprint":peer["fingerprint"],"paths":[skipped]}));
    let offer = receiver.offer();
    receiver.request(json!({"op":"respond","id":offer["id"],"files":[]}));
    let response = sender.response(&reject);
    assert_eq!(response["ok"], false);
    assert!(response["error"].as_str().unwrap().contains("rejected"));
    let terminal = sender.wait(|value| {
        value["event"]["type"] == "transfer-ended" && value["event"]["report"]["id"] == offer["id"]
    });
    assert_eq!(terminal["event"]["report"]["files"][0]["error"], "REJECTED");

    let cancelled =
        sender.start(json!({"op":"send","fingerprint":peer["fingerprint"],"paths":[skipped]}));
    let offer = receiver.offer();
    assert_eq!(
        sender.request(json!({"op":"cancel","id":offer["id"]}))["ok"],
        true
    );
    let response = sender.response(&cancelled);
    assert_eq!(response["ok"], false);
    assert!(response["error"].as_str().unwrap().contains("cancelled"));
    receiver.wait(|value| {
        value["event"]["type"] == "offer-closed"
            && value["event"]["id"] == offer["id"]
            && (value["event"]["reason"] == "cancelled"
                || value["event"]["reason"] == "disconnected")
    });
    assert!(
        receiver.request(json!({"op":"offers"}))["data"]
            .as_array()
            .unwrap()
            .is_empty()
    );

    let retry =
        sender.start(json!({"op":"send","fingerprint":peer["fingerprint"],"paths":[skipped]}));
    let offer = receiver.offer();
    receiver.request(json!({"op":"respond","id":offer["id"],"files":[offer["files"][0]["id"]]}));
    assert_eq!(sender.response(&retry)["ok"], true);
    assert_eq!(
        std::fs::read(right.join("received/skip.txt")).unwrap(),
        b"not authorized"
    );
    assert!(
        std::fs::read_dir(right.join("received"))
            .unwrap()
            .all(|entry| !entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .starts_with(".quick-transfer-"))
    );
    // Identity is stable across actual process restart.
    let before = receiver.fingerprint.clone();
    drop(receiver);
    let restarted = NodeProcess::spawn(&right, "Receiver", discovery);
    assert_eq!(restarted.fingerprint, before);
}
