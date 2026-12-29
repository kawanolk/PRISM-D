//! Local, append-only review snapshots shared by Astra's front ends.

use std::fs::{self, OpenOptions};
use std::io::{Cursor, ErrorKind, Write};
use std::path::{Component, Path};

use anyhow::{bail, Context};
use base64::Engine as _;
use serde_json::{json, Map, Value};
use time::format_description::well_known::Rfc3339;
use time::macros::format_description;
use time::OffsetDateTime;

const NOTES: &str = "ReviewNotes";
const IMAGE: &str = "Review.png";
const NOTE: &str = "Note.json";
const PNG_PREFIX: &str = "data:image/png;base64,";
const MAX_IMAGE_TEXT: usize = 24 * 1024 * 1024;
const MAX_SIDE: u32 = 4096;
const MAX_PIXELS: u64 = 5_000_000;
const MAX_COMMENT: usize = 1000;
const MAX_PANELS: usize = 7; // A–F plus the reference drawing

/// Lists or saves review notes; invalid requests answer `false` like the Python reference.
pub fn review(base: &Path, folder: &Path, input: Value) -> anyhow::Result<Value> {
    match handle(base, folder, &input) {
        Ok(value) => Ok(value),
        Err(_) => Ok(Value::Bool(false)),
    }
}

fn handle(base: &Path, folder: &Path, input: &Value) -> anyhow::Result<Value> {
    let req = input.as_object().context("request object required")?;
    let root = folder.join(NOTES);
    if is_symlink(&root) {
        bail!("notes folder is a symlink");
    }
    let prefix = relative(base, folder)?;
    match req.get("action").and_then(Value::as_str) {
        Some("list") => Ok(Value::Array(history(&root, &prefix))),
        Some("save") => save(&root, &prefix, req),
        _ => bail!("unknown action"),
    }
}

fn relative(base: &Path, folder: &Path) -> anyhow::Result<String> {
    let rest = folder
        .strip_prefix(base)
        .context("workspace outside data directory")?;
    let mut prefix = String::new();
    for part in rest.components() {
        match part {
            Component::Normal(name) => {
                prefix.push_str(name.to_str().context("non-UTF-8 workspace path")?);
                prefix.push('/');
            }
            _ => bail!("unexpected workspace path"),
        }
    }
    Ok(prefix)
}

fn is_symlink(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|m| m.file_type().is_symlink())
        .unwrap_or(false)
}

fn is_dir(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|m| m.file_type().is_dir())
        .unwrap_or(false)
}

fn is_file(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|m| m.file_type().is_file())
        .unwrap_or(false)
}

pub(crate) fn is_note_id(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.len() == 24
        && bytes.iter().enumerate().all(|(i, &c)| match i {
            8 | 15 => c == b'-',
            0..=14 => c.is_ascii_digit(),
            _ => matches!(c, b'0'..=b'9' | b'a'..=b'f'),
        })
}

fn summary(prefix: &str, id: &str, note: &Value) -> Option<Value> {
    let models = note
        .get("panels")?
        .as_array()?
        .iter()
        .map(|p| p.as_object().and_then(|p| p.get("name")).cloned())
        .collect::<Option<Vec<_>>>()?;
    Some(json!({
        "id": id,
        "created": note.get("created")?,
        "comment": note.get("comment")?,
        "models": models,
        "path": format!("{prefix}{NOTES}/{id}/{IMAGE}"),
    }))
}

