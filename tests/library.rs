#[allow(dead_code)]
#[path = "../src/notes.rs"]
mod notes;
#[allow(dead_code)]
#[path = "../src/store.rs"]
mod store;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use store::Store;

#[test]
fn nested_models_have_independent_urls_links_and_comparisons() -> anyhow::Result<()> {
    let tmp = tempfile::tempdir()?;
    let store = Store::new(tmp.path().join("data"))?;
    let project = store.request("workspace", "", json!({"action":"create","name":"Test"}))?;
    let key = project["id"].as_str().unwrap();
    let root = store.base.join("Projects/Test");
    let models = root.join("Models");
    let sub = models.join("カ\u{3099}ラ").join("v 2");
    fs::create_dir_all(&sub)?;
    fs::write(models.join("base.glb"), "A")?;
    fs::write(sub.join("base.glb"), "B")?;
    fs::write(sub.join("._base.glb"), "ignored")?;
    fs::write(sub.join("drawing.png"), "ignored")?;

    let library = || store.request("library", key, Value::Null);
    let ping = || store.request("ping", key, Value::Null);
    let rows = library()?;
    let id = "ガラ/v 2/base.glb";
    assert_eq!(rows.as_array().unwrap().len(), 2);
    assert_eq!(rows[0]["id"], "base.glb");
    assert_eq!(rows[1]["id"], id);
    assert_eq!(rows[1]["name"], "base");
    assert_eq!(
        rows[1]["url"],
        format!(
            "Projects/Test/Models/{}/v%202/base.glb",
            urlencoding::encode("ガラ")
        )
    );
    let asset = store.asset(&["Projects", "Test", "Models", "ガラ", "v 2", "base.glb"])?;
    assert_eq!(fs::read_to_string(asset)?, "B");
    let mut png = b"\x89PNG\r\n\x1a\n".as_slice();
    let art = store.import(key, "ref.png", id, png.len() as u64, &mut png)?;
    assert_eq!(art["name"], "ref.png");
    let rows = library()?;
    assert!(rows[0]["referenceFile"].is_null());
    assert_eq!(rows[1]["referenceFile"], "ref.png");

    let picks = [("A", &rows[0]), ("B", &rows[1])].map(|(contents, row)| {
        json!({
            "id": row["id"],
            "fileVersion": row["fileVersion"],
            "sha256": format!("{:x}", Sha256::digest(contents)),
        })
    });
    assert_eq!(store.request("selection", key, json!(picks))?, true);
    let adoption =
        json!({"id":id,"expected":null,"action":"adopt","fileVersion":rows[1]["fileVersion"]});
    assert_eq!(store.request("adopt", key, adoption)?, true);
    let record: Value = serde_json::from_slice(&fs::read(root.join("Adopted.json"))?)?;
    assert_eq!(
        record[format!("model:{id}")]["file"],
        format!("Projects/Test/Models/{id}")
    );
    let stamp = ping()?;
    fs::write(sub.join("base.glb"), "changed")?;
    assert_ne!(stamp, ping()?);
    assert_eq!(store.request("selection", key, json!(picks))?, false);
    Ok(())
}

#[test]
fn only_real_model_directories_are_served() -> anyhow::Result<()> {
    let tmp = tempfile::tempdir()?;
    let store = Store::new(tmp.path().join("data"))?;
    let models = store.base.join("Models");
    let external = store.base.join("References");
    fs::write(external.join("outside.glb"), "external")?;
    #[cfg(unix)]
    std::os::unix::fs::symlink(&external, models.join("link"))?;
    #[cfg(windows)]
    let _ = std::os::windows::fs::symlink_dir(&external, models.join("link"));
    fs::create_dir(models.join("sub"))?;
    fs::write(models.join("sub/sample.fbx"), "FBX")?;
    fs::write(models.join("sub/private.json"), "hidden")?;
    let rows = store.request("library", "", Value::Null)?;
    assert_eq!(rows.as_array().unwrap().len(), 1);
    assert_eq!(rows[0]["id"], "sub/sample.fbx");
    assert!(store.asset(&["Models", "sub", "sample.fbx"]).is_ok());
    assert!(store.asset(&["Models", "sub", "private.json"]).is_err());
    assert!(store.asset(&["Models", "link", "outside.glb"]).is_err());
    assert!(store
        .asset(&["Models", "..", "References", "outside.glb"])
        .is_err());
    assert!(store.asset(&["Models", "sub/sample.fbx"]).is_err());
    assert!(store
        .stage("", "ref.png", "../References/outside.glb", 8)
        .is_err());
    Ok(())
}
