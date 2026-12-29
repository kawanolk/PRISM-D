#![forbid(unsafe_code)]
#![cfg_attr(windows, windows_subsystem = "windows")]

mod ai;
mod dcc;
#[cfg(windows)]
mod desktop;
mod http;
mod mcp;
mod notes;
mod store;

use anyhow::{anyhow, bail, Context, Result};
use fs2::FileExt;
use serde_json::{json, Value};
use std::ffi::OsString;
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};
use std::{env, thread};

// Executables are fixed by the local launcher before any MCP input is read.
static ENGINES: std::sync::OnceLock<[Option<PathBuf>; 2]> = std::sync::OnceLock::new();
fn engine_executable(engine: &str) -> Option<PathBuf> {
    let i = match engine {
        "blender" => 0,
        "angelo" => 1,
        _ => return None,
    };
    ENGINES
        .get()?
        .get(i)?
        .clone()
        .filter(|p| p.is_absolute() && p.is_file())
}
const LOCK: &str = "astra-server.lock";
const INFO: &str = "astra-server.json";
const HELP: &str = "PRISM-D ローカルビューア

使い方: prism-d [オプション]

  --data-dir PATH     データフォルダ（既定: OS のアプリデータ内の PRISM-D、
                      Linux などでは prism-d。PRISM-D がなく既存の Astra
                      （Linux などでは astra）フォルダがある場合は、移動せずに
                      そのフォルダを引き続き使います）
  --port N            待ち受けポート（既定 18748、0 で自動割り当て）
  --browser           Windows でも既定のブラウザで開く
  --no-open           画面を開かずローカルサーバーだけ起動
  --mcp               MCP を標準入出力で起動（Windows は検査時に自動接続）
  --reviewer          審査役用の MCP。判定・基準設定・制作データ変更は非公開
  --api METHOD        AI 用の操作を 1 件実行し JSON を標準出力に返す
  --json JSON         --api の引数（既定は {}）
  --blender-exe PATH  Blender の実行ファイル（既定 BLENDER_EXE）
  --angelo-exe PATH   Angelo の実行ファイル（既定 ANGELO_EXE）
  --project ID        AI 操作の作業 ID（既定は起動中の作業、未起動時は標準）
  --idle-seconds N    無操作で終了するまでの秒数（既定 600、0 で無効）
  -h, --help          このヘルプを表示
";

