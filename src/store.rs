//! Astra のローカルデータサービス。作業フォルダ、取り込み、比較選択、採用を扱う。
use anyhow::{bail, Context, Result};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;
use unicode_normalization::UnicodeNormalization;

#[path = "context_api.rs"]
mod context_api;
#[path = "grading.rs"]
mod grading;
#[path = "model_info.rs"]
mod model_info;
#[path = "tags.rs"]
mod tags;
#[path = "workspaces.rs"]
mod workspaces;
use workspaces::Workspace;

const FOLDERS: [&str; 4] = ["Models", "References", "ReviewNotes", "cache"];
const IMAGES: [&str; 4] = ["png", "jpg", "jpeg", "webp"];
const MODELS: [&str; 3] = ["fbx", "glb", "vrm"];
const LEGACY: [&str; 2] = ["glb", "fbx"];
const ROOT_NAME: &str = "標準ライブラリ";
const FORMAT: &str = "astra-project-1";
const MISSING: &str = "作業フォルダが見つかりません。保存先を確認してください。";
const REFS: &str = "設定画の登録を読み込めませんでした。";
// The first usable picture in this order is the legacy thumbnail.
const VIEWS: [&str; 10] = [
    "front",
    "left",
    "right",
    "back",
    "top",
    "bottom",
    "frontLeft",
    "frontRight",
    "backRight",
    "backLeft",
];
const ADOPTED: &str = "採用の記録を読み込めませんでした。";
const TAKEN: &str =
    "同じ名前のフォルダがあります。別の名前にするか、作業フォルダ一覧から開いてください。";

/// An actionable message safe to display in both clients.
#[derive(Debug)]
struct Refusal(String);

impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Refusal {}

fn refuse(message: &str) -> anyhow::Error {
    Refusal(message.to_owned()).into()
}

pub fn answer(result: Result<Value>) -> Result<Value> {
    match result {
        Err(e) => {
            if let Some(r) = e.downcast_ref::<Refusal>() {
                return Ok(json!({ "error": &r.0 }));
            }
            Err(e)
        }
        ok => ok,
    }
}

pub struct Store {
    pub base: PathBuf,
    readonly: bool,
}

impl Store {
    pub fn new(base: PathBuf) -> Result<Self> {
        fs::create_dir_all(&base)
            .with_context(|| format!("データフォルダを作成できません: {}", base.display()))?;
        let base = real(&base)?;
        for sub in FOLDERS {
            ensure_dir(&base.join(sub))?;
        }
        Ok(Self {
            base,
            readonly: false,
        })
    }

    /// The CLI can inspect an existing library without initialising any files.
    pub fn ai_readonly(base: &Path) -> Result<Self> {
        let base = directory(&real(base)?)?;
        Ok(Self {
            base,
            readonly: true,
        })
    }

    fn require_write(&self) -> Result<()> {
        if self.readonly {
            bail!("読み取り専用のため変更できません。");
        }
        Ok(())
    }

    pub fn request(&self, op: &str, key: &str, input: Value) -> Result<Value> {
        if op == "grading" {
            return answer(self.grading(key, &input));
        }
        if !matches!(op, "library" | "ping")
            && !(op == "workspace" && matches!(input["action"].as_str(), Some("list" | "info")))
        {
            self.require_write()?;
        }
        if op == "workspace" {
            return answer(self.workspace(key, &input));
        }
        self.dispatch(op, key, input)
    }

    #[cfg(test)]
    #[allow(dead_code)]
    pub fn import(
        &self,
        key: &str,
        filename: &str,
        model: &str,
        len: u64,
        body: &mut dyn Read,
    ) -> Result<Value> {
        answer(self.stage(key, filename, model, len).and_then(|staged| {
            staged.fill(body)?;
            self.finish(staged)
        }))
    }

    pub fn asset(&self, parts: &[&str]) -> Result<PathBuf> {
        let (folder, rest) = match parts {
            ["Projects", name, rest @ ..] => {
                let dir =
                    entry(&directory(&self.base.join("Projects"))?, name).context("not found")?;
                let workspace = Workspace::read(&dir, false).context("not found")?;
                self.ensure_listed(&workspace.id)?;
                (workspace, rest)
            }
            ["Work", key, rest @ ..] if is_id(key) => {
                let workspace = self.resolve(key)?;
                if !workspace.external {
                    bail!("not found")
                }
                (workspace, rest)
            }
            rest => (self.root(), rest),
        };
        match rest {
            ["ReviewNotes", note, "Review.png"] if crate::notes::is_note_id(note) => {
                let notes = directory(&folder.join("ReviewNotes"))?;
                let path = directory(&notes.join(note))?.join("Review.png");
                if regular(&path) {
                    Ok(path)
                } else {
                    bail!("not found")
                }
            }
            ["Models", path @ ..] => model_file(&folder, path.iter().copied()).context("not found"),
            ["References", name] => {
                let dir = directory(&folder.join("References"))?;
                file(&dir, name, &IMAGES).context("not found")
            }
            ["cache", name] if !folder.id.is_empty() && !folder.direct => {
                let (id, kind) = name.rsplit_once('.').context("not found")?;
                if !["glb", "fbx", "png"].contains(&kind)
                    || !indexed(&folder).iter().any(|r| r.0 == id)
                {
                    bail!("not found");
                }
                cached(&folder, id, &[kind]).context("not found")
            }
            _ => bail!("not found"),
        }
    }

