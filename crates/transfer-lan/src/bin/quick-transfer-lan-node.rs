//! Headless local harness for the same native LAN API. JSON lines on stdin/stdout.
//! This does not enable accounts, HTTP, arbitrary remote URLs or automatic acceptance.

use std::{
    net::{Ipv4Addr, SocketAddr},
    path::PathBuf,
    sync::Arc,
    time::Duration,
};

use quick_transfer_lan::{CancellationToken, DiscoveryConfig, Identity, LanConfig, LanNode};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Stdout};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Config {
    alias: String,
    bind: SocketAddr,
    receive_dir: PathBuf,
    identity_dir: PathBuf,
    discovery_port: u16,
    interface: Ipv4Addr,
    #[serde(default)]
    allow_loopback: bool,
    #[serde(default = "default_interval")]
    interval_ms: u64,
}
fn default_interval() -> u64 {
    3000
}

async fn print(output: &tokio::sync::Mutex<Stdout>, value: Value) {
    if let Ok(mut data) = serde_json::to_vec(&value) {
        data.push(b'\n');
        let mut output = output.lock().await;
        let _ = output.write_all(&data).await;
        let _ = output.flush().await;
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let path = std::env::args_os()
        .nth(1)
        .ok_or("pass a config JSON path")?;
    let config: Config = serde_json::from_slice(&std::fs::read(path)?)?;
    let identity = Identity::load_or_create(&config.identity_dir)?;
    let mut settings = LanConfig::new(config.alias, config.receive_dir);
    settings.bind = config.bind;
    settings.allow_loopback = config.allow_loopback;
    settings.discovery = Some(DiscoveryConfig {
        port: config.discovery_port,
        interface: config.interface,
        interval: Duration::from_millis(config.interval_ms),
        ttl: Duration::from_millis(config.interval_ms * 5),
        ..DiscoveryConfig::default()
    });
    let node = Arc::new(LanNode::start(settings, identity).await?);
    let output = Arc::new(tokio::sync::Mutex::new(tokio::io::stdout()));
    let mut events = node.subscribe();
    let event_output = output.clone();
    let events = tokio::spawn(async move {
        loop {
            match events.recv().await {
                Ok(event) => print(&event_output, json!({"type":"event","event":event})).await,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(_) => break,
            }
        }
    });
    print(
        &output,
        json!({"type":"ready","device":node.local_device()}),
    )
    .await;
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = lines.next_line().await? {
        let value: Value = serde_json::from_str(&line)?;
        if value["op"] == "shutdown" {
            break;
        }
        let node = node.clone();
        let output = output.clone();
        tokio::spawn(async move {
            let request = value["requestId"].clone();
            let result =
                async {
                    match value["op"].as_str().unwrap_or("") {
                        "devices" => Ok(serde_json::to_value(node.devices().await)
                            .expect("serializable devices")),
                        "offers" => Ok(serde_json::to_value(node.pending_offers().await)
                            .expect("serializable offers")),
                        "reports" => Ok(serde_json::to_value(node.reports().await)
                            .expect("serializable reports")),
                        "respond" => {
                            let files: Vec<String> = serde_json::from_value(value["files"].clone())
                                .map_err(|_| "invalid selection".to_owned())?;
                            node.respond(value["id"].as_str().unwrap_or(""), files)
                                .await
                                .map_err(|error| error.to_string())?;
                            Ok(Value::Null)
                        }
                        "cancel" => {
                            node.cancel(value["id"].as_str().unwrap_or(""))
                                .await
                                .map_err(|error| error.to_string())?;
                            Ok(Value::Null)
                        }
                        "send" => {
                            let fingerprint = value["fingerprint"].as_str().unwrap_or("");
                            let peer = node
                                .devices()
                                .await
                                .into_iter()
                                .find(|peer| peer.fingerprint == fingerprint)
                                .ok_or_else(|| "device unavailable".to_owned())?;
                            let paths: Vec<PathBuf> =
                                serde_json::from_value(value["paths"].clone())
                                    .map_err(|_| "invalid source paths".to_owned())?;
                            let report = node
                                .send(peer, paths, CancellationToken::new())
                                .await
                                .map_err(|error| error.to_string())?;
                            Ok(serde_json::to_value(report).expect("serializable report"))
                        }
                        _ => Err("unknown operation".to_owned()),
                    }
                }
                .await;
            match result {
                Ok(data) => {
                    print(
                        &output,
                        json!({"type":"response","requestId":request,"ok":true,"data":data}),
                    )
                    .await
                }
                Err(error) => {
                    print(
                        &output,
                        json!({"type":"response","requestId":request,"ok":false,"error":error}),
                    )
                    .await
                }
            }
        });
    }
    node.shutdown().await;
    events.abort();
    Ok(())
}