struct Options {
    data_dir: Option<PathBuf>,
    port: u16,
    explicit_port: bool,
    open: bool,
    browser: bool,
    mcp: bool,
    reviewer: bool,
    api: Option<String>,
    input: Option<String>,
    project: Option<String>,
    idle: u64,
    engines: [Option<PathBuf>; 2],
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("prism-d: {e:#}");
            #[cfg(windows)]
            if env::args_os().len() == 1 {
                rfd::MessageDialog::new()
                    .set_level(rfd::MessageLevel::Error)
                    .set_title("PRISM-D を起動できませんでした")
                    .set_description(format!("{e:#}"))
                    .show();
            }
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<()> {
    let Some(opts) = parse()? else {
        return Ok(());
    };
    let _ = ENGINES.set(opts.engines);
    let dir = match opts.data_dir {
        Some(dir) => dir,
        None => default_dir()?,
    };
    if opts.mcp || opts.api.is_some() {
        #[cfg(windows)]
        if opts.mcp {
            return ai::run_mcp(&dir, opts.project.as_deref(), opts.reviewer);
        }
        let call = |method: &str, input| ai::call(&dir, opts.project.as_deref(), method, input);
        #[cfg(not(windows))]
        if opts.mcp {
            return mcp::run(opts.reviewer, call);
        }
        let input = opts.input.as_deref().unwrap_or("{}");
        if input.len() > ai::MAX_INPUT {
            bail!("JSON 引数が大きすぎます")
        }
        let result = call(opts.api.as_deref().unwrap(), serde_json::from_str(input)?)?;
        let text = serde_json::to_string(&result)?;
        if text.len() > ai::MAX_OUTPUT {
            bail!("応答が 8 MiB を超えました。MCP のページ取得を使用してください。")
        }
        println!("{text}");
        return Ok(());
    }
    let desktop = cfg!(windows) && opts.open && !opts.browser;
    fs::create_dir_all(&dir)
        .with_context(|| format!("データフォルダを作成できません: {}", dir.display()))?;
    let lock = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join(LOCK))
        .with_context(|| format!("ロックファイルを開けません: {}", dir.display()))?;
    if let Err(e) = lock.try_lock_exclusive() {
        if e.raw_os_error() != fs2::lock_contended_error().raw_os_error() {
            return Err(e).context("データフォルダをロックできません");
        }
        // A racing MCP launch must never focus or take over an existing window.
        if env::var_os("PRISM_MCP_OWNER").is_some() {
            bail!("別の PRISM-D が起動中です。");
        }
        return reopen(&dir, opts.open, desktop);
    }
    let store = store::Store::new(dir.clone())?;
    let server = match tiny_http::Server::http(("127.0.0.1", opts.port)) {
        Ok(server) => server,
        Err(e) if opts.open && !opts.explicit_port => {
            eprintln!(
                "prism-d: 127.0.0.1:{} で待ち受けできないため、空いているポートを使います: {e}",
                opts.port
            );
            tiny_http::Server::http(("127.0.0.1", 0))
                .map_err(|e| anyhow!("127.0.0.1 で待ち受けできません: {e}"))?
        }
        Err(e) => bail!("127.0.0.1:{} で待ち受けできません: {e}", opts.port),
    };
    let port = server
        .server_addr()
        .to_ip()
        .context("待ち受けポートを取得できません")?
        .port();
    let url = format!("http://127.0.0.1:{port}/");
    print_url(&url);
    let instance = uuid::Uuid::new_v4().to_string();
    let key = desktop.then(|| uuid::Uuid::new_v4().to_string());
    write_info(&dir, port, &instance, key.as_deref()).context("起動情報を保存できません")?;
    let state = http::State::new(store, port, instance.clone());
    let launch = || -> Result<()> {
        #[cfg(windows)]
        if let Some(key) = key {
            return desktop::run(server, state, key, &dir, &url);
        }
        if opts.open {
            open(&url);
        }
        let idle = (opts.idle > 0).then(|| Duration::from_secs(opts.idle));
        let state = Arc::new(state);
        let result = http::run(server, &state, idle);
        state.close();
        result
    };
    let result = launch();
    remove_info(&dir, &instance);
    drop(lock);
    result
}

fn parse() -> Result<Option<Options>> {
    let mut opts = Options {
        data_dir: None,
        port: 18748,
        explicit_port: false,
        open: true,
        browser: false,
        mcp: false,
        reviewer: false,
        api: None,
        input: None,
        project: None,
        idle: 600,
        engines: [
            env::var_os("BLENDER_EXE").map(PathBuf::from),
            env::var_os("ANGELO_EXE").map(PathBuf::from),
        ],
    };
    let mut args = env::args_os().skip(1);
    while let Some(arg) = args.next() {
        let name = arg
            .to_str()
            .ok_or_else(|| anyhow!("不明な引数です: {}", arg.to_string_lossy()))?;
        match name {
            "-h" | "--help" => {
                let _ = std::io::stdout().write_all(HELP.as_bytes());
                return Ok(None);
            }
            "--data-dir" => {
                let path = PathBuf::from(value(&mut args, name)?);
                if path.as_os_str().is_empty() {
                    bail!("--data-dir の値が空です");
                }
                opts.data_dir = Some(path);
            }
            "--port" => {
                opts.port = number(&mut args, name)?;
                opts.explicit_port = true;
            }
            "--idle-seconds" => opts.idle = number(&mut args, name)?,
            "--no-open" => opts.open = false,
            "--browser" => opts.browser = true,
            "--blender-exe" => opts.engines[0] = Some(PathBuf::from(value(&mut args, name)?)),
            "--angelo-exe" => opts.engines[1] = Some(PathBuf::from(value(&mut args, name)?)),
            "--mcp" => opts.mcp = true,
            "--reviewer" => opts.reviewer = true,
            "--api" => opts.api = Some(string_arg(&mut args, name)?),
            "--json" => opts.input = Some(string_arg(&mut args, name)?),
            "--project" => opts.project = Some(string_arg(&mut args, name)?),
            _ if name.starts_with("-psn_") => {}
            _ => bail!("不明な引数です: {name}（--help を参照）"),
        }
    }
    if opts.reviewer && !opts.mcp {
        bail!("--reviewer は --mcp と併用してください。");
    }
    if opts.mcp && opts.api.is_some()
        || opts.input.is_some() && opts.api.is_none()
        || opts.project.is_some() && !opts.mcp && opts.api.is_none()
    {
        bail!("--mcp または --api を選んでください。--json は --api 専用です。")
    }
    Ok(Some(opts))
}
fn string_arg(args: &mut impl Iterator<Item = OsString>, name: &str) -> Result<String> {
    value(args, name)?
        .into_string()
        .map_err(|_| anyhow!("{name} の引数は文字列で指定してください"))
}

