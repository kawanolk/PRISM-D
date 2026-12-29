//! Run the bundled topology bridge in an isolated background process.
//! Executable selection belongs to the application startup configuration.
use crate::ai::{MAX_INPUT, MAX_OUTPUT};
use anyhow::{anyhow, bail, ensure, Context, Result};
use serde_json::Value;
use std::fs;
use std::io::{Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};
use unicode_normalization::UnicodeNormalization;

const SCRIPT: &[u8] = include_bytes!("../scripts/prism_bridge.py");
const TIMEOUT: Duration = Duration::from_secs(120);
const INVALID: &str = "作業内の有効な相対パスを指定してください。";
const FAILED: &str = "制作アプリの処理に失敗しました。元ファイル・専用 GLB・対象の一致と、出力先を確認してください。";
const TIMED_OUT: &str = "制作アプリの応答が 120 秒を超えたため停止しました。";

fn linked(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Junctions and other reparse points can redirect ordinary-looking folders.
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        metadata.is_symlink()
    }
}

fn valid_part(part: &str) -> bool {
    let stem = part
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_uppercase();
    let device = ["COM", "LPT"].iter().any(|prefix| {
        stem.strip_prefix(*prefix)
            .is_some_and(|n| n.chars().count() == 1 && "0123456789¹²³".contains(n))
    });
    !part.is_empty()
        && !part.starts_with(['.', '-'])
        && !part.ends_with(['.', ' '])
        && part.trim() == part
        && !part
            .chars()
            .any(|c| c.is_control() || "<>:\"\\|?*".contains(c))
        && !device
        && !matches!(
            stem.as_str(),
            "CON" | "NUL" | "AUX" | "PRN" | "CONIN$" | "CONOUT$"
        )
}

// Resolve components by their real directory entries. This also excludes
// ambiguous Unicode spellings, short-name aliases and case-only overwrites.
fn checked_path(root: &Path, name: &str, suffix: &str, output: bool) -> Result<PathBuf> {
    let mut current = root.to_owned();
    let mut parts = name.split('/').peekable();
    ensure!(name.to_ascii_lowercase().ends_with(suffix), INVALID);
    while let Some(part) = parts.next() {
        ensure!(valid_part(part), INVALID);
        let folded = part.nfc().collect::<String>().to_lowercase();
        if suffix != ".json" {
            ensure!(
                !matches!(
                    folded.as_str(),
                    "references" | "reviewnotes" | "cache" | "projects"
                ),
                INVALID
            );
        }
        let mut found = None;
        for entry in fs::read_dir(&current).context(INVALID)? {
            let entry = entry.context(INVALID)?;
            if entry
                .file_name()
                .to_str()
                .is_some_and(|s| s.nfc().collect::<String>().to_lowercase() == folded)
            {
                ensure!(found.is_none(), "同じ名前の項目が複数あります。");
                found = Some(entry.path());
            }
        }
        if output && parts.peek().is_none() {
            ensure!(
                found.is_none() && !current.join(part).try_exists().context(INVALID)?,
                "同名のファイルが存在します。新しい名前を指定してください。"
            );
            return Ok(current.join(part));
        }
        current = found.context(INVALID)?;
        let meta = fs::symlink_metadata(&current).context(INVALID)?;
        ensure!(
            !linked(&meta)
                && if parts.peek().is_some() {
                    meta.is_dir()
                } else {
                    meta.is_file()
                },
            INVALID
        );
    }
    Ok(current)
}

fn relative<'a>(root: &Path, path: &'a Path) -> Result<&'a str> {
    path.strip_prefix(root)
        .ok()
        .and_then(Path::to_str)
        .context(INVALID)
}

fn input_stream(root: &Path, input: &Value) -> Result<Stdio> {
    match (input.get("selection"), input.get("reviewId")) {
        (Some(data), None) if data.is_object() => {
            // A temporary handle avoids a blocking write to a stalled child's stdin.
            let bytes = serde_json::to_vec(data)?;
            ensure!(
                bytes.len() <= MAX_INPUT,
                "選択データは 1 MiB 以内にしてください。"
            );
            let mut file = tempfile::tempfile()?;
            file.write_all(&bytes)?;
            file.rewind()?;
            Ok(Stdio::from(file))
        }
        (None, Some(Value::String(id))) if crate::notes::is_note_id(id) => {
            let path = checked_path(root, &format!("ReviewNotes/{id}/Note.json"), ".json", false)?;
            let file = fs::File::open(path).context("赤ペン記録を開けません。")?;
            ensure!(
                file.metadata()?.len() <= MAX_OUTPUT as u64,
                "赤ペン記録は 8 MiB 以内にしてください。"
            );
            Ok(Stdio::from(file))
        }
        _ => bail!("selection または有効な reviewId のどちらか一方を指定してください。"),
    }
}