    fn dispatch(&self, op: &str, key: &str, input: Value) -> Result<Value> {
        let folder = self.resolve(key)?;
        match op {
            "ping" => self.ping(&folder),
            "library" => Ok(Value::Array(self.library(&folder)?)),
            "selection" => self.select(&folder, &input),
            "adopt" => self.adopt(&folder, &input),
            "review" => folder.review(&self.base, input),
            _ => bail!("unknown request: {op}"),
        }
    }

    fn workspace(&self, key: &str, input: &Value) -> Result<Value> {
        match input["action"].as_str().unwrap_or("") {
            "list" => self.list_workspaces(input["manage"] == true),
            "forget" | "restore" => self.set_listed(
                input["id"].as_str().unwrap_or_default(),
                input["action"] == "restore",
            ),
            "viewState" => {
                let path = self.resolve(key)?.join("cache/ViewerState.json");
                if !regular(&path) || fs::metadata(&path)?.len() > 60 * 1024 {
                    return Ok(Value::Null);
                }
                Ok(serde_json::from_slice(&fs::read(path)?).unwrap_or(Value::Null))
            }
            "saveViewState" => {
                let path = self.resolve(key)?.join("cache/ViewerState.json");
                let snapshot = &input["state"];
                if snapshot["version"] != 1
                    || !snapshot["panels"].as_array().is_some_and(|p| p.len() <= 6)
                    || serde_json::to_vec(snapshot)?.len() > 60 * 1024
                    || path.exists() && !regular(&path)
                {
                    return Ok(Value::Bool(false));
                }
                write_json(&path, snapshot)?;
                Ok(Value::Bool(true))
            }
            "create" => self.create(input["name"].as_str().unwrap_or("")),
            "info" => Ok(self.resolve(key)?.describe()),
            "tags" => self.save_tags(&self.resolve(key)?, input),
            "detach" => {
                let folder = self.resolve(key)?;
                let view = match input.get("view") {
                    None => "front",
                    Some(value) => view_key(value.as_str().unwrap_or_default())?,
                };
                let Some(model) = input["model"].as_str().filter(|id| !id.is_empty()) else {
                    return Ok(json!(false));
                };
                let mut links = ReferenceLinks::read(&folder, nfc(model))?;
                if links.views.remove(view).is_some() {
                    links.save(&folder)?;
                }
                Ok(json!(true))
            }
            _ => Ok(json!(false)),
        }
    }

    fn create(&self, name: &str) -> Result<Value> {
        // HTTP requests may only create under the built-in Projects folder.
        let parent = self.base.join("Projects");
        ensure_dir(&parent)?;
        self.create_at(&parent, name)
    }

    fn library(&self, folder: &Workspace) -> Result<Vec<Value>> {
        let refs = references(folder)?;
        let mut items = Vec::new();
        if !folder.id.is_empty() && !folder.direct {
            for (id, kind, date, ver) in indexed(folder) {
                let mut row = json!({
                    "id": &id,
                    "name": format!("Tripo {}", &id[id.len() - 6..]),
                    "type": kind,
                    "date": date,
                    "version": ver,
                });
                if let Some(pic) = cached(folder, &id, &["png"]) {
                    row["pic"] = json!(folder.url(&pic));
                    row["picVersion"] = json!(version(&pic));
                }
                if let Some(model) = cached(folder, &id, &LEGACY) {
                    row["url"] = json!(folder.url(&model));
                    row["size"] = json!(fs::symlink_metadata(&model).map_or(0, |m| m.len()));
                    row["fileVersion"] = json!(version(&model));
                }
                items.push(row);
            }
        }
        self.local_models(folder, &mut items)?;
        let references_dir = folder.join("References");
        for row in &mut items {
            let mut pictures = Map::new();
            if let Some(entry) = row["id"].as_str().and_then(|id| refs.get(id)) {
                for view in VIEWS {
                    let name = if view == "front" && entry.is_string() {
                        entry.as_str()
                    } else {
                        entry[view].as_str()
                    };
                    let Some(name) = name.filter(|n| valid_name(n, 200)) else {
                        continue;
                    };
                    let Some(path) = file(&references_dir, name, &IMAGES) else {
                        continue;
                    };
                    let url = folder.url(&path);
                    let version = version(&path);
                    if pictures.is_empty() {
                        row["referenceFile"] = json!(name);
                        row["pic"] = json!(url);
                        row["picVersion"] = json!(version);
                    }
                    pictures.insert(
                        view.to_owned(),
                        json!({"name":name,"url":url,"version":version}),
                    );
                }
            }
            row["references"] = Value::Object(pictures);
        }
        annotate(folder, &mut items)?;
        tags::decorate(folder, &mut items);
        Ok(items)
    }

