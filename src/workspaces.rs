//! A workspace is resolved once per request. The only entry points that accept
//! an arbitrary directory are the desktop picker's open_at and create_at.
use super::*;
use std::ops::Deref;

const REGISTRY: &str = "ExternalProjects.json";
// Internal projects are discovered by scanning Projects/. Keep the exclusion
// list outside those folders so removing one never mutates any project files.
const REMOVED: &str = "RemovedProjects.json";
const BAD_REMOVED: &str = "一覧から外した作業フォルダの記録を読み込めません。";
const BAD_REGISTRY: &str = "外部の作業フォルダの登録を読み込めません。";
const CONFLICT: &str = "作業フォルダを特定できません。移動や複製がないか確認してください。";
const BAD_MARKER: &str = "Project.json が不正です。元のファイルを確認してください。";

#[derive(PartialEq)]
pub(super) struct Workspace {
    path: PathBuf,
    pub(super) id: String,
    created: String,
    pub(super) external: bool,
    pub(super) direct: bool,
}

impl Deref for Workspace {
    type Target = Path;
    fn deref(&self) -> &Path {
        &self.path
    }
}

impl Workspace {
    pub(super) fn read(path: &Path, external: bool) -> Option<Self> {
        let name = path.file_name()?.to_str()?;
        if !external && !valid_name(&nfc(name), 48) {
            return None;
        }
        let path = directory(path).ok()?;
        let file = path.join("Project.json");
        let meta = fs::symlink_metadata(&file).ok()?;
        if !meta.is_file() || meta.len() > 4096 {
            return None;
        }
        let text = fs::read_to_string(file).ok()?;
        let v: Value = serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()?;
        if v["format"] != FORMAT {
            return None;
        }
        Some(Self {
            path,
            id: v["id"].as_str().filter(|id| is_id(id))?.to_owned(),
            created: v["created"].as_str()?.to_owned(),
            external,
            direct: v.get("direct").map_or(Some(false), Value::as_bool)?,
        })
    }

    fn registration(&self) -> Value {
        json!({"path":self.path,"created":self.created,"direct":self.direct})
    }

    pub(super) fn describe(&self) -> Value {
        let name = if self.id.is_empty() {
            ROOT_NAME.to_owned()
        } else {
            nfc(&self.file_name().unwrap_or_default().to_string_lossy())
        };
        json!({"id":self.id,"name":name,"path":self.display().to_string(),
            "external":self.external,"direct":self.direct})
    }

    pub(super) fn models(&self) -> PathBuf {
        if self.direct {
            self.path.clone()
        } else {
            self.join("Models")
        }
    }

    // Always expose a virtual Models/ route, even if model files are stored
    // next to Project.json. No drive letter or absolute path enters an asset URL.
    pub(super) fn url(&self, path: &Path) -> String {
        let Ok(relative) = path.strip_prefix(&self.path) else {
            return String::new();
        };
        let mut url = if self.external {
            format!("Work/{}/", self.id)
        } else if self.id.is_empty() {
            String::new()
        } else {
            format!(
                "Projects/{}/",
                urlencoding::encode(&nfc(&self
                    .file_name()
                    .unwrap_or_default()
                    .to_string_lossy()))
            )
        };
        if self.direct && MODELS.contains(&ext(path).as_str()) {
            url.push_str("Models/");
        }
        for (i, c) in relative.iter().enumerate() {
            if i > 0 {
                url.push('/');
            }
            url.push_str(&urlencoding::encode(&nfc(&c.to_string_lossy())));
        }
        url
    }

    pub(super) fn review(&self, base: &Path, input: Value) -> Result<Value> {
        if !self.external {
            return crate::notes::review(base, self, input);
        }
        let mut result = crate::notes::review(self, self, input)?;
        let add_prefix = |entry: &mut Value| {
            if let Some(Value::String(path)) = entry.get_mut("path") {
                *path = format!("Work/{}/{path}", self.id);
            }
        };
        if let Value::Array(rows) = &mut result {
            rows.iter_mut().for_each(add_prefix);
        } else {
            add_prefix(&mut result);
        }
        Ok(result)
    }
}

pub(super) fn reserved(name: &str) -> bool {
    ["References", "ReviewNotes", "cache", "Projects", ".git"]
        .iter()
        .any(|s| name.eq_ignore_ascii_case(s))
}

