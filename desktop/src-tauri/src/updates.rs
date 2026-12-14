use serde::Serialize;
use std::sync::{
    Mutex,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_updater::{Update, UpdaterExt};

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateState {
    pub phase: String,
    pub version: Option<String>,
    pub notes: Option<String>,
    pub downloaded: u64,
    pub total: Option<u64>,
    pub error: Option<String>,
}

pub struct Updates {
    state: Mutex<UpdateState>,
    pending: Mutex<Option<Update>>,
    running: AtomicBool,
}
impl Default for Updates {
    fn default() -> Self {
        Self {
            state: Mutex::new(UpdateState {
                phase: "idle".into(),
                ..Default::default()
            }),
            pending: Mutex::new(None),
            running: AtomicBool::new(false),
        }
    }
}
impl Updates {
    pub fn snapshot(&self) -> UpdateState {
        self.state.lock().expect("update state").clone()
    }
    fn publish(&self, app: &AppHandle, state: UpdateState) {
        *self.state.lock().expect("update state") = state.clone();
        let _ = app.emit("desktop-update", state);
    }
    pub async fn check(&self, app: &AppHandle) {
        if self.running.swap(true, Ordering::SeqCst) {
            return;
        }
        self.publish(
            app,
            UpdateState {
                phase: "checking".into(),
                ..Default::default()
            },
        );
        let result = async {
            app.updater_builder()
                .timeout(Duration::from_secs(15))
                .restart_after_install(false)
                .configure_client(|client| {
                    client
                        .https_only(true)
                        .redirect(reqwest::redirect::Policy::none())
                })
                .build()?
                .check()
                .await
        }
        .await;
        match result {
            Ok(Some(mut update))
                if update.download_url.scheme() == "https"
                    && update.download_url.host_str() == Some("transfer.yxswy.com") =>
            {
                update.timeout = Some(Duration::from_secs(300));
                let version = update.version.clone();
                let notes = update.body.clone();
                *self.pending.lock().expect("update pending") = Some(update);
                self.publish(
                    app,
                    UpdateState {
                        phase: "available".into(),
                        version: Some(version),
                        notes,
                        ..Default::default()
                    },
                );
            }
            Ok(None) => {
                *self.pending.lock().expect("update pending") = None;
                self.publish(
                    app,
                    UpdateState {
                        phase: "current".into(),
                        ..Default::default()
                    },
                );
            }
            _ => self.publish(
                app,
                UpdateState {
                    phase: "error".into(),
                    error: Some("无法检查更新，请检查网络后重试。".into()),
                    ..Default::default()
                },
            ),
        }
        self.running.store(false, Ordering::SeqCst);
    }
    pub async fn install(&self, app: &AppHandle) -> Result<(), String> {
        if self.running.swap(true, Ordering::SeqCst) {
            return Ok(());
        }
        let update = self.pending.lock().expect("update pending").clone();
        let Some(update) = update else {
            self.running.store(false, Ordering::SeqCst);
            return Err("请先检查更新。".into());
        };
        let version = update.version.clone();
        self.publish(
            app,
            UpdateState {
                phase: "downloading".into(),
                version: Some(version.clone()),
                ..Default::default()
            },
        );
        let mut downloaded = 0_u64;
        let result = update
            .download(
                |chunk, total| {
                    downloaded += chunk as u64;
                    self.publish(
                        app,
                        UpdateState {
                            phase: "downloading".into(),
                            version: Some(version.clone()),
                            downloaded,
                            total,
                            notes: None,
                            error: None,
                        },
                    );
                },
                || {},
            )
            .await;
        let desktop = app
            .state::<std::sync::Arc<crate::bridge::DesktopState>>()
            .inner()
            .clone();
        let result: Result<(), String> = match result {
            Ok(bytes) => match desktop.prepare_update().await {
                Ok(()) => {
                    self.publish(
                        app,
                        UpdateState {
                            phase: "installing".into(),
                            version: Some(version.clone()),
                            downloaded,
                            ..Default::default()
                        },
                    );
                    // Both download and install verify the signature and its signed version.
                    update
                        .install(bytes)
                        .map_err(|_| "更新校验或安装失败，请重试。".into())
                }
                Err(message) => Err(message),
            },
            Err(_) => Err("更新下载或校验失败，请检查网络后重试。".into()),
        };
        if let Err(message) = result {
            desktop.resume_after_update_failure(app);
            self.publish(
                app,
                UpdateState {
                    phase: "available".into(),
                    version: Some(version),
                    notes: update.body.clone(),
                    error: Some(message),
                    ..Default::default()
                },
            );
            self.running.store(false, Ordering::SeqCst);
            return Ok(());
        }
        #[cfg(not(windows))]
        {
            let mut environment = app.env();
            environment.args_os.truncate(1);
            app.cleanup_before_exit();
            tauri::process::restart(&environment);
        }
        #[cfg(windows)]
        {
            Ok(())
        }
    }
}