    /// IDs are NFC paths relative to Models. Existing top-level IDs stay unchanged.
    /// Work a directory at a time, skipping links and unreadable subdirectories.
    fn local_models(&self, folder: &Workspace, items: &mut Vec<Value>) -> Result<()> {
        let mut pending = vec![(folder.models(), String::new())];
        while let Some((dir, prefix)) = pending.pop() {
            let entries = match directory(&dir).and_then(|d| Ok(fs::read_dir(d)?)) {
                Ok(entries) => entries,
                Err(e) if prefix.is_empty() => return Err(e),
                Err(_) => continue,
            };
            let mut children = Vec::new();
            for child in entries.flatten() {
                let Ok(name) = child.file_name().into_string() else {
                    continue;
                };
                if name.starts_with("._")
                    || name.contains(['\\', ':'])
                    || (folder.direct && prefix.is_empty() && workspaces::reserved(&name))
                {
                    continue;
                }
                let Ok(meta) = child.metadata() else {
                    continue;
                };
                let path = child.path();
                if meta.is_dir() || (meta.is_file() && MODELS.contains(&ext(&path).as_str())) {
                    let name = nfc(&name);
                    children.push((name.to_lowercase(), name, path, meta));
                }
            }
            // Ambiguous spellings after NFC or case folding cannot be resolved portably.
            children.sort_unstable_by(|a, b| a.0.cmp(&b.0));
            let start = pending.len();
            for group in children.chunk_by(|a, b| a.0 == b.0) {
                let [(_, name, path, meta)] = group else {
                    continue;
                };
                if meta.is_dir() {
                    pending.push((path.clone(), format!("{prefix}{name}/")));
                    continue;
                }
                items.push(json!({
                    "id": format!("{prefix}{name}"),
                    "name": Path::new(name).file_stem().and_then(|stem| stem.to_str()),
                    "type": "local",
                    "size": meta.len(),
                    "url": folder.url(path),
                    "fileVersion": metadata_version(meta),
                }));
            }
            pending[start..].reverse();
        }
        Ok(())
    }

    /// The model of an indexed cache record in a named project, GLB first.
    fn legacy(&self, folder: &Workspace, id: &str) -> Option<PathBuf> {
        if folder.id.is_empty() || folder.direct || !indexed(folder).iter().any(|r| r.0 == id) {
            return None;
        }
        cached(folder, id, &LEGACY)
    }

    fn ping(&self, folder: &Workspace) -> Result<Value> {
        let mut stamp = Sha256::new();
        serde_json::to_writer(&mut stamp, &self.library(folder)?)?;
        for name in ["Adopted.json", "Selection.json"] {
            stamp.update(version(&folder.join(name)).as_bytes());
            stamp.update([0]);
        }
        let stamp = format!("{:x}", stamp.finalize());
        Ok(json!({ "ok": true, "stamp": &stamp[..16] }))
    }