fn history(root: &Path, prefix: &str) -> Vec<Value> {
    if !is_dir(root) {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(root) else {
        return Vec::new();
    };
    let mut names: Vec<String> = entries
        .filter_map(|e| e.ok()?.file_name().into_string().ok())
        .filter(|n| is_note_id(n))
        .collect();
    names.sort_unstable_by(|a, b| b.cmp(a));
    names
        .iter()
        .filter_map(|id| {
            let dir = root.join(id);
            if !is_dir(&dir) || !is_file(&dir.join(IMAGE)) || !is_file(&dir.join(NOTE)) {
                return None;
            }
            let note: Value = serde_json::from_slice(&fs::read(dir.join(NOTE)).ok()?).ok()?;
            summary(prefix, id, &note)
        })
        .collect()
}

fn save(root: &Path, prefix: &str, req: &Map<String, Value>) -> anyhow::Result<Value> {
    let comment = req
        .get("comment")
        .and_then(Value::as_str)
        .context("comment")?;
    if comment.chars().count() > MAX_COMMENT {
        bail!("comment too long");
    }
    let panels = req
        .get("panels")
        .and_then(Value::as_array)
        .context("panels")?;
    if !(1..=MAX_PANELS).contains(&panels.len())
        || !panels.iter().all(|p| {
            p.get("id").is_some_and(Value::is_string) && p.get("name").is_some_and(Value::is_string)
        })
    {
        bail!("panels");
    }
    let marks = req
        .get("marks")
        .and_then(Value::as_array)
        .context("marks")?;
    if marks.is_empty() && comment.trim().is_empty() {
        bail!("empty note");
    }
    let data = decode(req.get("image").context("image")?)?;
    let (width, height) = validate_png(&data)?;

    let now = OffsetDateTime::now_utc();
    let now = now.replace_nanosecond(u32::from(now.millisecond()) * 1_000_000)?;
    let stamp = now.format(format_description!(
        "[year][month][day]-[hour][minute][second]"
    ))?;
    let created = now.format(&Rfc3339)?;
    let id = format!(
        "{stamp}-{}",
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    );

    let note = json!({
        "schema": 1,
        "created": created,
        "image": IMAGE,
        "width": width,
        "height": height,
        "panels": panels,
        "marks": marks,
        "comment": comment,
    });
    let encoded = serde_json::to_vec(&note)?;
    let result = summary(prefix, &id, &note).context("summary")?;

    match fs::create_dir(root) {
        Ok(()) => {}
        Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e.into()),
    }
    if !is_dir(root) {
        bail!("notes folder unavailable");
    }
    let staging_root = tempfile::Builder::new()
        .prefix(".staging-")
        .tempdir_in(root)?;
    let staging = staging_root.path().join("snapshot");
    fs::create_dir(&staging)?;
    write_new(&staging.join(IMAGE), &data)?;
    write_new(&staging.join(NOTE), &encoded)?;
    let target = root.join(&id);
    if fs::symlink_metadata(&target).is_ok() {
        bail!("note already exists");
    }
    fs::rename(&staging, &target)?;
    Ok(result)
}

fn write_new(path: &Path, bytes: &[u8]) -> anyhow::Result<()> {
    let mut file = OpenOptions::new().write(true).create_new(true).open(path)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    Ok(())
}

fn decode(value: &Value) -> anyhow::Result<Vec<u8>> {
    let text = value.as_str().context("PNG required")?;
    let encoded = text.strip_prefix(PNG_PREFIX).context("PNG required")?;
    if encoded.len() > MAX_IMAGE_TEXT {
        bail!("image too large");
    }
    Ok(base64::engine::general_purpose::STANDARD.decode(encoded)?)
}

/// Never publish a partial screenshot: require every chunk up to a final, complete IEND.
fn check_chunks(data: &[u8]) -> anyhow::Result<()> {
    const SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";
    if !data.starts_with(SIGNATURE) {
        bail!("Bad PNG");
    }
    let mut pos = SIGNATURE.len();
    let mut pixels = false;
    while pos + 12 <= data.len() {
        let size = u32::from_be_bytes(data[pos..pos + 4].try_into()?) as usize;
        let kind = &data[pos + 4..pos + 8];
        let next = size
            .checked_add(12)
            .and_then(|n| pos.checked_add(n))
            .filter(|&n| n <= data.len())
            .context("Bad chunk")?;
        if kind == b"IDAT" && size > 0 {
            pixels = true;
        }
        if kind == b"IEND" {
            if size == 0 && next == data.len() && pixels {
                return Ok(());
            }
            bail!("Incomplete PNG");
        }
        pos = next;
    }
    bail!("Incomplete PNG")
}

fn validate_png(data: &[u8]) -> anyhow::Result<(u32, u32)> {
    check_chunks(data)?;
    let mut reader = png::Decoder::new(Cursor::new(data)).read_info()?;
    let (width, height) = {
        let info = reader.info();
        (info.width, info.height)
    };
    if width == 0
        || height == 0
        || width.max(height) > MAX_SIDE
        || u64::from(width) * u64::from(height) > MAX_PIXELS
    {
        bail!("Image size");
    }
    let mut pixels = vec![0; reader.output_buffer_size()];
    reader.next_frame(&mut pixels)?;
    reader.finish()?;
    Ok((width, height))
}
