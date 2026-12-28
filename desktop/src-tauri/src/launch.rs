use serde::Deserialize;
use std::env;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

pub(super) struct LaunchArgs {
    pub mode: &'static str,
    pub port: u16,
    data_dir: Option<PathBuf>,
    standard: bool,
}

// service/src/index.js publishes the bound URL on the per-session pipe.
// Only accept a local port and verify its service identity over HTTP afterwards.
pub(super) fn session_port() -> Option<u16> {
    let user = env::var("USERNAME").ok()?;
    let session = env::var("SESSIONNAME")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "local".into());
    let name = format!(r"\\.\pipe\rhythm-reader-{user}-{session}");
    let pipe = std::fs::File::open(name).ok()?;
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut endpoint = String::new();
        if pipe.take(128).read_to_string(&mut endpoint).is_ok() {
            let _ = sender.send(endpoint);
        }
    });
    receiver
        .recv_timeout(std::time::Duration::from_millis(500))
        .ok()?
        .strip_prefix("http://127.0.0.1:")?
        .parse()
        .ok()
}

pub(super) fn parse_launch_args_from(args: &[String]) -> Result<LaunchArgs, String> {
    let mut options = LaunchArgs {
        mode: "desktop",
        port: 3722,
        data_dir: None,
        standard: false,
    };
    let mut args = args.iter().map(String::as_str);
    while let Some(arg) = args.next() {
        let (key, inline) = arg
            .split_once('=')
            .map_or((arg, None), |(k, v)| (k, Some(v)));
        match (key, inline) {
            ("--tray", None) if options.mode != "service" => options.mode = "tray",
            ("--service-only", None) => options.mode = "service",
            ("--standard", None) => options.standard = true,
            ("--", None) => break,
            ("--port", value) => {
                options.port = value
                    .or_else(|| args.next())
                    .and_then(|value| value.parse().ok())
                    .ok_or("端口无效，请用 --port 指定 0 到 65535 的整数")?;
            }
            ("--data-dir", value) => {
                let path = value
                    .or_else(|| args.next().filter(|s| !s.starts_with("--")))
                    .filter(|s| !s.is_empty())
                    .ok_or("请用 --data-dir 指定数据目录")?;
                options.data_dir = Some(PathBuf::from(path));
            }
            _ => {}
        }
    }
    Ok(options)
}

fn find_service_root(exe_dir: &Path) -> PathBuf {
    // A damaged portable package must not pick up a development server above it.
    if exe_dir.join("portable.marker").is_file() || exe_dir.join("runtime/node/node.exe").is_file()
    {
        return exe_dir.to_owned();
    }
    let cwd = env::current_dir().ok();
    exe_dir
        .ancestors()
        .take(5)
        .chain(cwd.iter().flat_map(|dir| dir.ancestors().take(3)))
        .find(|dir| dir.join("service/src/index.js").is_file())
        .unwrap_or(exe_dir)
        .to_owned()
}

fn find_node_binary_in(exe_dir: &Path) -> PathBuf {
    ["runtime/node/node.exe", "node.exe", "node/node.exe"]
        .into_iter()
        .map(|name| exe_dir.join(name))
        .find(|file| file.is_file())
        .unwrap_or_else(|| PathBuf::from("node"))
}

fn env_path(key: &str) -> Option<PathBuf> {
    env::var_os(key)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn resolve_data_dir(args: &LaunchArgs, root: &Path) -> Result<PathBuf, String> {
    let override_dir = args.data_dir.clone().or_else(|| {
        ["RHYTHM_READER_DATA_DIR", "DATA_DIR", "dataDir"]
            .into_iter()
            .find_map(env_path)
    });
    let directory = if let Some(dir) = override_dir {
        dir
    } else if args.standard || env::var("RHYTHM_READER_MODE").as_deref() == Ok("standard") {
        let local = env_path("LOCALAPPDATA")
            .or_else(|| env::home_dir().map(|home| home.join("AppData/Local")))
            .ok_or("找不到本地应用数据目录，请用 --data-dir 指定位置")?;
        local.join("Rhythm Reader")
    } else {
        root.join("data")
    };
    // Resolve relative paths before changing the child cwd. Like path.resolve,
    // keep junctions intact and remove trailing separators before pipe hashing.
    std::path::absolute(directory)
        .map(|path| path.components().collect())
        .map_err(|error| format!("无法解析数据目录：{error}"))
}

#[derive(Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct WindowConfig {
    pub start_minimized: bool,
    pub minimize_to_tray: bool,
}

impl Default for WindowConfig {
    fn default() -> Self {
        Self {
            start_minimized: false,
            minimize_to_tray: true,
        }
    }
}

pub(super) struct ServiceLaunch {
    root: PathBuf,
    node: PathBuf,
    pub data_dir: PathBuf,
    standard: bool,
}