    /// The library row, current SHA-256 and path, if the request still matches the real file.
    fn current(
        &self,
        folder: &Workspace,
        library: &[Value],
        pick: &Value,
        need_digest: bool,
    ) -> Result<Option<(Value, String, PathBuf)>> {
        let id = nfc(pick["id"].as_str().unwrap_or(""));
        let expect = match pick.get("sha256") {
            None => None,
            Some(v) => match v
                .as_str()
                .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            {
                Some(s) => Some(s),
                None => return Ok(None),
            },
        };
        let Some(seen) = pick
            .get("fileVersion")
            .and_then(Value::as_str)
            .filter(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-'))
        else {
            return Ok(None);
        };
        let Some(row) = library
            .iter()
            .find(|a| a["id"] == id.as_str() && a.get("url").is_some())
        else {
            return Ok(None);
        };
        let Some(path) = model_file(folder, id.split('/')).or_else(|| self.legacy(folder, &id))
        else {
            return Ok(None);
        };
        if row["url"].as_str() != Some(folder.url(&path).as_str()) {
            return Ok(None);
        }
        let before = version(&path);
        if before.is_empty()
            || seen != before
            || row["fileVersion"].as_str() != Some(before.as_str())
            || (need_digest && expect.is_none())
        {
            return Ok(None);
        }
        let sha = hash(&path)?;
        if version(&path) != before || expect.is_some_and(|e| !e.eq_ignore_ascii_case(&sha)) {
            return Ok(None);
        }
        Ok(Some((row.clone(), sha, path)))
    }

    fn select(&self, folder: &Workspace, input: &Value) -> Result<Value> {
        let picks = match input.as_array() {
            Some(picks) if picks.len() == 2 => picks,
            _ => return Err(refuse("比較するモデルを2つ選んでください。")),
        };
        let library = self.library(folder)?;
        let mut out = Map::new();
        let mut checked = Vec::new();
        for (side, pick) in ["A", "B"].into_iter().zip(picks) {
            let Some((mut row, sha, path)) = self.current(folder, &library, pick, true)? else {
                return Ok(json!(false));
            };
            checked.push((path, row["fileVersion"].clone()));
            row["sha256"] = json!(sha);
            out.insert(side.to_owned(), row);
        }
        if checked
            .iter()
            .any(|(path, seen)| seen.as_str() != Some(version(path).as_str()))
        {
            return Ok(json!(false));
        }
        write_json(&folder.join("Selection.json"), &Value::Object(out))?;
        Ok(json!(true))
    }

    fn adopt(&self, folder: &Workspace, input: &Value) -> Result<Value> {
        let library = self.library(folder)?;
        let id = nfc(input["id"].as_str().unwrap_or(""));
        let Some(item) = library.iter().find(|a| a["id"] == id.as_str()) else {
            return Ok(json!(false));
        };
        let key = item["slot"].as_str().unwrap_or_default().to_owned();
        let target = folder.join("Adopted.json");
        let mut saved = load(&target, ADOPTED)?;
        let current = match saved.get(&key) {
            None => Value::Null,
            Some(e) if valid_adoption(e) => e["id"].clone(),
            // A damaged record may still be recoverable; never overwrite or drop it.
            Some(_) => return Ok(json!(false)),
        };
        let expected = match input.get("expected") {
            Some(e @ (Value::Null | Value::String(_))) => e,
            _ => return Ok(json!(false)),
        };
        if current != *expected {
            return Ok(json!(false));
        }
        match input["action"].as_str() {
            Some("remove") if item["adopted"] == true => {
                saved.remove(&key);
            }
            Some("adopt") => {
                let Some((_, sha, path)) = self.current(folder, &library, input, false)? else {
                    return Ok(json!(false));
                };
                let name = item["name"].as_str().unwrap_or_default();
                let title = input["title"]
                    .as_str()
                    .filter(|t| !t.is_empty())
                    .unwrap_or(name);
                let file = urlencoding::decode(&folder.url(&path))?.into_owned();
                saved.insert(
                    key,
                    json!({
                        "id": item["id"],
                        "name": name,
                        "displayName": title.chars().take(200).collect::<String>(),
                        "type": item["type"],
                        "part": item.get("part").cloned().unwrap_or(Value::Null),
                        "variant": item.get("variant").cloned().unwrap_or(json!(1)),
                        "file": file,
                        "sha256": sha,
                        "adoptedAt": now()?,
                    }),
                );
            }
            _ => return Ok(json!(false)),
        }
        write_json(&target, &Value::Object(saved))?;
        Ok(json!(true))
    }

    fn linked(&self, folder: &Workspace, model: &str) -> Result<Option<String>> {
        if model.is_empty() {
            return Ok(None);
        }
        let id = nfc(model);
        // A case-insensitive filesystem may also resolve another spelling.
        // A reference key must exactly match the ID displayed in the library.
        let models = folder.models();
        let local = model_file(folder, id.split('/'))
            .and_then(|path| real(&path).ok())
            .is_some_and(|path| {
                path.strip_prefix(&models).is_ok_and(|rel| {
                    rel.iter()
                        .map(|c| nfc(&c.to_string_lossy()))
                        .eq(id.split('/'))
                })
            });
        if !local && self.legacy(folder, &id).is_none() {
            return Err(refuse("設定画に対応するモデルが見つかりません。"));
        }
        Ok(Some(id))
    }

    /// Validates the request and reserves a private staging folder. Call with the store gate held.
    pub fn stage(&self, key: &str, filename: &str, model: &str, len: u64) -> Result<Staged> {
        self.stage_view(key, filename, model, "front", len)
    }

    pub fn stage_view(
        &self,
        key: &str,
        filename: &str,
        model: &str,
        view: &str,
        len: u64,
    ) -> Result<Staged> {
        self.require_write()?;
        let view = view_key(view)?;
        let folder = self.resolve(key)?;
        let name = nfc(filename);
        if !valid_name(&name, 180) || len == 0 {
            return Err(refuse("ファイル名と作業フォルダを確認してください。"));
        }
        let kind = ext(Path::new(&name));
        let allowed: &[&str] = if model.is_empty() { &MODELS } else { &IMAGES };
        if !allowed.contains(&kind.as_str()) {
            return Err(refuse("対応していないファイル形式です。"));
        }
        self.linked(&folder, model)?;
        let dir = tempfile::Builder::new()
            .prefix("import")
            .tempdir_in(folder.join("cache"))?;
        let tmp = dir.path().join("import.tmp");
        Ok(Staged {
            _dir: dir,
            tmp,
            folder,
            key: key.to_owned(),
            name,
            kind,
            model: model.to_owned(),
            view,
            len,
        })
    }

    /// Publishes a fully received upload. Call with the store gate held.
    pub fn finish(&self, staged: Staged) -> Result<Value> {
        self.require_write()?;
        let folder = self.resolve(&staged.key)?;
        let complete = fs::symlink_metadata(&staged.tmp)
            .map(|m| m.is_file() && m.len() == staged.len)
            .unwrap_or(false);
        if folder != staged.folder || !complete {
            return Err(refuse(
                "取り込み中に作業フォルダが変更されました。もう一度取り込んでください。",
            ));
        }
        let saved = if let Some(model) = self.linked(&folder, &staged.model)? {
            // Read the latest index under the store gate, after the upload.
            // Concurrent uploads for other angles must not overwrite one another.
            let mut links = ReferenceLinks::read(&folder, model)?;
            let name = publish(&staged.tmp, &folder.join("References"), &staged.name)?;
            links.views.insert(staged.view.to_owned(), json!(name));
            links.save(&folder)?;
            name
        } else {
            publish(&staged.tmp, &folder.models(), &staged.name)?
        };
        Ok(json!({ "name": saved }))
    }
}

/// An upload being received into a private folder under the project's cache.
/// Dropping it without publishing removes the partial data.
pub struct Staged {
    _dir: tempfile::TempDir,
    tmp: PathBuf,
    folder: Workspace,
    key: String,
    name: String,
    kind: String,
    model: String,
    view: &'static str,
    len: u64,
}

impl Staged {
    /// Streams the body into the staging file. Must not hold the store gate.
    pub fn fill(&self, body: &mut dyn Read) -> Result<()> {
        {
            let mut out = fs::File::create_new(&self.tmp)?;
            let mut buf = vec![0u8; 1024 * 1024];
            let mut left = self.len;
            while left > 0 {
                let want = left.min(buf.len() as u64) as usize;
                let n = match body.read(&mut buf[..want]) {
                    Err(e) if e.kind() == ErrorKind::Interrupted => continue,
                    Ok(0) | Err(_) => return Err(refuse("読み込みが途中で中断されました。")),
                    Ok(n) => n,
                };
                out.write_all(&buf[..n])?;
                left -= n as u64;
            }
            out.sync_all()?;
        }
        let mut head = Vec::with_capacity(128);
        fs::File::open(&self.tmp)?
            .take(128)
            .read_to_end(&mut head)?;
        let stored = fs::metadata(&self.tmp)?.len();
        let container = ["glb", "vrm"].contains(&self.kind.as_str());
        if !check_format(&self.kind, &head) || (container && !glb_ok(&head, stored)) {
            return Err(refuse("拡張子とファイルの内容を確認してください。"));
        }
        Ok(())
    }
}

fn is_id(key: &str) -> bool {
    key.len() == 32 && key.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn valid_name(name: &str, limit: usize) -> bool {
    let count = name.chars().count();
    if count == 0
        || count > limit
        || name.len() > 240
        || name != name.trim()
        || name.ends_with('.')
        || name.chars().any(|c| c < ' ' || "<>:\"/\\|?*".contains(c))
    {
        return false;
    }
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_uppercase();
    let numbered = (stem.starts_with("COM") || stem.starts_with("LPT"))
        && stem.chars().count() == 4
        && stem
            .chars()
            .nth(3)
            .is_some_and(|c| c.is_ascii_digit() || "¹²³".contains(c));
    !numbered
        && !matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        )
}

fn nfc(s: &str) -> String {
    s.nfc().collect()
}

fn fold(s: &str) -> String {
    nfc(s).to_lowercase()
}

fn ext(path: &Path) -> String {
    path.extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

fn now() -> Result<String> {
    Ok(time::OffsetDateTime::now_utc().format(&time::format_description::well_known::Rfc3339)?)
}

fn real(path: &Path) -> Result<PathBuf> {
    let p = fs::canonicalize(path)?;
    #[cfg(windows)]
    {
        if let Some(s) = p.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
            if s.as_bytes().get(1) == Some(&b':') {
                return Ok(PathBuf::from(s));
            }
            if let Some(unc) = s.strip_prefix(r"UNC\") {
                return Ok(PathBuf::from(format!(r"\\{unc}")));
            }
        }
    }
    Ok(p)
}

/// Fails closed on links and junctions as well as missing folders.
fn directory(path: &Path) -> Result<PathBuf> {
    // APFS/HFS may report a decomposed spelling; accept it only when no ancestor is a link.
    let same = |r: PathBuf| {
        r == path
            || (nfc(&r.to_string_lossy()) == nfc(&path.to_string_lossy())
                && path.ancestors().all(|a| {
                    a.as_os_str().is_empty()
                        || fs::symlink_metadata(a).is_ok_and(|m| !m.file_type().is_symlink())
                }))
    };
    let ok = fs::symlink_metadata(path).is_ok_and(|m| m.is_dir()) && real(path).is_ok_and(same);
    if ok {
        Ok(path.to_path_buf())
    } else {
        Err(refuse(MISSING))
    }
}

fn ensure_dir(path: &Path) -> Result<()> {
    match fs::create_dir(path) {
        Err(e) if e.kind() != ErrorKind::AlreadyExists => Err(e.into()),
        _ => directory(path).map(drop),
    }
}

fn regular(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_file())
}

