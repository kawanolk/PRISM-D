//! Local AI client shared by stdio MCP and the one-shot JSON CLI.
//! Inspection and camera calls go to the open WebView. Reading model metadata
//! never starts a browser or renders a scene.
use crate::store::Store;
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::Path;
use std::time::Duration;

pub const MAX_INPUT: usize = 1 << 20;
pub const MAX_OUTPUT: usize = 8 << 20;

#[cfg(windows)]
#[path = "managed.rs"]
mod managed;
#[cfg(windows)]
pub use managed::run_mcp;

pub struct Endpoint {
    pub key: String,
    pub handle: Box<dyn Fn(Value) -> Result<Value> + Send + Sync>,
}

pub fn call(dir: &Path, project: Option<&str>, method: &str, input: Value) -> Result<Value> {
    ensure!(
        input.is_object(),
        "入力は JSON オブジェクトで指定してください。"
    );
    if method == "getReviewCriteria" {
        ensure!(
            input == json!({}),
            "検査基準の取得には引数を指定できません。"
        );
        return Store::review_rules();
    }
    if matches!(
        method,
        "reviewBrief" | "judgeReview" | "listReviewCharacters"
    ) {
        let mut args = input;
        args["action"] = json!(match method {
            "reviewBrief" => "brief",
            "judgeReview" => "judge",
            _ => "list",
        });
        if method != "listReviewCharacters" && args.get("character").is_none_or(|v| v == "") {
            return Store::review_sheet(&args, &[]);
        }
        let status = if project.is_none() {
            match session_info(dir)? {
                Some(info) => Some(request(&info, &json!({"method":"status"}))?),
                None => None,
            }
        } else {
            None
        };
        let key = match status.as_ref() {
            Some(value) => value["project"]
                .as_str()
                .context("作業が開いてから再試行してください。")?,
            None => project.unwrap_or(""),
        };
        return Store::ai_readonly(dir)?.grading(key, &args);
    }
    let method = if method == "getSelectedEdges" && input["source"] == "editor" {
        "getLiveEdges"
    } else {
        method
    };
    let session = session_info(dir)?;
    if matches!(
        method,
        "status"
            | "listModels"
            | "modelInfo"
            | "getAnnotations"
            | "getSelectedEdges"
            | "getTags"
            | "getReference"
            | "bridge"
    ) {
        let status = match session.as_ref() {
            Some(info) => request(info, &json!({"method":"status"}))?,
            None => json!({"connected":false,"ready":false}),
        };
        let current = status["project"].as_str();
        let key = project.or(current).unwrap_or("");
        if method == "status" {
            return Ok(json!({
                "connected": status["connected"], "ready":status["ready"],
                "managed":status["managed"]==true,
                "project":key, "activeProject":current, "connectionSetup":status["connectionSetup"]==true,
                "libraryAvailable":dir.join("Models").is_dir(),
                "engines":{"blender":crate::engine_executable("blender").is_some(),"angelo":crate::engine_executable("angelo").is_some()},
                "desktopRequiredForInspections":true,
            }));
        }
        if session.is_some() && project.is_none() && current.is_none() {
            bail!("画面の準備中です。作業が開いてから再試行してください。");
        }
        if method == "listModels" && !dir.exists() && key.is_empty() {
            return Ok(json!([]));
        }
        let store = Store::ai_readonly(dir)?;
        if method == "bridge" {
            let (path, direct) = store.bridge_root(key)?;
            return crate::dcc::run(&path, direct, &input);
        }
        if !matches!(method, "listModels" | "modelInfo") {
            return store.ai_context(key, method, &input);
        }
        return if method == "listModels" {
            store.ai_models(key)
        } else {
            store.ai_model_info(key, input["id"].as_str().context("モデル ID が必要です。")?)
        };
    }
    ensure!(is_view_method(method), "未対応の操作です。");
    let info = session.context("PRISM-D のデスクトップ版を同じデータフォルダで開いてください。")?;
    request(
        &info,
        &json!({"method":method,"input":input,"project":project}),
    )
}

pub fn is_view_method(name: &str) -> bool {
    matches!(
        name,
        "proposeLibrary"
            | "setReviewCharacter"
            | "getLiveEdges"
            | "present"
            | "listBundles"
            | "getSelectedParts"
            | "selectParts"
            | "getLayout"
            | "setLayout"
            | "captureView"
            | "getMemory"
            | "setDisplay"
            | "compareChanges"
            | "loadModel"
            | "getCamera"
            | "setCamera"
            | "listParts"
            | "inspect"
            | "submit"
            | "getResults"
            | "cancel"
    )
}

fn session_info(dir: &Path) -> Result<Option<Value>> {
    let bytes = match fs::read(dir.join(crate::INFO)) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e).context("アプリの起動情報を読めません。"),
    };
    let info: Value = serde_json::from_slice(&bytes)?;
    if info.get("desktopKey").is_none() {
        return Ok(None);
    }
    let port = u16::try_from(info["port"].as_u64().context("port")?)?;
    let instance = info["instance"].as_str().context("instance")?;
    if !crate::probe(
        port,
        instance,
        std::time::Instant::now() + Duration::from_secs(2),
    ) {
        // A crashed app can leave a file behind. Only fall back to the root
        // if no process still holds this data directory's exclusive lock.
        let file = fs::File::open(dir.join(crate::LOCK))?;
        fs2::FileExt::try_lock_shared(&file)
            .context("現在の作業を確認できません。アプリの起動を待って再試行してください。")?;
        return Ok(None);
    }
    Ok(Some(info))
}

#[cfg(windows)]
pub fn focus(dir: &Path) -> Result<()> {
    let info=session_info(dir)?.context("このデータフォルダはブラウザ版が使用中です。作業を保存して終了後、もう一度起動してください。")?;
    request(&info, &json!({"method":"focus"}))?;
    Ok(())
}

// Use the loopback listener already serving the embedded assets. The session
// credential lives in the user's runtime file, never in a URL or web page.
fn request(info: &Value, input: &Value) -> Result<Value> {
    let port = u16::try_from(info["port"].as_u64().context("port")?)?;
    let key = uuid::Uuid::parse_str(info["desktopKey"].as_str().context("desktopKey")?)?;
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(3))?;
    stream.set_write_timeout(Some(Duration::from_secs(5)))?;
    stream.set_read_timeout(Some(Duration::from_secs(125)))?;
    let bytes = serde_json::to_vec(input)?;
    ensure!(
        bytes.len() <= MAX_INPUT + 1024,
        "リクエストは 1 MiB 以内にしてください。"
    );
    write!(stream,"POST /desktop HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nX-Astra: 1\r\nX-Prism-Session: {key}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",bytes.len())?;
    stream.write_all(&bytes)?;
    let mut reply = Vec::new();
    stream
        .take((MAX_OUTPUT + 65536) as u64)
        .read_to_end(&mut reply)?;
    let raw = std::str::from_utf8(&reply)?;
    let (headers, data) = raw
        .split_once("\r\n\r\n")
        .context("PRISM-D が応答しませんでした。")?;
    ensure!(
        headers
            .lines()
            .next()
            .and_then(|s| s.split_whitespace().nth(1))
            == Some("200"),
        "アプリに接続できません。PRISM-D の起動状態を確認してください。"
    );
    let mut body: Value = serde_json::from_str(data)?;
    if let Some(error) = body["error"].as_str() {
        bail!("{error}")
    }
    Ok(body["result"].take())
}
