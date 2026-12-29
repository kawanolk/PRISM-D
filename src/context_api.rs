//! Read-only AI data. Requests identify a project, library item or saved
//! review, never a filesystem path. No viewer is required for these calls.
use super::{directory, file, nfc, references, regular, view_key, Store, Workspace, IMAGES};
use anyhow::{bail, ensure, Context, Result};
use base64::Engine;
use serde_json::{json, Value};
use std::{fs, io::Read, path::Path};

fn bounded(path: &Path, limit: u64) -> Result<Vec<u8>> {
    ensure!(regular(path), "指定されたファイルが見つかりません。");
    let mut buf = Vec::new();
    fs::File::open(path)?
        .take(limit + 1)
        .read_to_end(&mut buf)?;
    ensure!(
        buf.len() as u64 <= limit,
        "ファイルが大きすぎます。画像を除外して取得してください。"
    );
    Ok(buf)
}

fn picture(path: &Path) -> Result<Value> {
    let bytes = bounded(path, 5 * 1024 * 1024)?;
    let mime = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        "image/jpeg"
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        "image/webp"
    } else {
        bail!("対応していない画像です。")
    };
    Ok(json!({"mimeType":mime,"data":base64::engine::general_purpose::STANDARD.encode(bytes)}))
}

fn reviews(folder: &Workspace, input: &Value, edges: bool) -> Result<Value> {
    let root = folder.join("ReviewNotes");
    let requested = input
        .get("id")
        .map(|v| v.as_str().context("赤ペンの ID が不正です。"))
        .transpose()?;
    if let Some(id) = requested {
        ensure!(crate::notes::is_note_id(id), "赤ペンの ID が不正です。");
    }
    let mut ids = Vec::new();
    if root.exists() {
        for entry in fs::read_dir(directory(&root)?)?.flatten() {
            let Some(id) = entry.file_name().into_string().ok() else {
                continue;
            };
            if crate::notes::is_note_id(&id) && requested.is_none_or(|v| v == id) {
                ids.push(id);
            }
        }
    }
    ids.sort_unstable_by(|a, b| b.cmp(a));
    let offset = input["offset"].as_u64().unwrap_or(0) as usize;
    let limit = input["limit"].as_u64().unwrap_or(20).clamp(1, 100) as usize;
    let mut count = 0;
    let mut rows = Vec::new();
    for id in ids {
        let Ok(dir) = directory(&root.join(&id)) else {
            continue;
        };
        let path = dir.join("Note.json");
        if !regular(&path) || !regular(&dir.join("Review.png")) {
            continue;
        }
        let read = || -> Result<Value> { Ok(serde_json::from_slice(&bounded(&path, 8 << 20)?)?) };
        let mut note = match read() {
            Ok(note) if note["marks"].is_array() && note["panels"].is_array() => note,
            _ if requested.is_none() => continue,
            _ => bail!("この赤ペンの記録を読み込めません。"),
        };
        if let Some(model) = input["modelId"].as_str() {
            if !note["panels"]
                .as_array()
                .unwrap()
                .iter()
                .any(|p| p["id"] == model)
            {
                continue;
            }
        }
        if edges {
            let panels = note["panels"].clone();
            note["marks"].as_array_mut().unwrap().retain(|mark| {
                mark["edge"].is_object()
                    && input["modelId"].as_str().is_none_or(|model| {
                        panels
                            .as_array()
                            .unwrap()
                            .iter()
                            .any(|p| p["id"] == model && p["letter"] == mark["anchor"]["panel"])
                    })
            });
            if requested.is_none() && note["marks"].as_array().unwrap().is_empty() {
                continue;
            }
        }
        if requested.is_some() || edges {
            note["id"] = json!(id);
            if input["includeImage"] == true {
                note["preview"] = picture(&dir.join("Review.png"))?
            }
            return Ok(note);
        }
        if count >= offset && rows.len() < limit {
            let models:Vec<_>=note["panels"].as_array().unwrap().iter().map(|p|
                json!({"slot":p["letter"],"id":p["id"],"name":p["name"],"sha256":p["sha256"]})).collect();
            let marks = note["marks"].as_array().unwrap();
            rows.push(json!({"id":id,"created":note["created"],"comment":note["comment"],
                 "models":models,"marks":marks.len(),"edges":marks.iter().filter(|m|m["edge"].is_object()).count()}));
        }
        count += 1;
    }
    ensure!(requested.is_none(), "指定した赤ペンが見つかりません。");
    if edges {
        return Ok(json!({"id":null,"marks":[],"panels":[]}));
    }
    Ok(
        json!({"total":count,"offset":offset,"hasMore":offset.saturating_add(rows.len())<count,"annotations":rows}),
    )
}

impl Store {
    pub fn bridge_root(&self, key: &str) -> Result<(std::path::PathBuf, bool)> {
        let folder = self.resolve(key)?;
        Ok((folder.to_path_buf(), folder.direct))
    }
    pub fn ai_context(&self, key: &str, method: &str, input: &Value) -> Result<Value> {
        let folder = self.resolve(key)?;
        match method {
            "getAnnotations" | "getSelectedEdges" => {
                reviews(&folder, input, method == "getSelectedEdges")
            }
            "getTags" => {
                let rows = self.library(&folder)?;
                let id = input["id"].as_str();
                let mut tags = std::collections::BTreeMap::<String, usize>::new();
                for row in rows {
                    if row["url"].is_null() {
                        continue;
                    }
                    let values = row["tags"]
                        .as_array()
                        .map(Vec::as_slice)
                        .unwrap_or_default();
                    if id.is_some_and(|key| row["id"] == key) {
                        return Ok(json!({"id":row["id"],"tags":values}));
                    }
                    for tag in values.iter().filter_map(Value::as_str) {
                        *tags.entry(tag.to_string()).or_default() += 1
                    }
                }
                ensure!(id.is_none(), "モデル ID が見つかりません。");
                Ok(json!({"counts":tags}))
            }
            "getReference" => {
                let id = nfc(input["id"]
                    .as_str()
                    .context("モデル ID を指定してください。")?);
                let view = view_key(input["view"].as_str().unwrap_or("front"))?;
                let row = self
                    .library(&folder)?
                    .into_iter()
                    .find(|r| r["id"] == id && r["url"].is_string())
                    .context("モデル ID が見つかりません。")?;
                let mut result = json!({"id":id,"view":view,"references":row["references"]});
                if input["includeImage"] == true {
                    let name = result["references"][view]["name"]
                        .as_str()
                        .context("この方向には設定画がありません。")?;
                    let map = references(&folder)?;
                    let mapping = map.get(&id).context("設定画が更新されました。")?;
                    ensure!(
                        mapping[view] == name || (view == "front" && mapping == name),
                        "設定画が更新されました。"
                    );
                    let dir = directory(&folder.join("References"))?;
                    let path = file(&dir, name, &IMAGES).context("設定画が見つかりません。")?;
                    result["preview"] = picture(&path)?;
                }
                Ok(result)
            }
            _ => bail!("未対応の操作です。"),
        }
    }
}