/// A direct child by name, accepting composed or decomposed Unicode spellings.
fn entry(dir: &Path, name: &str) -> Option<PathBuf> {
    if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\', ':', '\0']) {
        return None;
    }
    let exact = dir.join(name);
    if fs::symlink_metadata(&exact).is_ok() {
        return Some(exact);
    }
    let want = nfc(name);
    fs::read_dir(dir)
        .ok()?
        .flatten()
        .map(|e| e.path())
        .find(|p| {
            p.file_name()
                .is_some_and(|n| nfc(&n.to_string_lossy()) == want)
        })
}

fn file(dir: &Path, name: &str, exts: &[&str]) -> Option<PathBuf> {
    entry(dir, name).filter(|p| regular(p) && exts.contains(&ext(p).as_str()))
}

/// Resolve each segment independently. Never join a client-supplied path
/// wholesale or follow a link/junction to a folder outside this library.
fn model_file<'a>(
    folder: &Workspace,
    mut path: impl DoubleEndedIterator<Item = &'a str>,
) -> Option<PathBuf> {
    let name = path.next_back()?;
    let mut dir = directory(&folder.models()).ok()?;
    for (i, component) in path.enumerate() {
        if folder.direct && i == 0 && workspaces::reserved(component) {
            return None;
        }
        dir = directory(&entry(&dir, component)?).ok()?;
    }
    file(&dir, name, &MODELS)
}

