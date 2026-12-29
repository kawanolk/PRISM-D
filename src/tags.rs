//! Project-local model labels. Keys are library IDs, never paths to write.
use super::{load, nfc, refuse, write_json, Store, Workspace};
use anyhow::Result;
use serde_json::{json, Value};

const TAGS: &str = "PrismTags.json";
const BAD: &str = "タグの保存ファイルを読み込めません。PrismTags.json を確認してください。";

fn labels(value: &Value) -> Option<Vec<String>> {
    let values = value.as_array()?;
    if values.len() > 16 {
        return None;
    }
    let mut tags = Vec::new();
    for v in values {
        let name = nfc(v.as_str()?.trim());
        if name.is_empty()
            || name.chars().count() > 36
            || name
                .chars()
                .any(|c| c.is_control() || matches!(c, ',' | '、' | '，'))
        {
            return None;
        }
        if !tags.contains(&name) {
            tags.push(name);
        }
    }
    Some(tags)
}

pub(super) fn decorate(folder: &Workspace, items: &mut [Value]) {
    // A broken tag file must not prevent opening a model or its drawings.
    let Ok(data) = load(&folder.join(TAGS), BAD) else {
        return;
    };
    if data.get("version") != Some(&json!(1)) {
        return;
    }
    let Some(by_id) = data.get("items").and_then(Value::as_object) else {
        return;
    };
    for item in items {
        if let Some(tags) = item["id"]
            .as_str()
            .and_then(|id| by_id.get(id))
            .and_then(labels)
        {
            item["tags"] = json!(tags)
        }
    }
}

impl Store {
    pub(super) fn save_tags(&self, folder: &Workspace, input: &Value) -> Result<Value> {
        let id = input["id"]
            .as_str()
            .ok_or_else(|| refuse("モデルを選んでください。"))?;
        let tags =
            labels(&input["tags"]).ok_or_else(|| refuse("タグは各36文字以内、16個までです。"))?;
        if !self.library(folder)?.iter().any(|a| a["id"] == id) {
            return Err(refuse("モデルが見つかりません。"));
        }
        let path = folder.join(TAGS);
        let mut data = load(&path, BAD)?;
        if data.is_empty() && !path.exists() {
            data.insert("version".into(), json!(1));
            data.insert("items".into(), json!({}));
        }
        if data.get("version") != Some(&json!(1)) {
            return Err(refuse(BAD));
        }
        let entries = data
            .get_mut("items")
            .and_then(Value::as_object_mut)
            .ok_or_else(|| refuse(BAD))?;
        if tags.is_empty() {
            entries.remove(id);
        } else {
            entries.insert(id.to_owned(), json!(tags));
        }
        write_json(&path, &Value::Object(data))?;
        Ok(json!(true))
    }
}
