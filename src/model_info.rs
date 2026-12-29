//! Header-only model queries. Never resolve URIs or load a binary buffer.
use super::{check_format, ext, glb_ok, metadata_version, model_file, nfc, version, Store, MODELS};
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs::File;
use std::io::Read;

const MAX_JSON: usize = 8 * 1024 * 1024;
const MAX_NAMES: usize = 256;
const MAX_NAME_CHARS: usize = 128;
const INVALID: &str = "GLB のモデル情報が不正です。";
const MISSING: &str = "指定された ID のモデルはライブラリにありません。";
const CHANGED: &str = "モデルが変更されました。もう一度取得してください。";

impl Store {
    pub fn ai_models(&self, key: &str) -> Result<Value> {
        let rows = self.library(&self.resolve(key)?)?;
        Ok(Value::Array(rows.iter().filter_map(summary).collect()))
    }

    pub fn ai_model_info(&self, key: &str, id: &str) -> Result<Value> {
        let folder = self.resolve(key)?;
        let id = nfc(id);
        let row = self
            .library(&folder)?
            .into_iter()
            .find(|row| row["id"] == id && row["url"].is_string())
            .context(MISSING)?;
        let mut info = summary(&row).context(MISSING)?;
        // Look up an existing, unambiguous library ID before resolving each
        // component. Do not accept arbitrary paths, URLs or cached filenames.
        let path = model_file(&folder, id.split('/'))
            .or_else(|| self.legacy(&folder, &id))
            .context(MISSING)?;
        ensure!(row["url"] == folder.url(&path), MISSING);
        let mut file = File::open(&path)?;
        let meta = file.metadata()?;
        let seen = metadata_version(&meta);
        ensure!(meta.is_file() && row["fileVersion"] == seen, CHANGED);
        info["metadataOnly"] = json!(true);
        if ext(&path) == "fbx" {
            fbx(&mut file, &mut info)?;
        } else {
            glb(&mut file, meta.len(), &mut info)?;
        }
        ensure!(version(&path) == seen, CHANGED);
        Ok(info)
    }
}

fn summary(row: &Value) -> Option<Value> {
    let format = row["url"]
        .as_str()?
        .rsplit_once('.')?
        .1
        .to_ascii_lowercase();
    if !MODELS.contains(&format.as_str()) {
        return None;
    }
    let mut summary = json!({
        "id": row["id"], "name": row["name"], "type": row["type"],
        "size": row["size"], "format": format.to_ascii_uppercase()
    });
    if let Some(tags) = row.get("tags") {
        summary["tags"] = tags.clone();
    }
    if let Some(views) = row["references"]
        .as_object()
        .filter(|refs| !refs.is_empty())
    {
        summary["views"] = json!(views.keys().collect::<Vec<_>>());
    }
    Some(summary)
}

fn fbx(file: &mut File, info: &mut Value) -> Result<()> {
    let mut bytes = Vec::new();
    file.take(4096).read_to_end(&mut bytes)?;
    ensure!(
        check_format("fbx", &bytes),
        "FBX のヘッダーを確認できません。"
    );
    let binary = bytes.starts_with(b"Kaydara FBX Binary  \0\x1a\0");
    let version = if binary {
        Some(u32::from_le_bytes(
            bytes
                .get(23..27)
                .context("FBX のヘッダーが途中で切れています。")?
                .try_into()?,
        ))
    } else {
        let header = String::from_utf8_lossy(&bytes);
        header
            .split_once("FBXVersion:")
            .and_then(|(_, s)| s.split_whitespace().next()?.parse().ok())
    };
    info["encoding"] = json!(if binary { "binary" } else { "ascii" });
    info["version"] = json!(version);
    info["limitations"] = json!([
        "FBX は先頭 4 KiB の形式情報のみを取得します。メッシュや材質の集計には対応していません。"
    ]);
    Ok(())
}

fn array<'a>(object: &'a Value, key: &str) -> Result<&'a [Value]> {
    match object.get(key) {
        None => Ok(&[]),
        Some(Value::Array(values)) => Ok(values),
        _ => bail!(INVALID),
    }
}

fn accessor_count(accessors: &[Value], index: &Value) -> Result<u64> {
    let index = usize::try_from(index.as_u64().context(INVALID)?)?;
    accessors
        .get(index)
        .and_then(|a| a["count"].as_u64())
        .filter(|n| *n > 0 && *n <= u32::MAX as u64)
        .context(INVALID)
}