fn value(args: &mut impl Iterator<Item = OsString>, name: &str) -> Result<OsString> {
    args.next()
        .with_context(|| format!("{name} に値が必要です"))
}

fn number<T: std::str::FromStr>(
    args: &mut impl Iterator<Item = OsString>,
    name: &str,
) -> Result<T> {
    let raw = value(args, name)?;
    raw.to_str()
        .and_then(|s| s.parse().ok())
        .with_context(|| format!("{name} の値が不正です: {}", raw.to_string_lossy()))
}

#[allow(deprecated)]
fn default_dir() -> Result<PathBuf> {
    let absolute = |name: &str| {
        env::var_os(name)
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
    };
    let home = || {
        env::home_dir()
            .filter(|p| p.is_absolute())
            .context("ホームフォルダが見つかりません。--data-dir を指定してください")
    };
    let (base, new, old) = if cfg!(target_os = "macos") {
        (
            home()?.join("Library").join("Application Support"),
            "PRISM-D",
            "Astra",
        )
    } else if cfg!(windows) {
        let base = match absolute("LOCALAPPDATA") {
            Some(local) => local,
            None => home()?.join("AppData").join("Local"),
        };
        (base, "PRISM-D", "Astra")
    } else {
        let base = match absolute("XDG_DATA_HOME") {
            Some(data) => data,
            None => home()?.join(".local").join("share"),
        };
        (base, "prism-d", "astra")
    };
    select_data_dir(&base, new, old)
}

/// 新しい既定フォルダがあればそれを、なければ既存の旧フォルダを、どちらもなければ新しいフォルダを選ぶ。
/// ここではフォルダの作成・移動・削除を行わない。
fn select_data_dir(base: &Path, new: &str, old: &str) -> Result<PathBuf> {
    let new_dir = base.join(new);
    if dir_present(&new_dir)? {
        return Ok(new_dir);
    }
    let old_dir = base.join(old);
    if dir_present(&old_dir)? {
        return Ok(old_dir);
    }
    Ok(new_dir)
}

fn dir_present(path: &Path) -> Result<bool> {
    path.try_exists().with_context(|| {
        format!(
            "データフォルダを確認できません: {}。--data-dir を指定してください",
            path.display()
        )
    })
}

fn reopen(dir: &Path, open_browser: bool, _desktop: bool) -> Result<()> {
    if !open_browser {
        bail!(
            "データフォルダは既に別の PRISM-D が使用中です: {}",
            dir.display()
        );
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(port) = running(dir, deadline) {
            #[cfg(windows)]
            if _desktop {
                return ai::focus(dir);
            }
            let url = format!("http://127.0.0.1:{port}/");
            print_url(&url);
            open(&url);
            return Ok(());
        }
        if Instant::now() + Duration::from_millis(100) >= deadline {
            break;
        }
        thread::sleep(Duration::from_millis(100));
    }
    bail!(
        "データフォルダは別のプロセスが使用中で、起動中の PRISM-D を確認できません: {}",
        dir.display()
    )
}

fn running(dir: &Path, deadline: Instant) -> Option<u16> {
    let info: Value = serde_json::from_slice(&fs::read(dir.join(INFO)).ok()?).ok()?;
    let port = u16::try_from(info["port"].as_u64()?).ok()?;
    let instance = info["instance"].as_str()?;
    probe(port, instance, deadline).then_some(port)
}