fn version(path: &Path) -> String {
    let Ok(m) = fs::metadata(path) else {
        return String::new();
    };
    metadata_version(&m)
}

fn metadata_version(m: &fs::Metadata) -> String {
    let ns = m
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());
    #[cfg(unix)]
    let ino = {
        use std::os::unix::fs::MetadataExt;
        m.ino()
    };
    #[cfg(not(unix))]
    let ino = 0u64;
    format!("{ns:x}-{:x}-{ino:x}", m.len())
}

fn hash(path: &Path) -> Result<String> {
    let mut digest = Sha256::new();
    std::io::copy(&mut fs::File::open(path)?, &mut digest)?;
    Ok(format!("{:x}", digest.finalize()))
}

fn write_json(path: &Path, value: &Value) -> Result<()> {
    let dir = path.parent().context("保存先がありません。")?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    serde_json::to_writer_pretty(&mut tmp, value)?;
    tmp.as_file().sync_all()?;
    tmp.persist(path)?;
    Ok(())
}

fn load(path: &Path, message: &str) -> Result<Map<String, Value>> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(Map::new()),
        Ok(m) if m.is_file() => {}
        _ => return Err(refuse(message)),
    }
    let text = fs::read_to_string(path).map_err(|_| refuse(message))?;
    match serde_json::from_str(text.trim_start_matches('\u{feff}')) {
        Ok(Value::Object(m)) => Ok(m),
        _ => Err(refuse(message)),
    }
}