fn prepare(root: &Path, direct: bool, input: &Value) -> Result<Command> {
    let fields = input
        .as_object()
        .context("JSON オブジェクトを指定してください。")?;
    ensure!(
        fields.keys().all(|k| matches!(
            k.as_str(),
            "engine" | "operation" | "source" | "id" | "out" | "slot" | "selection" | "reviewId"
        )),
        "未対応の項目が含まれています。"
    );
    let engine = input["engine"]
        .as_str()
        .context("engine を指定してください。")?;
    ensure!(
        matches!(engine, "angelo" | "blender"),
        "engine は angelo または blender です。"
    );
    let operation = input["operation"]
        .as_str()
        .context("operation を指定してください。")?;
    ensure!(
        matches!(operation, "export" | "resolve" | "apply"),
        "operation は export、resolve、apply のいずれかです。"
    );
    let export = operation == "export";
    ensure!(
        !export
            || !["slot", "selection", "reviewId"]
                .iter()
                .any(|k| fields.contains_key(*k)),
        "export には選択や赤ペンを指定できません。"
    );
    ensure!(
        fields.contains_key("out") == (operation == "apply"),
        "apply の場合だけ新規出力先 out が必要です。"
    );
    let meta = fs::symlink_metadata(root).context(INVALID)?;
    ensure!(
        root.is_absolute() && meta.is_dir() && !linked(&meta),
        INVALID
    );
    let source = checked_path(
        root,
        input["source"].as_str().context(INVALID)?,
        ".blend",
        false,
    )?;
    let id = input["id"].as_str().context(INVALID)?;
    let glb = if direct {
        id.to_owned()
    } else {
        format!("Models/{id}")
    };
    let glb = checked_path(root, &glb, ".glb", export)?;
    let exe = crate::engine_executable(engine)
        .context("制作アプリの実行ファイルを起動時に設定してください。")?;
    ensure!(
        exe.is_absolute() && exe.is_file(),
        "制作アプリの実行ファイルが見つかりません。"
    );
    #[cfg(windows)]
    ensure!(
        exe.extension()
            .and_then(|s| s.to_str())
            .is_some_and(|s| s.eq_ignore_ascii_case("exe")),
        "Windows 用の実行ファイルを指定してください。"
    );

    let mut cmd = Command::new(exe);
    // No shell, inherited MCP lease/keys, Python overrides or search path
    // pointing to a project. Retain the OS/runtime locations needed at startup.
    cmd.env_clear();
    for name in [
        "SystemRoot",
        "WINDIR",
        "SystemDrive",
        "ProgramFiles",
        "ProgramFiles(x86)",
        "ProgramData",
        "USERPROFILE",
        "APPDATA",
        "LOCALAPPDATA",
        "HOME",
        "LANG",
        "LC_ALL",
    ] {
        if let Some(value) = std::env::var_os(name) {
            cmd.env(name, value);
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    cmd.args([
        "--background",
        "--factory-startup",
        "--disable-autoexec",
        "--python-exit-code",
        "2",
        "--python",
        "prism_bridge.py",
        "--",
        operation,
        "--project",
    ])
    .arg(root)
    .arg(format!("--source={}", relative(root, &source)?))
    .arg(format!("--glb={}", relative(root, &glb)?))
    .stdin(if export {
        Stdio::null()
    } else {
        input_stream(root, input)?
    })
    .stdout(Stdio::piped())
    .stderr(Stdio::null());
    if let Some(value) = input.get("slot") {
        let slot = value
            .as_str()
            .context("slot は A〜F です。")?
            .to_ascii_uppercase();
        ensure!(
            matches!(slot.as_str(), "A" | "B" | "C" | "D" | "E" | "F"),
            "slot は A〜F です。"
        );
        cmd.arg("--slot").arg(slot);
    }
    if let Some(value) = input.get("out") {
        let out = checked_path(root, value.as_str().context(INVALID)?, ".blend", true)?;
        cmd.arg(format!("--out={}", relative(root, &out)?));
    }
    Ok(cmd)
}

struct Job(Child);

impl Drop for Job {
    fn drop(&mut self) {
        if !matches!(self.0.try_wait(), Ok(Some(_))) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
}

fn result(bytes: &[u8]) -> Result<Value> {
    let mut lines = bytes
        .split(|c| *c == b'\n')
        .filter_map(|line| line.strip_prefix(b"PRISM_BRIDGE "));
    let data = lines.next().context(FAILED)?;
    ensure!(lines.next().is_none(), FAILED);
    let response: Value = serde_json::from_slice(data).map_err(|_| anyhow!(FAILED))?;
    ensure!(
        response["id"].is_string()
            && response["sha256"].is_string()
            && response["sourceSha256"].is_string(),
        FAILED
    );
    Ok(response)
}

pub fn run(root: &Path, direct: bool, input: &Value) -> Result<Value> {
    let mut cmd = prepare(root, direct, input)?;
    let dir = tempfile::Builder::new().prefix("prism-dcc-").tempdir()?;
    fs::write(dir.path().join("prism_bridge.py"), SCRIPT)?;
    cmd.current_dir(dir.path());
    for key in ["TEMP", "TMP", "TMPDIR"] {
        cmd.env(key, dir.path());
    }
    let deadline = Instant::now() + TIMEOUT;
    let mut job = Job(cmd.spawn().context("制作アプリを起動できませんでした。")?);
    let stdout = job.0.stdout.take().context(FAILED)?;
    let (tx, rx) = mpsc::sync_channel(1);
    // Drain while the engine works. Never wait for an inherited pipe beyond
    // the same deadline as the child, including on error and cancellation.
    thread::Builder::new().spawn(move || {
        let mut bytes = Vec::new();
        let output = stdout
            .take((MAX_OUTPUT + 1) as u64)
            .read_to_end(&mut bytes)
            .map(|_| bytes);
        let _ = tx.send(output);
    })?;
    let bytes = rx
        .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .context(TIMED_OUT)??;
    ensure!(
        bytes.len() <= MAX_OUTPUT,
        "制作アプリの応答が 8 MiB を超えました。"
    );
    loop {
        if let Some(status) = job.0.try_wait()? {
            ensure!(status.success(), FAILED);
            return result(&bytes);
        }
        ensure!(Instant::now() < deadline, TIMED_OUT);
        thread::sleep(Duration::from_millis(25));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn project_paths_and_new_outputs() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        fs::create_dir_all(root.join("Models/衣装"))?;
        fs::write(root.join("Models/衣装/check.glb"), [])?;
        assert!(checked_path(root, "Models/衣装/check.glb", ".glb", false).is_ok());
        assert!(checked_path(root, "Models/衣装/CHECK.glb", ".glb", true).is_err());
        assert!(checked_path(root, "Models/衣装/next.glb", ".glb", true).is_ok());
        for path in [
            "/outside.blend",
            "../work.blend",
            "C:/outside.blend",
            "a\\b.blend",
            "a.blend:stream.blend",
            "NUL.blend",
            "--python.blend",
            "cache/next.blend",
            "Projects/next.blend",
            "References/next.blend",
            "ReviewNotes/next.blend",
            ".git/config.blend",
        ] {
            assert!(checked_path(root, path, ".blend", true).is_err(), "{path}");
        }
        assert!(!root.join("Models/衣装/next.glb").exists());
        Ok(())
    }

    #[test]
    fn selection_or_review_never_both() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let id = "20261230-010203-abcdef01";
        let note = root.join("ReviewNotes").join(id);
        fs::create_dir_all(&note)?;
        fs::write(note.join("Note.json"), b"{}")?;
        assert!(input_stream(root, &json!({"reviewId":id})).is_ok());
        assert!(input_stream(root, &json!({"selection":{"slot":"A"}})).is_ok());
        for input in [
            json!({}),
            json!({"reviewId":id,"selection":{}}),
            json!({"selection":[]}),
            json!({"reviewId":"../other"}),
            json!({"selection":{"data":"x".repeat(MAX_INPUT)}}),
        ] {
            assert!(input_stream(root, &input).is_err());
        }
        Ok(())
    }

    #[test]
    fn ignores_private_engine_output_and_requires_one_reply() {
        let reply =
            "PRISM_BRIDGE {\"id\":\"test.glb\",\"sha256\":\"a\",\"sourceSha256\":\"b\"}\r\n";
        let log = format!("private logs\n{reply}application closed\n");
        assert_eq!(result(log.as_bytes()).unwrap()["id"], "test.glb");
        assert!(result(reply.repeat(2).as_bytes()).is_err());
        let error = result(b"PRISM_BRIDGE private path and logs\n").unwrap_err();
        assert!(!error.to_string().contains("private"));
    }
}
