#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod bridge;
mod lifecycle;
#[cfg(target_os = "macos")]
mod permissions;
mod reveal;
mod shell;
mod updates;

use bridge::DesktopState;
use std::{path::PathBuf, sync::Arc};
use tauri::{Emitter, Manager};

fn main() {
    let state = Arc::new(DesktopState::default());
    let second_instance = state.clone();
    tauri::Builder::default()
        // This must be the first plugin: file selections are handed to the existing window.
        .plugin(tauri_plugin_single_instance::init(
            move |app, arguments, cwd| {
                second_instance.launch(
                    app,
                    arguments.into_iter().map(Into::into).collect(),
                    PathBuf::from(cwd),
                );
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            },
        ))
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_updater::Builder::new()
                .installer_arg("/QUICKTRANSFERUPDATE")
                .build(),
        )
        .manage(state.clone())
        .manage(updates::Updates::default())
        .invoke_handler(tauri::generate_handler![
            bridge::desktop_snapshot,
            bridge::choose_files,
            bridge::remove_source,
            bridge::send_to_device,
            bridge::answer_offer,
            bridge::cancel_transfer,
            bridge::show_received_file,
            bridge::open_receive_folder,
            bridge::clear_desktop_error,
            bridge::desktop_version,
            bridge::check_desktop_update,
            bridge::install_desktop_update,
            bridge::desktop_update_state,
            bridge::desktop_platform,
            bridge::retry_local_network,
            bridge::open_local_network_settings,
        ])
        .setup(move |app| {
            let handle = app.handle().clone();
            lifecycle::setup(&handle)?;
            state.launch(
                &handle,
                std::env::args_os().collect(),
                std::env::current_dir().unwrap_or_default(),
            );
            #[cfg(target_os = "macos")]
            {
                let resource = app.path().resource_dir()?.join("integration/macos");
                if resource.exists()
                    && !app
                        .path()
                        .app_data_dir()?
                        .join("finder-service-disabled")
                        .exists()
                    && shell::install_macos_service(&resource).is_err()
                {
                    state.error(
                        &handle,
                        "访达右键入口安装失败；仍可在窗口选择文件发送。".into(),
                    );
                }
            }
            let data_dir = app.path().app_data_dir()?;
            let receive_dir = app.path().download_dir()?.join("快传");
            let runtime = state.clone();
            tauri::async_runtime::spawn(async move {
                runtime.start(handle, data_dir, receive_dir).await;
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            #[cfg(target_os = "macos")]
            if matches!(event, tauri::WindowEvent::Focused(true)) {
                static REQUESTED: std::sync::atomic::AtomicBool =
                    std::sync::atomic::AtomicBool::new(false);
                if !REQUESTED.swap(true, std::sync::atomic::Ordering::SeqCst) {
                    tauri::async_runtime::spawn_blocking(permissions::request_local_network_access);
                }
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("无法启动快传桌面应用")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = &event {
                let paths = urls
                    .iter()
                    .filter_map(|url| url.to_file_path().ok())
                    .collect();
                let state = app.state::<Arc<DesktopState>>();
                state.open_paths(app, paths);
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
            if matches!(event, tauri::RunEvent::Exit) {
                let state = app.state::<Arc<DesktopState>>();
                tauri::async_runtime::block_on(state.shutdown());
            }
            if let tauri::RunEvent::ExitRequested { api, .. } = &event
                && !app
                    .state::<Arc<DesktopState>>()
                    .exiting
                    .load(std::sync::atomic::Ordering::SeqCst)
            {
                api.prevent_exit();
                lifecycle::request_quit(app);
            }
            #[cfg(target_os = "macos")]
            if matches!(event, tauri::RunEvent::Reopen { .. }) {
                lifecycle::show(app);
            }
            if matches!(event, tauri::RunEvent::Ready) {
                lifecycle::show(app);
                let _ = app.emit("desktop-changed", ());
            }
        });
}
