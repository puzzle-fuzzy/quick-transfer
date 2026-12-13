use std::process::ExitCode;
use std::time::Duration;

use quick_transfer_server::{AppState, Config, router};
use tokio::net::TcpListener;

#[tokio::main]
async fn main() -> ExitCode {
    match run().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("{message}");
            ExitCode::FAILURE
        }
    }
}

async fn run() -> Result<(), String> {
    let config = Config::from_env()?;
    let listener = TcpListener::bind(config.bind)
        .await
        .map_err(|_| "server bind failed".to_owned())?;
    let address = listener
        .local_addr()
        .map_err(|_| "server address unavailable".to_owned())?;
    let state = AppState::new(config);
    let cleanup_state = state.clone();
    let cleanup = tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(15));
        loop {
            interval.tick().await;
            cleanup_state.expire();
        }
    });
    println!("quick-transfer-server listening on http://{address}");
    let shutdown_state = state.clone();
    let result = axum::serve(
        listener,
        router(state.clone()).into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(async move {
        shutdown_signal().await;
        shutdown_state.shutdown();
    })
    .await;
    cleanup.abort();
    let _ = cleanup.await;
    state.shutdown();
    result.map_err(|_| "server stopped unexpectedly".to_owned())
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                tokio::select! { _ = tokio::signal::ctrl_c() => {}, _ = signal.recv() => {} }
            }
            Err(_) => {
                let _ = tokio::signal::ctrl_c().await;
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}
