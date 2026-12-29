//! Only the native picker can authorize a path. Web content receives a
//! one-use selection token, never an API for opening arbitrary filesystem paths.
use crate::http::State;
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::path::PathBuf;
use tao::window::Window;

#[derive(Default)]
pub struct FolderPicker {
    selected: Option<(String, PathBuf, bool)>,
}

impl FolderPicker {
    pub fn handle(&mut self, state: &State, window: &Window, msg: &Value) -> Result<Value> {
        let action = msg["action"].as_str().context("操作を確認してください")?;
        if action == "engine" {
            let file = match msg["engine"].as_str() {
                Some("blender") => "blender.exe",
                Some("angelo") => "Angelo.exe",
                _ => bail!("制作アプリを選んでください。"),
            };
            let Some(path) = rfd::FileDialog::new()
                .set_parent(window)
                .set_title(format!("{file} を選択"))
                .add_filter(file, &["exe"])
                .pick_file()
            else {
                return Ok(Value::Null);
            };
            ensure!(
                path.is_absolute()
                    && path.is_file()
                    && path
                        .file_name()
                        .and_then(|s| s.to_str())
                        .is_some_and(|s| s.eq_ignore_ascii_case(file)),
                "{file} を選択してください。"
            );
            return Ok(json!(path));
        }
        if action == "pick" {
            let parent = msg["parent"] == true;
            let title = if parent {
                "新しい作業の保存先を選択"
            } else {
                "作業フォルダを選択"
            };
            let chosen = rfd::FileDialog::new()
                .set_parent(window)
                .set_title(title)
                .pick_folder();
            let Some(folder) = chosen else {
                return Ok(Value::Null);
            };
            let token = uuid::Uuid::new_v4().to_string();
            let info = json!({
                "path":folder, "token":token,
                "hasProject":folder.join("Project.json").exists(),
                "hasModels":folder.join("Models").is_dir(),
                "hasContents":!parent && std::fs::read_dir(&folder).is_ok_and(|mut items|items.next().is_some()),
            });
            self.selected = Some((token, folder, parent));
            return Ok(info);
        }
        let (token, folder, parent) = self
            .selected
            .as_ref()
            .context("フォルダを選び直してください。")?;
        ensure!(msg["token"] == *token, "フォルダを選び直してください。");
        let result = state
            .with_store(|store| match (action, *parent) {
                ("create", true) => {
                    store.create_at(folder, msg["name"].as_str().unwrap_or_default())
                }
                ("attach", false) => store.open_at(folder, msg["direct"] == true),
                _ => bail!("フォルダの選択方法を確認してください。"),
            })
            .context("終了処理中です。")??;
        self.selected = None;
        Ok(result)
    }
}