fn references(folder: &Path) -> Result<Map<String, Value>> {
    load(&folder.join("References").join("index.json"), REFS)
}

fn view_key(view: &str) -> Result<&'static str> {
    VIEWS
        .into_iter()
        .find(|key| *key == view)
        .ok_or_else(|| refuse("設定画の方向を確認してください。"))
}

// Only expand the model being edited. A front-only association stays a
// string so older projects need no bulk migration. Never delete an image.
struct ReferenceLinks {
    index: Map<String, Value>,
    model: String,
    views: Map<String, Value>,
}

impl ReferenceLinks {
    fn read(folder: &Path, model: String) -> Result<Self> {
        let mut index = references(folder)?;
        let views = match index.remove(&model) {
            None => Map::new(),
            Some(name @ Value::String(_)) => Map::from_iter([("front".to_owned(), name)]),
            Some(Value::Object(map)) => map,
            Some(_) => return Err(refuse(REFS)),
        };
        if VIEWS
            .iter()
            .any(|view| views.get(*view).is_some_and(|v| !v.is_string()))
        {
            return Err(refuse(REFS));
        }
        Ok(Self {
            index,
            model,
            views,
        })
    }

    fn save(mut self, folder: &Path) -> Result<()> {
        if !self.views.is_empty() {
            let value = if self.views.len() == 1 && self.views.contains_key("front") {
                self.views.remove("front").unwrap()
            } else {
                Value::Object(self.views)
            };
            self.index.insert(self.model, value);
        }
        write_json(
            &folder.join("References/index.json"),
            &Value::Object(self.index),
        )
    }
}

type Record = (String, String, Value, Value);

/// Valid records (id, type, date, version) of a named project's cache/index.json.
/// The index is only read; malformed and duplicated records are skipped.
fn indexed(folder: &Path) -> Vec<Record> {
    let Ok(cache) = directory(&folder.join("cache")) else {
        return Vec::new();
    };
    let index = cache.join("index.json");
    if !regular(&index) {
        return Vec::new();
    }
    let Ok(text) = fs::read_to_string(&index) else {
        return Vec::new();
    };
    let Ok(Value::Array(list)) = serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}'))
    else {
        return Vec::new();
    };
    let mut rows: Vec<Record> = Vec::new();
    for e in &list {
        let (Some(id), Some(kind)) = (e["id"].as_str(), e["type"].as_str()) else {
            continue;
        };
        let safe = !kind.is_empty()
            && kind.len() <= 64
            && kind
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
        if !safe || !canonical(id) {
            continue;
        }
        let meta = |k: &str| {
            e.get(k)
                .filter(|v| v.is_string() || v.is_number())
                .cloned()
                .unwrap_or(Value::Null)
        };
        rows.push((
            id.to_owned(),
            kind.to_owned(),
            meta("date"),
            meta("version"),
        ));
    }
    let mut counts: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for r in &rows {
        *counts.entry(r.0.clone()).or_default() += 1;
    }
    rows.retain(|r| counts.get(&r.0) == Some(&1));
    rows
}

/// Lowercase hyphenated UUID only.
fn canonical(id: &str) -> bool {
    uuid::Uuid::parse_str(id).is_ok_and(|u| u.hyphenated().to_string() == id)
}

/// A regular, non-link `cache/<id>.<ext>`, trying the extensions in order.
fn cached(folder: &Path, id: &str, exts: &[&str]) -> Option<PathBuf> {
    let cache = directory(&folder.join("cache")).ok()?;
    exts.iter()
        .map(|e| cache.join(format!("{id}.{e}")))
        .find(|p| regular(p))
}

fn slot(a: &Value) -> String {
    if let Some(part) = a["part"].as_str().filter(|p| !p.is_empty()) {
        return part.to_owned();
    }
    let id = a["id"].as_str().unwrap_or("");
    for part in ["head", "body"] {
        if let Some(rest) = id
            .strip_prefix(part)
            .and_then(|r| r.strip_prefix("-candidate-"))
        {
            let digits = rest.len() - rest.trim_start_matches(|c: char| c.is_ascii_digit()).len();
            if digits > 0 && rest[digits..].starts_with('-') {
                return part.to_owned();
            }
        }
    }
    format!("model:{id}")
}

/// An adoption record usable by the UI: an object with a non-empty string id
/// and string name and type. Legacy records without sha256 remain valid.
fn valid_adoption(e: &Value) -> bool {
    e.is_object()
        && e["id"].as_str().is_some_and(|s| !s.is_empty())
        && e["name"].is_string()
        && e["type"].is_string()
}

