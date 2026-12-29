mod launch;
mod ownership;
mod service_http;
mod win_icon;

use launch::{parse_launch_args_from, ServiceLaunch};
use serde::{Deserialize, Serialize};
use service_http::{probe_service, ProbeResult};
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopServiceInfo {
    pub base_url: String,
    pub owned_service: bool,
    pub service_pid: Option<u32>,
    pub launch_mode: String,
    pub port_conflict: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrayStatePayload {
    pub running: bool,
    pub tooltip: String,
    pub toggle_label: String,
}

#[derive(Clone, Serialize)]
struct VisibilityPayload {
    visible: bool,
}

#[derive(Clone, Serialize)]
struct TrayActionPayload {
    action: String,
}

struct ManagedService {
    launch: ServiceLaunch,
    port: u16,
    launch_mode: String,
    minimize_to_tray: bool,
    owned_child: Option<Child>,
    service_pid: Option<u32>,
    port_conflict: Option<String>,
    last_visible: bool,
}

struct AppState {
    service: Mutex<ManagedService>,
    toggle_item: Mutex<Option<MenuItem<tauri::Wry>>>,
}

fn wait_for_service(child: &mut Child, mut port: u16) -> Result<(u16, Option<u32>), String> {
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        let exited = child
            .try_wait()
            .map_err(|error| format!("无法检查识别服务进程：{error}"))?;
        if let Some(status) = exited {
            if !status.success() {
                return Err(format!(
                    "识别服务启动失败（{status}），请检查端口 {port} 和数据目录"
                ));
            }
        }
        // index.js may reuse the session's existing endpoint on another port,
        // or bind an ephemeral port when --port=0 was requested.
        if exited.is_some() || port == 0 {
            if let Some(actual) = launch::session_port() {
                port = actual;
            }
        }
        if port != 0 {
            match probe_service(port) {
                ProbeResult::Compatible { pid } => return Ok((port, pid)),
                ProbeResult::Conflict(message) => return Err(message),
                ProbeResult::Free => {}
            }
        }
        if exited.is_some() {
            return Err("识别服务启动进程已退出，无法确认本会话的服务地址".into());
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    Err(format!("识别服务启动超时，请检查端口 {port} 和数据目录"))
}

fn ensure_service_running(managed: &mut ManagedService) -> Result<(), String> {
    managed.service_pid = None;
    if let Some(child) = &mut managed.owned_child {
        if matches!(child.try_wait(), Ok(Some(_))) {
            managed.owned_child = None;
        }
    }
    if managed.port != 0 {
        match probe_service(managed.port) {
            ProbeResult::Compatible { pid } => {
                managed.service_pid = pid;
                return Ok(());
            }
            ProbeResult::Conflict(message) => return Err(message),
            ProbeResult::Free => {}
        }
    }
    if managed.owned_child.is_some() {
        return Err("识别服务进程仍在运行，请稍后重新连接".into());
    }

    let mut child = managed.launch.spawn(managed.port)?;
    match wait_for_service(&mut child, managed.port) {
        Ok((port, pid)) => {
            managed.port = port;
            managed.service_pid = pid;
            if pid == Some(child.id()) {
                managed.owned_child = Some(child);
            }
            Ok(())
        }
        Err(message) => {
            if matches!(child.try_wait(), Ok(None)) {
                ownership::shutdown_child(&managed.launch.data_dir, &mut child);
            }
            Err(message)
        }
    }
}

fn stop_owned_service(managed: &mut ManagedService) {
    let Some(mut child) = managed.owned_child.take() else {
        return;
    };
    managed.service_pid = None;
    if matches!(child.try_wait(), Ok(Some(_))) {
        return;
    }
    if matches!(probe_service(managed.port), ProbeResult::Compatible { pid: Some(pid) } if pid == child.id())
    {
        service_http::stop_capture(managed.port);
    }
    ownership::shutdown_child(&managed.launch.data_dir, &mut child);
}

fn build_service_info(managed: &ManagedService) -> DesktopServiceInfo {
    DesktopServiceInfo {
        base_url: format!("http://127.0.0.1:{}", managed.port),
        owned_service: managed.owned_child.is_some(),
        service_pid: managed.service_pid,
        launch_mode: managed.launch_mode.clone(),
        port_conflict: managed.port_conflict.clone(),
    }
}

fn show_main_window(app: &AppHandle) {
    app.state::<AppState>().service.lock().unwrap().last_visible = true;
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        let _ = app.emit("window-visibility", VisibilityPayload { visible: true });
    }
}

#[tauri::command]
fn get_service_info(state: State<'_, AppState>) -> DesktopServiceInfo {
    let managed = state.service.lock().unwrap();
    build_service_info(&managed)
}

#[tauri::command]
fn ensure_service(state: State<'_, AppState>, port: Option<u16>) -> DesktopServiceInfo {
    let mut managed = state.service.lock().unwrap();
    if let Some(p) = port {
        if p != managed.port {
            stop_owned_service(&mut managed);
            managed.port = p;
        }
    }
    managed.port_conflict = ensure_service_running(&mut managed).err();
    build_service_info(&managed)
}

#[tauri::command]
fn set_minimize_to_tray(state: State<'_, AppState>, enabled: bool) {
    let mut managed = state.service.lock().unwrap();
    managed.minimize_to_tray = enabled;
}

fn resolve_allowed_directory(data_dir: &Path, target: &str) -> Result<PathBuf, String> {
    match target {
        "data" => Ok(data_dir.to_path_buf()),
        "logs" => Ok(data_dir.join("logs")),
        _ => Err("仅允许打开数据目录或日志目录".into()),
    }
}

#[tauri::command]
fn open_app_directory(state: State<'_, AppState>, target: String) -> Result<(), String> {
    let data_dir = {
        let managed = state.service.lock().unwrap();
        managed.launch.data_dir.clone()
    };
    let dir = resolve_allowed_directory(&data_dir, &target)?;
    std::fs::create_dir_all(&dir).map_err(|error| format!("无法准备目标目录：{error}"))?;
    #[cfg(windows)]
    {
        let system_root = std::env::var_os("SystemRoot")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
        let explorer = system_root.join("explorer.exe");
        Command::new(explorer)
            .arg(&dir)
            .spawn()
            .map_err(|error| format!("无法打开资源管理器：{error}"))?;
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = dir;
        Err("当前平台不支持打开目录".into())
    }
}

#[tauri::command]
fn update_tray_state(app: AppHandle, state: State<'_, AppState>, payload: TrayStatePayload) {
    let _ = payload.running;
    if let Some(tray) = app.tray_by_id("main-tray") {
        let _ = tray.set_tooltip(Some(payload.tooltip));
    }
    if let Some(item) = state.toggle_item.lock().unwrap().as_ref() {
        let _ = item.set_text(payload.toggle_label);
    }
}

fn launch_error(message: String) -> ! {
    // A Windows GUI executable may start without standard handles. Preserve
    // redirected stderr, and otherwise use the invoking terminal if available.
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        if std::io::stderr().as_raw_handle().is_null() {
            #[link(name = "kernel32")]
            extern "system" {
                fn AttachConsole(process_id: u32) -> i32;
            }
            const ATTACH_PARENT_PROCESS: u32 = u32::MAX;
            // SAFETY: the documented sentinel takes no pointer or handle arguments.
            unsafe { AttachConsole(ATTACH_PARENT_PROCESS) };
        }
    }
    eprintln!("{message}");
    std::process::exit(1);
}