// Preserve the source index for unnamed entries. Some exporters put complete
// file paths in a name field; expose only the final component in that case.
fn names(items: &[Value]) -> Value {
    let names: Vec<_> = items
        .iter()
        .take(MAX_NAMES)
        .map(|entry| {
            entry["name"].as_str().map(|name| {
                let label =
                    if name.starts_with(['/', '\\']) || name.contains(":/") || name.contains(":\\")
                    {
                        name.rsplit(['/', '\\']).next().unwrap_or("")
                    } else {
                        name
                    };
                label
                    .chars()
                    .filter(|c| !c.is_control())
                    .take(MAX_NAME_CHARS)
                    .collect::<String>()
            })
        })
        .collect();
    json!(names)
}

fn glb(file: &mut File, length: u64, info: &mut Value) -> Result<()> {
    let mut header = [0; 20];
    file.read_exact(&mut header).context(INVALID)?;
    ensure!(
        check_format("glb", &header) && glb_ok(&header, length),
        INVALID
    );
    let size = u32::from_le_bytes(header[12..16].try_into()?) as usize;
    ensure!(
        size <= MAX_JSON,
        "GLB の JSON チャンクが上限の 8 MiB を超えています。"
    );
    let mut bytes = vec![0; size];
    file.read_exact(&mut bytes).context(INVALID)?;
    let doc: Value = serde_json::from_slice(&bytes).context(INVALID)?;
    drop(bytes);
    ensure!(doc["asset"]["version"] == "2.0", INVALID);

    let accessors = array(&doc, "accessors")?;
    let meshes = array(&doc, "meshes")?;
    let materials = array(&doc, "materials")?;
    let animations = array(&doc, "animations")?;
    let skins = array(&doc, "skins")?;
    let mut joints = HashSet::new();
    for skin in skins {
        for joint in array(skin, "joints")? {
            joints.insert(joint.as_u64().context(INVALID)?);
        }
    }
    let mut primitives = 0;
    let mut vertices = 0u64;
    let mut triangles = 0u64;
    for mesh in meshes {
        for primitive in array(mesh, "primitives")? {
            primitives += 1;
            let positions = accessor_count(accessors, &primitive["attributes"]["POSITION"])?;
            vertices += positions;
            let elements = match primitive.get("indices") {
                Some(indices) => accessor_count(accessors, indices)?,
                None => positions,
            };
            let mode = match primitive.get("mode") {
                Some(mode) => mode.as_u64().context(INVALID)?,
                None => 4,
            };
            triangles += match mode {
                0..=3 => 0, // Points and lines
                4 => elements / 3,
                5 | 6 => elements.saturating_sub(2), // Strip or fan
                _ => bail!(INVALID),
            };
        }
    }
    info["meshes"] = json!(meshes.len());
    info["meshNames"] = names(meshes);
    info["primitives"] = json!(primitives);
    info["vertices"] = json!(vertices);
    info["triangles"] = json!(triangles);
    info["nodes"] = json!(array(&doc, "nodes")?.len());
    info["materials"] = json!(materials.len());
    info["materialNames"] = names(materials);
    info["textures"] = json!(array(&doc, "textures")?.len());
    info["images"] = json!(array(&doc, "images")?.len());
    info["skins"] = json!(skins.len());
    info["bones"] = json!(joints.len());
    info["animations"] = json!(animations.len());
    info["animationNames"] = names(animations);
    info["limitations"] = json!([
        "JSON の全メッシュ定義を集計します。頂点はプリミティブごとに数え、インスタンス数や表示状態は反映しません。",
        "ボーンはスキンが参照するジョイントの重複を除いた数です。バイナリや画像の内容は検証しません。",
        "名称は各一覧の先頭 256 件、各 128 文字までです。"
    ]);
    if let Some(version) = ["VRMC_vrm", "VRM"]
        .iter()
        .find_map(|key| doc["extensions"][key]["specVersion"].as_str())
        .filter(|s| s.len() <= 16 && s.bytes().all(|c| c.is_ascii_digit() || c == b'.'))
    {
        info["vrmVersion"] = json!(version);
    }
    Ok(())
}