impl ServiceLaunch {
    pub fn new(args: &LaunchArgs) -> Result<Self, String> {
        let exe = env::current_exe().map_err(|error| format!("无法定位程序目录：{error}"))?;
        let exe_dir = exe.parent().ok_or("无法定位程序目录")?;
        let root = find_service_root(exe_dir);
        Ok(Self {
            node: find_node_binary_in(exe_dir),
            data_dir: resolve_data_dir(args, &root)?,
            root,
            standard: args.standard,
        })
    }

    pub fn window_config(&self) -> WindowConfig {
        std::fs::read_to_string(self.data_dir.join("config.json"))
            .ok()
            .and_then(|text| serde_json::from_str(text.trim_start_matches('\u{feff}')).ok())
            .unwrap_or_default()
    }

    pub fn spawn(&self, port: u16) -> Result<Child, String> {
        let entry = self.root.join("service/src/index.js");
        if !entry.is_file() {
            return Err("未找到识别服务入口 service/src/index.js".into());
        }
        let mut command = Command::new(&self.node);
        command
            .arg(entry)
            .args(["--host", "127.0.0.1", "--port"])
            .arg(port.to_string())
            .arg("--data-dir")
            .arg(&self.data_dir)
            .current_dir(&self.root)
            .env("RHYTHM_READER_PORTABLE_LAUNCH", "service")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        if self.standard {
            command.arg("--standard");
        }
        if self.node.ends_with("runtime/node/node.exe")
            || self.root.join("portable.marker").is_file()
        {
            command.env("RHYTHM_READER_TEST_PLUGINS", "0");
        }
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
            // Prevent the service from holding a launcher's redirected pipes open
            // even after --service-only has exited and closed its own handles.
            command
                .creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP)
                .inherit_handles(false);
        }
        command
            .spawn()
            .map_err(|error| format!("无法启动识别服务（{}）：{error}", self.node.display()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn parse(args: &[&str]) -> Result<LaunchArgs, String> {
        parse_launch_args_from(&args.iter().map(|arg| arg.to_string()).collect::<Vec<_>>())
    }

    #[test]
    fn launch_defaults_and_separate_values() {
        let args = parse(&[]).unwrap();
        assert_eq!(
            (args.mode, args.port, args.data_dir, args.standard),
            ("desktop", 3722, None, false)
        );
        let args = parse(&[
            "--tray",
            "--port",
            "4001",
            "--data-dir",
            r"D:\中文 数据",
            "--standard",
        ])
        .unwrap();
        assert_eq!((args.mode, args.port, args.standard), ("tray", 4001, true));
        assert_eq!(args.data_dir.unwrap(), PathBuf::from(r"D:\中文 数据"));
    }

    #[test]
    fn service_only_with_inline_values() {
        let args = parse(&[
            "--service-only",
            "--tray",
            "--port=65535",
            "--data-dir=数据 A=B",
        ])
        .unwrap();
        assert_eq!((args.mode, args.port), ("service", 65535));
        assert_eq!(args.data_dir.unwrap(), PathBuf::from("数据 A=B"));
        assert_eq!(parse(&["--port=0"]).unwrap().port, 0);
        assert!(parse(&["--port=65536"]).is_err());
        assert!(parse(&["--port"]).is_err());
        assert!(parse(&["--data-dir", "--standard"]).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn explicit_path_precedes_standard_and_is_normalized_before_launch() {
        let args = parse(&[
            "--standard",
            "--data-dir=C:/Apps/Rhythm Reader/中文 数据/../便携 数据/",
        ])
        .unwrap();
        assert_eq!(
            resolve_data_dir(&args, Path::new(".")).unwrap(),
            PathBuf::from(r"C:\Apps\Rhythm Reader\便携 数据")
        );
    }

    #[test]
    fn window_config_reads_both_flags_and_falls_back_to_defaults() {
        let dir = env::temp_dir().join(format!("rr-config-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let mut launch = ServiceLaunch::new(&parse(&[]).unwrap()).unwrap();
        launch.data_dir = dir.clone();
        let defaults = launch.window_config();
        assert!(!defaults.start_minimized && defaults.minimize_to_tray);
        fs::write(
            dir.join("config.json"),
            "\u{feff}{\"startMinimized\":true,\"minimizeToTray\":false}",
        )
        .unwrap();
        let saved = launch.window_config();
        assert!(saved.start_minimized && !saved.minimize_to_tray);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn portable_node_takes_precedence_over_legacy_binaries_and_path() {
        let dir = env::temp_dir().join(format!("rr-node-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        assert_eq!(find_node_binary_in(&dir), Path::new("node"));
        for path in ["node/node.exe", "node.exe", "runtime/node/node.exe"] {
            let file = dir.join(path);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(&file, []).unwrap();
            assert_eq!(find_node_binary_in(&dir), file);
        }
        fs::remove_dir_all(dir).unwrap();
    }
}