pub fn run() {
    let args = parse_launch_args_from(&std::env::args().skip(1).collect::<Vec<_>>())
        .unwrap_or_else(|error| launch_error(error));
    let launch = ServiceLaunch::new(&args).unwrap_or_else(|error| launch_error(error));
    let config = launch.window_config();
    let show_on_start = args.mode == "desktop" && !config.start_minimized;
    let mut managed = ManagedService {
        port: args.port,
        launch_mode: args.mode.into(),
        launch,
        minimize_to_tray: config.minimize_to_tray,
        owned_child: None,
        service_pid: None,
        port_conflict: None,
        last_visible: false,
    };
    if args.mode == "service" {
        ensure_service_running(&mut managed).unwrap_or_else(|error| launch_error(error));
        // Dropping Child releases the handle without terminating the service.
        return;
    }

    let app_state = AppState {
        service: Mutex::new(managed),
        toggle_item: Mutex::new(None),
    };

    tauri::Builder::default()
        .manage(app_state)
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if !args.iter().any(|arg| arg == "--tray") {
                show_main_window(app);
            }
        }))
        .invoke_handler(tauri::generate_handler![
            get_service_info,
            ensure_service,
            set_minimize_to_tray,
            update_tray_state,
            open_app_directory
        ])
        .setup(move |app| {
            {
                let state = app.state::<AppState>();
                let mut managed = state.service.lock().unwrap();
                managed.port_conflict = ensure_service_running(&mut managed).err();
            }
            let show_item = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
            let toggle_item = MenuItem::with_id(app, "toggle", "开始识别", true, None::<&str>)?;
            let reconnect_item =
                MenuItem::with_id(app, "reconnect", "重新连接", true, None::<&str>)?;
            let settings_item = MenuItem::with_id(app, "settings", "设置", true, None::<&str>)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;

            {
                let state = app.state::<AppState>();
                *state.toggle_item.lock().unwrap() = Some(toggle_item.clone());
            }

            let menu = Menu::with_items(
                app,
                &[
                    &show_item,
                    &toggle_item,
                    &reconnect_item,
                    &settings_item,
                    &sep,
                    &quit_item,
                ],
            )?;

            let mut tray_builder = TrayIconBuilder::with_id("main-tray")
                .menu(&menu)
                .tooltip("Rhythm Reader")
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => show_main_window(app),
                    "toggle" => {
                        let _ = app.emit(
                            "tray-action",
                            TrayActionPayload {
                                action: "toggle".into(),
                            },
                        );
                    }
                    "reconnect" => {
                        let _ = app.emit(
                            "tray-action",
                            TrayActionPayload {
                                action: "reconnect".into(),
                            },
                        );
                    }
                    "settings" => {
                        show_main_window(app);
                        let _ = app.emit(
                            "tray-action",
                            TrayActionPayload {
                                action: "settings".into(),
                            },
                        );
                    }
                    "quit" => {
                        let state = app.state::<AppState>();
                        let mut managed = state.service.lock().unwrap();
                        stop_owned_service(&mut managed);
                        drop(managed);
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::DoubleClick {
                        button: MouseButton::Left,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    } else if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                });

            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            let _tray = tray_builder.build(app)?;

            if let Some(window) = app.get_webview_window("main") {
                win_icon::apply_window_icon(&window);
            }

            if show_on_start || app.state::<AppState>().service.lock().unwrap().last_visible {
                show_main_window(app.handle());
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            let app = window.app_handle();
            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    let state = app.state::<AppState>();
                    let minimize_to_tray = state.service.lock().unwrap().minimize_to_tray;
                    if minimize_to_tray {
                        api.prevent_close();
                        let _ = window.hide();
                        state.service.lock().unwrap().last_visible = false;
                        let _ = app.emit("window-visibility", VisibilityPayload { visible: false });
                    } else {
                        let mut managed = state.service.lock().unwrap();
                        stop_owned_service(&mut managed);
                    }
                }
                WindowEvent::Resized(_) | WindowEvent::Focused(_) => {
                    let visible = window.is_visible().unwrap_or(false)
                        && !window.is_minimized().unwrap_or(false);
                    let state = app.state::<AppState>();
                    let mut managed = state.service.lock().unwrap();
                    if managed.last_visible != visible {
                        managed.last_visible = visible;
                        drop(managed);
                        let _ = app.emit("window-visibility", VisibilityPayload { visible });
                    }
                }
                _ => {}
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running Rhythm Reader desktop application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_directory_whitelist_only_accepts_data_and_logs() {
        let base = Path::new(r"C:\Apps\Rhythm Reader\data");
        assert_eq!(resolve_allowed_directory(base, "data").unwrap(), base);
        assert_eq!(
            resolve_allowed_directory(base, "logs").unwrap(),
            base.join("logs")
        );
        for invalid in ["", "..", "../data", r"C:\Windows", "covers"] {
            assert!(resolve_allowed_directory(base, invalid).is_err());
        }
    }
}