fn annotate(folder: &Path, items: &mut Vec<Value>) -> Result<()> {
    let saved = load(&folder.join("Adopted.json"), ADOPTED)?;
    for (key, entry) in &saved {
        // Corrupt records stay saved but never become UI rows.
        if valid_adoption(entry) && !items.iter().any(|a| a["id"] == entry["id"]) {
            items.push(json!({
                "id": entry["id"],
                "name": entry["name"],
                "type": entry["type"],
                "missing": true,
                "slot": key,
            }));
        }
    }
    for a in items.iter_mut() {
        if a.get("slot").is_none() {
            a["slot"] = json!(slot(a));
        }
        let adopted = a["slot"]
            .as_str()
            .and_then(|k| saved.get(k))
            .filter(|e| valid_adoption(e))
            .is_some_and(|e| e["id"] == a["id"]);
        a["adopted"] = json!(adopted);
        if adopted {
            let sha = a["slot"]
                .as_str()
                .and_then(|k| saved.get(k))
                .and_then(|e| e["sha256"].as_str())
                .filter(|s| {
                    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
                })
                .map(str::to_owned);
            if let Some(sha) = sha {
                a["adoptedSha256"] = json!(sha);
            }
        }
        if adopted && a.get("url").is_none() {
            a["missing"] = json!(true);
        }
    }
    Ok(())
}

fn check_format(kind: &str, h: &[u8]) -> bool {
    match kind {
        "glb" | "vrm" => h.starts_with(b"glTF"),
        "fbx" => {
            let start = h
                .iter()
                .position(|b| !b"\xef\xbb\xbf \t\r\n".contains(b))
                .unwrap_or(h.len());
            let h = &h[start..];
            h.starts_with(b"Kaydara FBX Binary")
                || h.starts_with(b";")
                || h.starts_with(b"FBXHeaderExtension:")
        }
        "png" => h.starts_with(b"\x89PNG\r\n\x1a\n"),
        "jpg" | "jpeg" => h.starts_with(b"\xff\xd8\xff"),
        "webp" => h.starts_with(b"RIFF") && h.get(8..12) == Some(&b"WEBP"[..]),
        _ => false,
    }
}

/// GLB 2.0 whose header length equals the stored stream and whose first chunk is JSON that fits.
fn glb_ok(h: &[u8], len: u64) -> bool {
    let word = |i: usize| {
        h.get(i..i + 4)
            .map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    };
    let (Some(version), Some(total), Some(chunk)) = (word(4), word(8), word(12)) else {
        return false;
    };
    version == 2
        && u64::from(total) == len
        && h.get(16..20) == Some(&b"JSON"[..])
        && chunk > 0
        && chunk.is_multiple_of(4)
        && 20 + u64::from(chunk) <= len
}

/// Reuse identical content. Never overwrite a different, linked or equivalent name.
fn publish(staged: &Path, dir: &Path, name: &str) -> Result<String> {
    let size = fs::metadata(staged)?.len();
    let path = Path::new(name);
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or(name);
    let suffix = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| format!(".{e}"))
        .unwrap_or_default();
    let existing: Vec<(String, PathBuf)> = fs::read_dir(dir)?
        .flatten()
        .map(|e| (fold(&e.file_name().to_string_lossy()), e.path()))
        .collect();
    let mut checksum: Option<String> = None;
    let mut number = 1;
    loop {
        let candidate = if number == 1 {
            name.to_owned()
        } else {
            format!("{stem} ({number}){suffix}")
        };
        number += 1;
        let key = fold(&candidate);
        if let Some((_, found)) = existing.iter().find(|(k, _)| *k == key) {
            if regular(found) && fs::metadata(found)?.len() == size {
                let sum = match &checksum {
                    Some(sum) => sum.clone(),
                    None => checksum.insert(hash(staged)?).clone(),
                };
                if hash(found)? == sum {
                    return Ok(nfc(&found
                        .file_name()
                        .unwrap_or_default()
                        .to_string_lossy()));
                }
            }
            continue;
        }
        let target = dir.join(&candidate);
        match fs::hard_link(staged, &target) {
            Ok(()) => return Ok(candidate),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(_) => {}
        }
        // Volumes without hard links: claim the name first, then copy.
        match fs::File::create_new(&target) {
            Ok(mut out) => {
                let copied = fs::File::open(staged)
                    .and_then(|mut src| std::io::copy(&mut src, &mut out))
                    .and_then(|_| out.sync_all());
                if let Err(e) = copied {
                    drop(out);
                    let _ = fs::remove_file(&target);
                    return Err(e.into());
                }
                return Ok(candidate);
            }
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.into()),
        }
    }
}
