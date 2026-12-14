use crate::bridge::DesktopState;
use std::sync::{Arc, atomic::Ordering};
#[cfg(target_os = "macos")]
use tauri::menu::{CheckMenuItem, Submenu};
use tauri::{
    AppHandle, Manager,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::TrayIconBuilder,
};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

pub fn show(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

// Dialog scheduling can drop the callback without invoking it (for example,
// while the event loop is shutting down). Keep the latch tied to its lifetime.
struct QuitPromptGuard(Arc<DesktopState>);

impl QuitPromptGuard {
    fn acquire(state: Arc<DesktopState>) -> Option<Self> {
        state
            .quit_prompt
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .ok()
            .map(|_| Self(state))
    }
}

impl Drop for QuitPromptGuard {
    fn drop(&mut self) {
        self.0.quit_prompt.store(false, Ordering::SeqCst);
    }
}

pub fn request_quit(app: &AppHandle) {
    let state = app.state::<Arc<DesktopState>>().inner().clone();
    if state.installing.load(Ordering::SeqCst) {
        state.error(app, "正在安装更新，请稍候。".into());
        return;
    }
    if state.exiting.load(Ordering::SeqCst) || state.quit_prompt.load(Ordering::SeqCst) {
        return;
    }
    if !state.update_blocked() {
        state.exiting.store(true, Ordering::SeqCst);
        app.exit(0);
        return;
    }
    let Some(prompt) = QuitPromptGuard::acquire(state.clone()) else {
        return;
    };
    show(app);
    let Some(window) = app.get_webview_window("main") else {
        state.error(app, "无法打开退出确认，请重新打开快传后重试。".into());
        return;
    };
    let handle = app.clone();
    app.dialog()
        .message("还有待发文件、接收请求或未结束的传输。退出会取消未完成项目，已保存的文件会保留。")
        // On macOS an unparented async dialog uses a background CF user alert;
        // an explicit parent gives us a visible, focusable native window sheet.
        .parent(&window)
        .title("退出快传？")
        .buttons(MessageDialogButtons::OkCancelCustom(
            "退出并取消".into(),
            "继续使用".into(),
        ))
        .show(move |confirmed| {
            let _prompt = prompt;
            if confirmed {
                if state.installing.load(Ordering::SeqCst) {
                    state.error(&handle, "正在安装更新，请稍候。".into());
                    return;
                }
                state.exiting.store(true, Ordering::SeqCst);
                handle.exit(0);
            }
        });
}

#[cfg(target_os = "macos")]
fn set_service_enabled(app: &AppHandle, enabled: bool) -> Result<(), Box<dyn std::error::Error>> {
    let marker = app.path().app_data_dir()?.join("finder-service-disabled");
    let resources = app.path().resource_dir()?.join("integration/macos");
    if enabled {
        crate::shell::install_macos_service(&resources)?;
        if let Err(error) = std::fs::remove_file(&marker)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            let _ = crate::shell::uninstall_macos_service(&resources);
            return Err(error.into());
        }
    } else {
        std::fs::create_dir_all(marker.parent().expect("app data directory"))?;
        crate::shell::uninstall_macos_service(&resources)?;
        if let Err(error) = std::fs::write(&marker, b"disabled\n") {
            let _ = std::fs::remove_file(&marker);
            let _ = crate::shell::install_macos_service(&resources);
            return Err(error.into());
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn toggle_service(app: &AppHandle, item: &CheckMenuItem<tauri::Wry>) {
    let Ok(data_dir) = app.path().app_data_dir() else {
        app.state::<Arc<DesktopState>>()
            .error(app, "无法更改访达右键入口，请检查服务目录权限。".into());
        return;
    };
    let marker = data_dir.join("finder-service-disabled");
    let enabled = marker.exists();
    let _ = item.set_enabled(false);
    let item = item.clone();
    let app = app.clone();
    // Refreshing Services may take seconds; keep the native window responsive.
    tauri::async_runtime::spawn_blocking(move || {
        if set_service_enabled(&app, enabled).is_err() {
            app.state::<Arc<DesktopState>>()
                .error(&app, "无法更改访达右键入口，请检查服务目录权限。".into());
        }
        let _ = item.set_checked(!marker.exists());
        let _ = item.set_enabled(true);
    });
}

pub fn setup(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "qt-open", "打开快传", true, None::<&str>)?;
    let update = MenuItem::with_id(app, "qt-update", "检查更新…", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "qt-quit", "退出快传", true, Some("CmdOrCtrl+Q"))?;
    let separator = PredefinedMenuItem::separator(app)?;
    let tray = Menu::with_items(app, &[&open, &update, &separator, &quit])?;
    #[cfg(target_os = "macos")]
    let service = CheckMenuItem::with_id(
        app,
        "qt-service",
        "启用访达发送服务",
        true,
        !app.path()
            .app_data_dir()?
            .join("finder-service-disabled")
            .exists(),
        None::<&str>,
    )?;
    #[cfg(target_os = "macos")]
    {
        let app_menu = Submenu::with_items(
            app,
            "快传",
            true,
            &[
                &open,
                &update,
                &service,
                &separator,
                &PredefinedMenuItem::hide(app, Some("隐藏快传"))?,
                &quit,
            ],
        )?;
        let edit = Submenu::with_items(
            app,
            "编辑",
            true,
            &[
                &PredefinedMenuItem::copy(app, Some("复制"))?,
                &PredefinedMenuItem::paste(app, Some("粘贴"))?,
                &PredefinedMenuItem::select_all(app, Some("全选"))?,
            ],
        )?;
        app.set_menu(Menu::with_items(app, &[&app_menu, &edit])?)?;
    }
    TrayIconBuilder::with_id("quick-transfer")
        .menu(&tray)
        .icon_templated(app.default_window_icon().expect("bundled icon").clone())
        .tooltip("快传 · 局域网文件传输")
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "qt-open" => show(app),
            "qt-quit" => request_quit(app),
            "qt-update" => {
                let app = app.clone();
                tauri::async_runtime::spawn(async move {
                    app.state::<crate::updates::Updates>().check(&app).await;
                });
            }
            #[cfg(target_os = "macos")]
            "qt-service" => toggle_service(app, &service),
            _ => {}
        })
        .build(app)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quit_confirmation_is_exclusive_and_dropped_callbacks_allow_retry() {
        let state = Arc::new(DesktopState::default());
        let prompt = QuitPromptGuard::acquire(state.clone()).expect("first prompt");
        assert!(QuitPromptGuard::acquire(state.clone()).is_none());
        let callback = move || drop(prompt);
        // The dialog API may drop a callback when it cannot schedule its UI.
        drop(callback);
        assert!(!state.quit_prompt.load(Ordering::SeqCst));
        assert!(QuitPromptGuard::acquire(state).is_some());
    }
}
