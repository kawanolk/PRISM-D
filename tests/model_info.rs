#[allow(dead_code)]
#[path = "../src/notes.rs"]
mod notes;
#[allow(dead_code)]
#[path = "../src/store.rs"]
mod store;

use serde_json::{json, Value};
use std::fs;
use store::Store;

fn glb(doc: Value) -> Vec<u8> {
    let mut json = serde_json::to_vec(&doc).unwrap();
    while !json.len().is_multiple_of(4) {
        json.push(b' ');
    }
    let mut bytes = b"glTF".to_vec();
    bytes.extend(2u32.to_le_bytes());
    bytes.extend((20 + json.len() as u32).to_le_bytes());
    bytes.extend((json.len() as u32).to_le_bytes());
    bytes.extend(b"JSON");
    bytes.extend(json);
    bytes
}

#[test]
fn metadata_reads_only_library_models_without_initializing_or_writing() -> anyhow::Result<()> {
    let tmp = tempfile::tempdir()?;
    let data = tmp.path().join("data");
    assert!(Store::ai_readonly(&data).is_err());
    assert!(!data.exists());
    let models = data.join("Models/候補");
    fs::create_dir_all(&models)?;
    let bytes = glb(json!({
        "asset":{"version":"2.0"},
        "accessors":[{"count":4},{"count":6}],
        "meshes":[{"name":"Body","primitives":[
            {"attributes":{"POSITION":0},"indices":1},
            {"attributes":{"POSITION":1}},
            {"attributes":{"POSITION":0},"mode":5},
            {"attributes":{"POSITION":0},"mode":6,"indices":1},
            {"attributes":{"POSITION":0},"mode":1}
        ]}],
        "materials":[{"name":"肌"},{},{"name":"C:\\hidden\\color"}],
        "textures":[{"source":0}],
        "images":[{"uri":"file:///hidden/texture.png"}],
        "skins":[{"joints":[0,1]},{"joints":[1,2]}],
        "nodes":[{},{},{}],
        "animations":[{"name":"Walk"}],
        "extensions":{"VRMC_vrm":{"specVersion":"1.0"}}
    }));
    fs::write(models.join("model.vrm"), &bytes)?;
    fs::write(models.join("other.png"), "ignored")?;
    fs::write(tmp.path().join("outside.glb"), &bytes)?;
    let store = Store::ai_readonly(&data)?;
    let id = "候補/model.vrm";
    assert_eq!(
        store.ai_models("")?,
        json!([{
            "id":id,"name":"model","type":"local","size":bytes.len(),"format":"VRM"
        }])
    );
    let info = store.ai_model_info("", id)?;
    assert_eq!(info["metadataOnly"], true);
    assert_eq!(info["meshes"], 1);
    assert_eq!(info["meshNames"], json!(["Body"]));
    assert_eq!(info["primitives"], 5);
    assert_eq!(info["vertices"], 22);
    assert_eq!(info["triangles"], 10);
    assert_eq!(info["nodes"], 3);
    assert_eq!(info["bones"], 3);
    assert_eq!(info["skins"], 2);
    assert_eq!(info["textures"], 1);
    assert_eq!(info["images"], 1);
    assert_eq!(info["materials"], 3);
    assert_eq!(info["materialNames"], json!(["肌", null, "color"]));
    assert_eq!(info["animations"], 1);
    assert_eq!(info["animationNames"], json!(["Walk"]));
    assert_eq!(info["vrmVersion"], "1.0");
    assert!(!info.to_string().contains("hidden"));
    for invalid in [
        "../outside.glb",
        "候補/other.png",
        "候補/../model.vrm",
        "Models/候補/model.vrm",
        "model.vrm",
    ] {
        assert!(store.ai_model_info("", invalid).is_err());
    }
    assert!(store
        .request("workspace", "", json!({"action":"create","name":"test"}))
        .is_err());
    assert!(store.stage("", "model.glb", "", 100).is_err());
    assert_eq!(fs::read_dir(&data)?.count(), 1);
    assert_eq!(fs::read(models.join("model.vrm"))?, bytes);
    Ok(())
}

#[test]
fn named_projects_and_legacy_models_stay_scoped() -> anyhow::Result<()> {
    let tmp = tempfile::tempdir()?;
    let store = Store::new(tmp.path().to_owned())?;
    let project = store.request("workspace", "", json!({"action":"create","name":"work"}))?;
    let id = project["id"].as_str().unwrap();
    let folder = store.base.join("Projects/work");
    let cache = folder.join("cache");
    let legacy = "12345678-1234-4321-abcd-123456789abc";
    let missing = "12345678-1234-4321-abcd-123456789abd";
    fs::write(
        cache.join("index.json"),
        json!([
            {"id":legacy,"type":"texture"},{"id":missing,"type":"import_model"}
        ])
        .to_string(),
    )?;
    fs::write(
        cache.join(format!("{legacy}.glb")),
        glb(json!({"asset":{"version":"2.0"}})),
    )?;
    fs::write(
        folder.join("Models/a.fbx"),
        "; FBX 7.4.0 project file\nFBXVersion: 7400\n",
    )?;
    let mut binary = b"Kaydara FBX Binary  \0\x1a\0".to_vec();
    binary.extend(7500u32.to_le_bytes());
    fs::write(folder.join("Models/b.fbx"), binary)?;
    let store = Store::ai_readonly(tmp.path())?;
    assert_eq!(store.ai_models("")?, json!([]));
    assert_eq!(store.ai_models(id)?.as_array().unwrap().len(), 3);
    assert!(store.ai_model_info("", legacy).is_err());
    assert!(store.ai_model_info(id, missing).is_err());
    assert_eq!(store.ai_model_info(id, legacy)?["format"], "GLB");
    for (file, encoding, version) in [("a.fbx", "ascii", 7400), ("b.fbx", "binary", 7500)] {
        let info = store.ai_model_info(id, file)?;
        assert_eq!(info["format"], "FBX");
        assert_eq!(info["encoding"], encoding);
        assert_eq!(info["version"], version);
        assert!(info.get("vertices").is_none());
        assert!(!info["limitations"].as_array().unwrap().is_empty());
    }
    Ok(())
}

#[test]
fn rejects_bad_or_oversized_json_before_reading_the_binary() -> anyhow::Result<()> {
    let tmp = tempfile::tempdir()?;
    let store = Store::new(tmp.path().to_owned())?;
    let path = store.base.join("Models/bad.glb");
    let valid = glb(json!({"asset":{"version":"2.0"}}));
    let mut bad_header = valid.clone();
    bad_header[16..20].copy_from_slice(b"BIN\0");
    let broken_accessor = glb(json!({
        "asset":{"version":"2.0"},
        "meshes":[{"primitives":[{"attributes":{"POSITION":42}}]}]
    }));
    for bytes in [valid[..18].to_vec(), bad_header, broken_accessor] {
        fs::write(&path, bytes)?;
        assert!(store.ai_model_info("", "bad.glb").is_err());
    }
    let mut large = valid[..20].to_vec();
    let size = 8 * 1024 * 1024 + 4u32;
    large[8..12].copy_from_slice(&(20 + size).to_le_bytes());
    large[12..16].copy_from_slice(&size.to_le_bytes());
    fs::write(&path, large)?;
    fs::OpenOptions::new()
        .write(true)
        .open(&path)?
        .set_len(u64::from(20 + size))?;
    let err = store.ai_model_info("", "bad.glb").unwrap_err();
    assert!(err.to_string().contains("8 MiB"));
    Ok(())
}