fn probe(port: u16, instance: &str, deadline: Instant) -> bool {
    let left = || {
        deadline
            .checked_duration_since(Instant::now())
            .filter(|d| !d.is_zero())
            .ok_or_else(|| std::io::Error::from(std::io::ErrorKind::TimedOut))
    };
    let check = || -> std::io::Result<bool> {
        let addr = SocketAddr::from(([127, 0, 0, 1], port));
        let mut stream = TcpStream::connect_timeout(&addr, left()?.min(Duration::from_secs(1)))?;
        stream.set_write_timeout(Some(left()?))?;
        write!(
            stream,
            "GET /astra-instance HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
        )?;
        let mut data = Vec::new();
        let mut chunk = [0; 4096];
        loop {
            stream.set_read_timeout(Some(left()?))?;
            let n = stream.read(&mut chunk)?;
            if n == 0 {
                break;
            }
            data.extend_from_slice(&chunk[..n]);
            if data.len() > 1 << 16 {
                return Ok(false);
            }
        }
        let text = String::from_utf8_lossy(&data);
        Ok(text
            .split_once("\r\n\r\n")
            .and_then(|(_, body)| serde_json::from_str::<Value>(body).ok())
            .is_some_and(|v| v["app"] == "astra" && v["instance"] == instance))
    };
    check().unwrap_or(false)
}

fn remove_info(dir: &Path, instance: &str) {
    let path = dir.join(INFO);
    let ours = fs::read(&path)
        .ok()
        .and_then(|data| serde_json::from_slice::<Value>(&data).ok())
        .is_some_and(|info| info["instance"] == instance);
    if ours {
        let _ = fs::remove_file(path);
    }
}

fn write_info(dir: &Path, port: u16, instance: &str, key: Option<&str>) -> Result<()> {
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    let mut info = json!({ "port":port,"instance":instance });
    if let Some(key) = key {
        info["desktopKey"] = json!(key);
    }
    serde_json::to_writer(&mut tmp, &info)?;
    tmp.persist(dir.join(INFO))?;
    Ok(())
}

fn print_url(url: &str) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{url}");
    let _ = out.flush();
}

fn open(url: &str) {
    let mut cmd = if cfg!(target_os = "macos") {
        let mut cmd = Command::new("/usr/bin/open");
        cmd.arg(url);
        cmd
    } else if cfg!(windows) {
        let exe = env::var_os("SystemRoot")
            .map(|root| PathBuf::from(root).join("System32").join("rundll32.exe"))
            .unwrap_or_else(|| PathBuf::from("rundll32.exe"));
        let mut cmd = Command::new(exe);
        cmd.args(["url.dll,FileProtocolHandler", url]);
        cmd
    } else {
        let mut cmd = Command::new("xdg-open");
        cmd.arg(url);
        cmd
    };
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    match cmd.spawn() {
        Ok(mut child) => {
            thread::spawn(move || {
                let _ = child.wait();
            });
        }
        Err(e) => eprintln!("prism-d: ブラウザを開けませんでした ({e}): {url}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn falls_back_to_existing_original_dir() {
        let base = tempfile::tempdir().expect("tempdir");
        fs::create_dir(base.path().join("Astra")).expect("create old dir");
        let dir = select_data_dir(base.path(), "PRISM-D", "Astra").expect("select");
        assert_eq!(dir, base.path().join("Astra"));
        assert!(!base.path().join("PRISM-D").exists());
    }

    #[test]
    fn clean_install_uses_new_dir_without_creating() {
        let base = tempfile::tempdir().expect("tempdir");
        let dir = select_data_dir(base.path(), "prism-d", "astra").expect("select");
        assert_eq!(dir, base.path().join("prism-d"));
        assert!(!dir.exists());
        assert!(!base.path().join("astra").exists());
    }

    #[test]
    fn prefers_new_dir_when_both_exist() {
        let base = tempfile::tempdir().expect("tempdir");
        fs::create_dir(base.path().join("PRISM-D")).expect("create new dir");
        fs::create_dir(base.path().join("Astra")).expect("create old dir");
        let dir = select_data_dir(base.path(), "PRISM-D", "Astra").expect("select");
        assert_eq!(dir, base.path().join("PRISM-D"));
        assert!(base.path().join("Astra").is_dir());
    }
}