fn exists(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

// Native pickers and temporary folders may use a different drive/path case
// on Windows. Save the actual spelling once. Subsequent access must continue
// to resolve to that exact folder, without following any replacement links.
fn picked(path: &Path) -> Result<PathBuf> {
    if !path.is_absolute() || !fs::symlink_metadata(path).is_ok_and(|m| m.is_dir()) {
        return Err(refuse(MISSING));
    }
    directory(&real(path)?)
}

impl Store {
    pub(super) fn root(&self) -> Workspace {
        Workspace {
            path: self.base.clone(),
            id: String::new(),
            created: String::new(),
            direct: false,
            external: false,
        }
    }

    fn internal(&self) -> Result<Vec<Workspace>> {
        let root = self.base.join("Projects");
        if !exists(&root)? {
            return Ok(Vec::new());
        }
        let mut out = Vec::new();
        for item in fs::read_dir(directory(&root)?)? {
            if let Some(work) = Workspace::read(&item?.path(), false) {
                out.push(work)
            }
        }
        Ok(out)
    }

    fn registrations(&self) -> Result<Map<String, Value>> {
        let entries = load(&self.base.join(REGISTRY), BAD_REGISTRY)?;
        for (id, entry) in &entries {
            if !is_id(id)
                || !entry["path"]
                    .as_str()
                    .is_some_and(|s| Path::new(s).is_absolute())
                || !entry["created"].is_string()
                || !entry["direct"].is_boolean()
            {
                return Err(refuse(BAD_REGISTRY));
            }
        }
        Ok(entries)
    }

    fn external(&self, key: &str, entry: &Value) -> Option<Workspace> {
        let path = Path::new(entry["path"].as_str()?);
        if !self.check_location(path).ok()? {
            return None;
        }
        let work = Workspace::read(path, true)?;
        (work.id == key && work.registration() == *entry).then_some(work)
    }

    fn removed(&self) -> Result<Map<String, Value>> {
        let entries = load(&self.base.join(REMOVED), BAD_REMOVED)?;
        if entries
            .iter()
            .any(|(id, value)| !is_id(id) || value.as_bool() != Some(true))
        {
            return Err(refuse(BAD_REMOVED));
        }
        Ok(entries)
    }

    pub(super) fn ensure_listed(&self, key: &str) -> Result<()> {
        if self.removed()?.contains_key(key) {
            return Err(refuse(
                "一覧から外した作業です。作業フォルダ一覧から戻してください。",
            ));
        }
        Ok(())
    }

    pub(super) fn set_listed(&self, key: &str, restore: bool) -> Result<Value> {
        if !is_id(key) {
            return Err(refuse("標準ライブラリや不明な作業は変更できません。"));
        }
        let mut entries = self.registrations()?;
        let count = self.internal()?.iter().filter(|w| w.id == key).count();
        match (count, entries.contains_key(key)) {
            (0, true) if !restore => {
                // Do not touch the external folder. Even an offline drive can
                // be forgotten. The native picker must authorize it again.
                entries.remove(key);
                write_json(&self.base.join(REGISTRY), &Value::Object(entries))?;
            }
            (1, false) => {
                let mut removed = self.removed()?;
                if restore != removed.contains_key(key) {
                    return Err(refuse("作業一覧が変わりました。開き直してください。"));
                }
                if restore {
                    removed.remove(key);
                } else {
                    removed.insert(key.to_owned(), Value::Bool(true));
                }
                write_json(&self.base.join(REMOVED), &Value::Object(removed))?;
            }
            _ => return Err(refuse(CONFLICT)),
        }
        Ok(Value::Bool(true))
    }

    pub(super) fn list_workspaces(&self, manage: bool) -> Result<Value> {
        let mut listed = self.internal()?;
        let removed = self.removed()?;
        let mut extra = Vec::new();
        listed.retain(|work| {
            if !removed.contains_key(&work.id) {
                return true;
            }
            if manage {
                let mut row = work.describe();
                row["removed"] = Value::Bool(true);
                extra.push(row);
            }
            false
        });
        let entries = self.registrations()?;
        for (id, entry) in &entries {
            if let Some(work) = self.external(id, entry) {
                listed.push(work);
            } else if manage {
                let path = Path::new(entry["path"].as_str().unwrap_or_default());
                extra.push(
                    json!({"id":id, "name":path.file_name().unwrap_or_default().to_string_lossy(),
                    "path":entry["path"],"external":true,"unavailable":true}),
                );
            }
        }
        listed.sort_by(|a, b| b.created.cmp(&a.created));
        let mut out = vec![self.root().describe()];
        out.extend(listed.iter().map(Workspace::describe));
        out.extend(extra);
        Ok(Value::Array(out))
    }

    pub(super) fn resolve(&self, key: &str) -> Result<Workspace> {
        let folder = if key.is_empty() {
            self.root()
        } else {
            if !is_id(key) {
                return Err(refuse("作業フォルダの識別子が不正です。"));
            }
            let mut matches = self.internal()?.into_iter().filter(|w| w.id == key);
            let first = matches.next();
            // Reserve an external ID even while its drive is disconnected.
            // A copied marker in Projects must never take over that ID.
            match (first, matches.next(), self.registrations()?.get(key)) {
                (Some(work), None, None) => {
                    self.ensure_listed(key)?;
                    work
                }
                (None, None, Some(entry)) => {
                    self.external(key, entry).ok_or_else(|| refuse(CONFLICT))?
                }
                _ => return Err(refuse(CONFLICT)),
            }
        };
        for sub in FOLDERS {
            let path = folder.join(sub);
            if (folder.direct && sub == "Models")
                || (self.readonly && sub != "Models" && !exists(&path)?)
            {
                continue;
            }
            directory(&path)?;
        }
        Ok(folder)
    }

    /// True for a picker location tracked in the external registry.
    fn check_location(&self, path: &Path) -> Result<bool> {
        let projects = self.base.join("Projects");
        if path.parent() == Some(projects.as_path()) {
            return Ok(false);
        }
        if path.file_name().is_none()
            || self.base.starts_with(path)
            || path.starts_with(projects)
            || FOLDERS
                .iter()
                .any(|sub| path.starts_with(self.base.join(sub)))
        {
            return Err(refuse("データ管理用のフォルダ以外を選んでください。"));
        }
        Ok(true)
    }

    pub fn create_at(&self, parent: &Path, name: &str) -> Result<Value> {
        self.require_write()?;
        let name = nfc(name);
        if fold(&name) == fold(ROOT_NAME) {
            return Err(refuse(
                "「標準ライブラリ」は既存の作業に使われています。別の名前を指定してください。",
            ));
        }
        if !valid_name(&name, 48) {
            return Err(refuse("フォルダ名は48文字以内で、記号 \\ / : * ? \" < > | や末尾のピリオドを避けてください。"));
        }
        let parent = picked(parent)?;
        let path = parent.join(&name);
        self.check_location(&path)?;
        for child in fs::read_dir(&parent)? {
            if fold(&child?.file_name().to_string_lossy()) == fold(&name) {
                return Err(refuse(TAKEN));
            }
        }
        match fs::create_dir(&path) {
            Err(e) if e.kind() == ErrorKind::AlreadyExists => return Err(refuse(TAKEN)),
            Err(e) => return Err(e.into()),
            Ok(()) => {}
        }
        let result = self.open_at(&path, false);
        if result.is_err() {
            let _ = fs::remove_dir(&path);
        }
        result
    }

    pub fn open_at(&self, folder: &Path, direct: bool) -> Result<Value> {
        self.require_write()?;
        let path = picked(folder)?;
        if path == self.base {
            return Ok(self.root().describe());
        }
        let external = self.check_location(&path)?;
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .context("フォルダ名を確認してください。")?;
        if !external && !valid_name(&nfc(name), 48) {
            return Err(refuse("作業名を確認してください。"));
        }
        let marker = path.join("Project.json");
        let existing = exists(&marker)?;
        let work = if existing {
            Workspace::read(&path, external).ok_or_else(|| refuse(BAD_MARKER))?
        } else {
            let direct = direct && !exists(&path.join("Models"))?;
            Workspace {
                path,
                id: uuid::Uuid::new_v4().simple().to_string(),
                created: now()?,
                direct,
                external,
            }
        };
        let mut entries = self.registrations()?;
        let registration = work.registration();
        if self
            .internal()?
            .iter()
            .any(|other| other.id == work.id && other.path != work.path)
            || entries.iter().any(|(id, v)| {
                let same_path = v["path"] == registration["path"];
                (same_path || id == &work.id) && (!external || id != &work.id || v != &registration)
            })
        {
            return Err(refuse(CONFLICT));
        }
        // Check existing metadata and all folders before creating any new files.
        let mut missing = Vec::new();
        for sub in FOLDERS {
            if sub == "Models" && work.direct {
                continue;
            }
            let dir = work.join(sub);
            if exists(&dir)? {
                directory(&dir)?;
            } else {
                missing.push(dir);
            }
        }
        references(&work)?;
        load(&work.join("Adopted.json"), ADOPTED)?;
        load(
            &work.join("Selection.json"),
            "比較の記録を読み込めませんでした。",
        )?;
        let mut created = Vec::new();
        let mut new_marker = false;
        let result = (|| -> Result<()> {
            for dir in missing {
                fs::create_dir(&dir)?;
                created.push(dir);
            }
            if !existing {
                let meta = json!({"format":FORMAT,"id":work.id,"created":work.created,"direct":work.direct});
                let mut tmp = tempfile::NamedTempFile::new_in(&work.path)?;
                serde_json::to_writer_pretty(&mut tmp, &meta)?;
                tmp.as_file().sync_all()?;
                tmp.persist_noclobber(&marker)?;
                new_marker = true;
            }
            if external && !entries.contains_key(&work.id) {
                entries.insert(work.id.clone(), registration);
                write_json(&self.base.join(REGISTRY), &Value::Object(entries))?;
            } else if !external && existing {
                let mut removed = self.removed()?;
                if removed.remove(&work.id).is_some() {
                    write_json(&self.base.join(REMOVED), &Value::Object(removed))?;
                }
            }
            Ok(())
        })();
        if let Err(error) = result {
            if new_marker && Workspace::read(&work, external).as_ref() == Some(&work) {
                let _ = fs::remove_file(marker);
            }
            for dir in created {
                let _ = fs::remove_dir(dir);
            }
            return Err(error);
        }
        Ok(work.describe())
    }
}
