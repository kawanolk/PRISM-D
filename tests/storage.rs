#[allow(dead_code)]
#[path = "../src/notes.rs"]
mod notes;
#[allow(dead_code)]
#[path = "../src/store.rs"]
mod store;

use base64::Engine;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use store::Store;

const ROOT: &str = "";

fn setup() -> (tempfile::TempDir, Store, PathBuf) {
    let tmp = tempfile::tempdir().unwrap();
    let store = Store::new(tmp.path().join("data")).unwrap();
    let base = store.base.clone();
    (tmp, store, base)
}

fn rejected(r: &anyhow::Result<Value>) -> bool {
    match r {
        Err(_) => true,
        Ok(Value::Bool(false)) => true,
        Ok(v) => v.get("error").is_some(),
    }
}

fn glb(tag: &str) -> Vec<u8> {
    let mut j = format!("{{\"asset\":{{\"version\":\"2.0\"}},\"extras\":\"{tag}\"}}").into_bytes();
    while !j.len().is_multiple_of(4) {
        j.push(b' ');
    }
    let total = (12 + 8 + j.len()) as u32;
    let mut v = Vec::new();
    v.extend_from_slice(b"glTF");
    v.extend_from_slice(&2u32.to_le_bytes());
    v.extend_from_slice(&total.to_le_bytes());
    v.extend_from_slice(&(j.len() as u32).to_le_bytes());
    v.extend_from_slice(b"JSON");
    v.extend_from_slice(&j);
    v
}

fn png_bytes() -> Vec<u8> {
    let mut out = Vec::new();
    {
        let mut e = png::Encoder::new(&mut out, 2, 2);
        e.set_color(png::ColorType::Rgba);
        e.set_depth(png::BitDepth::Eight);
        let mut w = e.write_header().unwrap();
        w.write_image_data(&[255u8; 16]).unwrap();
        w.finish().unwrap();
    }
    out
}

fn sha(data: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(data))
}

fn import(s: &Store, key: &str, name: &str, model: &str, data: &[u8]) -> anyhow::Result<Value> {
    s.import(key, name, model, data.len() as u64, &mut &data[..])
}

fn create(s: &Store, name: &str) -> anyhow::Result<Value> {
    s.request("workspace", ROOT, json!({"action": "create", "name": name}))
}

fn names(dir: &Path) -> Vec<String> {
    fs::read_dir(dir)
        .map(|r| {
            r.flatten()
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default()
}

fn snapshot(dir: &Path, out: &mut Vec<(PathBuf, Vec<u8>)>) {
    let mut entries: Vec<_> = fs::read_dir(dir).unwrap().flatten().collect();
    entries.sort_by_key(|e| e.path());
    for e in entries {
        let p = e.path();
        if p.is_dir() {
            out.push((p.clone(), Vec::new()));
            snapshot(&p, out);
        } else {
            let data = fs::read(&p).unwrap();
            out.push((p, data));
        }
    }
}

fn first_row(s: &Store, key: &str) -> Value {
    let rows = s.request("library", key, json!({})).unwrap();
    rows.as_array().unwrap()[0].clone()
}

fn published(base: &Path) -> Vec<(PathBuf, Vec<u8>)> {
    let mut out = Vec::new();
    snapshot(base, &mut out);
    out.retain(|(p, _)| {
        !p.strip_prefix(base)
            .unwrap()
            .components()
            .any(|c| c.as_os_str() == "cache")
    });
    out
}

fn set_project_id(dir: &Path, id: &str) {
    let path = dir.join("Project.json");
    let mut v: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    v["id"] = json!(id);
    fs::write(&path, serde_json::to_vec_pretty(&v).unwrap()).unwrap();
}

#[test]
fn unicode_project_names_are_normalized() {
    let (_t, s, base) = setup();
    let made = create(&s, "カ\u{3099}ラ").unwrap();
    assert!(!rejected(&Ok(made.clone())), "{made}");
    assert_eq!(made["name"], "ガラ");
    let id = made["id"].as_str().unwrap().to_owned();
    assert!(base.join("Projects").join("ガラ").is_dir());
    assert!(rejected(&create(&s, "ガラ")));
    assert_eq!(names(&base.join("Projects")).len(), 1);

    let r = import(&s, &id, "m.glb", "", &glb("aaaa"));
    assert!(!rejected(&r), "{r:?}");
    let files = names(&base.join("Projects").join("ガラ").join("Models"));
    assert_eq!(files.len(), 1);
    for project in ["ガラ", "カ\u{3099}ラ"] {
        assert!(s.asset(&["Projects", project, "Models", &files[0]]).is_ok());
    }
}

#[test]
fn vrm_files_are_models() {
    let (_t, s, base) = setup();
    let made = create(&s, "Avatar").unwrap();
    let id = made["id"].as_str().unwrap().to_owned();
    assert!(!rejected(&import(&s, &id, "m.vrm", "", &glb("aaaa"))));
    assert!(rejected(&import(&s, &id, "broken.vrm", "", b"not a model")));
    let models = names(&base.join("Projects").join("Avatar").join("Models"));
    assert_eq!(models, ["m.vrm"]);
    assert!(s.asset(&["Projects", "Avatar", "Models", "m.vrm"]).is_ok());
}

#[test]
fn decomposed_model_names_are_canonical() {
    let (_t, s, base) = setup();
    let made = create(&s, "Named").unwrap();
    let key = made["id"].as_str().unwrap().to_owned();
    let models = base.join("Projects").join("Named").join("Models");
    let data = glb("nfd");
    fs::write(models.join("カ\u{3099}ラ.glb"), &data).unwrap();

    let rows = s.request("library", &key, json!({})).unwrap();
    let rows = rows.as_array().unwrap();
    assert_eq!(rows.len(), 1, "{rows:?}");
    let row = &rows[0];
    assert_eq!(row["id"], "ガラ.glb");
    assert_eq!(row["name"], "ガラ");
    assert_eq!(row["type"], "local");
    assert_eq!(
        row["url"],
        format!("Projects/Named/Models/{}", urlencoding::encode("ガラ.glb"))
    );

    for name in ["ガラ.glb", "カ\u{3099}ラ.glb"] {
        let path = s.asset(&["Projects", "Named", "Models", name]).unwrap();
        assert_eq!(fs::read(&path).unwrap(), data, "{name}");
    }

    let r = s.request(
        "adopt",
        &key,
        json!({"action": "adopt", "id": "ガラ.glb", "expected": null, "fileVersion": row["fileVersion"]}),
    );
    assert_eq!(r.unwrap(), json!(true));
    let adopted: Value = serde_json::from_str(
        &fs::read_to_string(base.join("Projects").join("Named").join("Adopted.json")).unwrap(),
    )
    .unwrap();
    let record = adopted
        .as_object()
        .unwrap()
        .values()
        .find(|e| e["id"] == "ガラ.glb")
        .unwrap();
    assert_eq!(record["file"], "Projects/Named/Models/ガラ.glb");
    assert_eq!(record["sha256"], sha(&data));
    let row = first_row(&s, &key);
    assert_eq!(row["adopted"], true);
    assert!(row.get("missing").is_none(), "{row}");
}

#[test]
fn reserved_and_invalid_names_rejected() {
    let (_t, s, base) = setup();
    let long = "あ".repeat(49);
    for name in [
        "標準ライブラリ",
        "x/y",
        "x:y",
        "x?y",
        "end.",
        "CON",
        "nul",
        "COM1",
        "lpt1",
        "AUX",
        long.as_str(),
    ] {
        assert!(rejected(&create(&s, name)), "{name}");
    }
    assert!(names(&base.join("Projects")).is_empty());
}

fn copy_dir(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for e in fs::read_dir(from).unwrap().flatten() {
        let target = to.join(e.file_name());
        if e.path().is_dir() {
            copy_dir(&e.path(), &target);
        } else {
            fs::copy(e.path(), target).unwrap();
        }
    }
}

#[test]
fn copied_marker_cannot_take_over_id() {
    let (_t, s, base) = setup();
    let made = create(&s, "元").unwrap();
    let id = made["id"].as_str().unwrap().to_owned();
    assert!(!rejected(&import(&s, &id, "a.glb", "", &glb("aaaa"))));
    let projects = base.join("Projects");
    copy_dir(&projects.join("元"), &projects.join("複製"));
    fs::write(
        projects.join("複製").join("Models").join("only.glb"),
        glb("cccc"),
    )
    .unwrap();

    let mut before = Vec::new();
    snapshot(&projects, &mut before);
    assert!(rejected(&s.request("library", &id, json!({}))));
    assert!(rejected(&import(&s, &id, "b.glb", "", &glb("bbbb"))));
    let mut after = Vec::new();
    snapshot(&projects, &mut after);
    assert_eq!(before, after);
}

#[test]
fn missing_project_never_writes_root() {
    let (_t, s, base) = setup();
    let mut before = Vec::new();
    snapshot(&base, &mut before);
    let key = "0123456789abcdef0123456789abcdef";
    let image = format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(png_bytes())
    );
    let requests = [
        ("library", json!({})),
        ("selection", json!([])),
        (
            "adopt",
            json!({"action": "remove", "id": "x", "expected": "x"}),
        ),
        (
            "review",
            json!({"action": "save", "panels": [{"id": "x", "name": "x"}], "comment": "確認", "marks": [], "image": image}),
        ),
    ];
    for (op, input) in requests {
        assert!(rejected(&s.request(op, key, input)), "{op}");
    }
    assert!(rejected(&s.request(
        "workspace",
        key,
        json!({"action": "info"})
    )));
    assert!(rejected(&import(&s, key, "a.glb", "", &glb("aaaa"))));
    let mut after = Vec::new();
    snapshot(&base, &mut after);
    assert_eq!(before, after);
}

#[test]
fn adoption_removal_works_when_model_missing() {
    let (_t, s, base) = setup();
    let data = glb("aaaa");
    let digest = sha(&data);
    assert!(!rejected(&import(&s, ROOT, "m.glb", "", &data)));
    let row = first_row(&s, ROOT);
    let slot = row["slot"].as_str().unwrap().to_owned();
    let adopted = base.join("Adopted.json");
    let untouched = fs::read(&adopted).ok();
    let bad = [
        json!({"action": "adopt", "id": row["id"], "expected": null, "fileVersion": row["fileVersion"], "sha256": null}),
        json!({"action": "adopt", "id": row["id"], "fileVersion": row["fileVersion"], "sha256": digest}),
        json!({"action": "adopt", "id": row["id"], "expected": null, "fileVersion": "", "sha256": digest}),
        json!({"action": "adopt", "id": row["id"], "expected": null, "fileVersion": "zz", "sha256": digest}),
        json!({"action": "adopt", "id": row["id"], "expected": null, "sha256": digest}),
    ];
    for input in bad {
        assert_eq!(
            s.request("adopt", ROOT, input.clone()).unwrap(),
            json!(false),
            "{input}"
        );
        assert_eq!(fs::read(&adopted).ok(), untouched);
    }
    let adopt = json!({
        "action": "adopt",
        "id": row["id"],
        "title": "上着",
        "expected": null,
        "fileVersion": row["fileVersion"],
        "sha256": digest,
    });
    let r = s.request("adopt", ROOT, adopt);
    assert!(!rejected(&r), "{r:?}");
    let saved: Value = serde_json::from_slice(&fs::read(&adopted).unwrap()).unwrap();
    assert_eq!(saved[&slot]["id"], row["id"]);
    assert_eq!(saved[&slot]["sha256"], json!(digest));
    for name in names(&base.join("Models")) {
        fs::remove_file(base.join("Models").join(name)).unwrap();
    }
    let r = s.request(
        "adopt",
        ROOT,
        json!({"action": "remove", "id": row["id"], "expected": row["id"]}),
    );
    assert!(!rejected(&r), "{r:?}");
    let saved: Value = serde_json::from_slice(&fs::read(&adopted).unwrap()).unwrap();
    assert!(saved.get(&slot).is_none(), "{saved}");
}

#[test]
fn corrupt_adoption_records_are_kept_but_hidden() {
    let (_t, s, base) = setup();
    let adopted = base.join("Adopted.json");
    let text = r#"{"a":{"id":"ghost","name":5,"type":"local"},"b":{"id":"ghost2","name":"x","type":null},"c":"bad"}"#;
    fs::write(&adopted, text).unwrap();
    let rows = s.request("library", ROOT, json!({})).unwrap();
    assert_eq!(rows, json!([]));
    assert_eq!(fs::read_to_string(&adopted).unwrap(), text);
}

#[test]
fn adoption_refuses_malformed_selected_slot() {
    let (_t, s, base) = setup();
    let data = glb("aaaa");
    let digest = sha(&data);
    assert!(!rejected(&import(&s, ROOT, "m.glb", "", &data)));
    let row = first_row(&s, ROOT);
    let slot = row["slot"].as_str().unwrap().to_owned();
    let adopted = base.join("Adopted.json");
    let other = json!({"id": "other.glb", "name": "other.glb", "type": "local"});
    let corrupt = [
        Value::Null,
        json!("bad"),
        json!(["x"]),
        json!({"name": "m.glb", "type": "local"}),
        json!({"id": "", "name": "m.glb", "type": "local"}),
        json!({"id": row["id"], "name": 5, "type": "local"}),
        json!({"id": row["id"], "name": "m.glb"}),
        json!({"id": row["id"], "name": "m.glb", "type": null}),
    ];
    for entry in corrupt {
        let mut saved = serde_json::Map::new();
        saved.insert(slot.clone(), entry.clone());
        saved.insert("other".to_owned(), other.clone());
        let text = serde_json::to_vec(&Value::Object(saved)).unwrap();
        fs::write(&adopted, &text).unwrap();
        let rows = s.request("library", ROOT, json!({})).unwrap();
        let rows = rows.as_array().unwrap();
        let mine = rows.iter().find(|r| r["id"] == row["id"]).unwrap();
        assert_eq!(mine["adopted"], json!(false), "{entry}");
        assert!(
            rows.iter()
                .any(|r| r["id"] == "other.glb" && r["missing"] == true),
            "{entry}"
        );
        let requests = [
            json!({"action": "adopt", "id": row["id"], "expected": null, "fileVersion": row["fileVersion"], "sha256": digest}),
            json!({"action": "adopt", "id": row["id"], "expected": row["id"], "fileVersion": row["fileVersion"], "sha256": digest}),
            json!({"action": "remove", "id": row["id"], "expected": row["id"]}),
            json!({"action": "remove", "id": row["id"], "expected": null}),
        ];
        for input in requests {
            assert_eq!(
                s.request("adopt", ROOT, input.clone()).unwrap(),
                json!(false),
                "{entry} {input}"
            );
            assert_eq!(fs::read(&adopted).unwrap(), text, "{entry} {input}");
        }
    }
}

#[test]
fn named_legacy_cache() {
    let (_t, s, base) = setup();
    let made = create(&s, "Legacy").unwrap();
    let key = made["id"].as_str().unwrap().to_owned();
    let folder = base.join("Projects").join("Legacy");
    let cache = folder.join("cache");
    let full = "0f8fad5b-d9cb-469f-a165-70867728950e";
    let preview = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
    let dup = "16fd2706-8baf-433b-82eb-8c7fada847da";
    let odd = "886313e1-3b8a-5372-9b90-0c9aee199e5d";
    let stray = "a8098c1a-f86e-11da-bd1a-00112444be1e";
    let model = glb("legacy");
    let text = json!([
        {"id": full, "type": "model", "date": "2026-01-02", "version": "v2.5"},
        {"id": preview, "type": "model"},
        {"id": dup, "type": "model"},
        {"id": dup, "type": "model"},
        {"id": full.to_uppercase(), "type": "model"},
        {"id": odd, "type": "../x"},
        "broken",
    ])
    .to_string();
    fs::write(cache.join("index.json"), &text).unwrap();
    for id in [full, dup, odd, stray] {
        fs::write(cache.join(format!("{id}.glb")), &model).unwrap();
    }
    fs::write(cache.join(format!("{full}.png")), png_bytes()).unwrap();
    fs::write(cache.join(format!("{preview}.png")), png_bytes()).unwrap();
    fs::write(cache.join(format!("{full}.json")), "{}").unwrap();
    fs::write(base.join("cache").join("index.json"), &text).unwrap();
    fs::write(base.join("cache").join(format!("{full}.glb")), &model).unwrap();

    let rows = s.request("library", &key, json!({})).unwrap();
    let rows = rows.as_array().unwrap();
    assert_eq!(rows.len(), 2, "{rows:?}");
    let row = rows.iter().find(|r| r["id"] == full).unwrap();
    assert_eq!(row["name"], format!("Tripo {}", &full[30..]));
    assert_eq!(row["type"], "model");
    assert_eq!(row["date"], "2026-01-02");
    assert_eq!(row["size"], model.len());
    assert!(row["url"]
        .as_str()
        .unwrap()
        .contains(&format!("{full}.glb")));
    assert!(row["pic"]
        .as_str()
        .unwrap()
        .contains(&format!("{full}.png")));
    let shown = rows.iter().find(|r| r["id"] == preview).unwrap();
    assert!(shown.get("url").is_none() && shown["pic"].is_string());
    assert_eq!(s.request("library", ROOT, json!({})).unwrap(), json!([]));

    let asset = |name: &str| s.asset(&["Projects", "Legacy", "cache", name]);
    for ok in [
        format!("{full}.glb"),
        format!("{full}.png"),
        format!("{preview}.png"),
    ] {
        assert!(asset(ok.as_str()).is_ok(), "{ok}");
    }
    let bad = [
        format!("{full}.json"),
        "index.json".to_owned(),
        format!("{full}.GLB"),
        format!("{}.glb", full.to_uppercase()),
        format!("{preview}.glb"),
        format!("{dup}.glb"),
        format!("{odd}.glb"),
        format!("{stray}.glb"),
        String::new(),
    ];
    for name in &bad {
        assert!(asset(name.as_str()).is_err(), "{name}");
    }
    assert!(s.asset(&["cache", format!("{full}.glb").as_str()]).is_err());

    assert!(rejected(&import(&s, &key, "p.png", preview, &png_bytes())));
    let r = import(&s, &key, "ref.png", full, &png_bytes());
    assert!(!rejected(&r), "{r:?}");
    let reference = r.unwrap()["name"].clone();
    let rows = s.request("library", &key, json!({})).unwrap();
    let row = rows
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == full)
        .unwrap();
    assert_eq!(row["referenceFile"], reference);

    let local = import(&s, &key, "m.glb", "", &glb("local")).unwrap();
    let rows = s.request("library", &key, json!({})).unwrap();
    let pick = |id: &str, data: &[u8]| {
        let row = rows
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["id"] == id)
            .unwrap();
        json!({"id": id, "fileVersion": row["fileVersion"], "sha256": sha(data)})
    };
    let a = pick(full, &model);
    let b = pick(local["name"].as_str().unwrap(), &glb("local"));
    let seen = a["fileVersion"].clone();
    let wrong = pick(full, b"x");
    assert!(rejected(&s.request(
        "selection",
        &key,
        json!([wrong, b.clone()])
    )));
    let absent = pick(preview, &model);
    assert!(rejected(&s.request(
        "selection",
        &key,
        json!([absent, b.clone()])
    )));
    assert_eq!(
        s.request("selection", &key, json!([a.clone(), b.clone()]))
            .unwrap(),
        json!(true)
    );
    let read = |name: &str| -> Value {
        serde_json::from_str(&fs::read_to_string(folder.join(name)).unwrap()).unwrap()
    };
    let chosen = read("Selection.json");
    assert_eq!(chosen["A"]["id"], full);
    assert_eq!(chosen["A"]["sha256"], sha(&model));

    let adopt = |id: &str, seen: &Value| {
        s.request(
            "adopt",
            &key,
            json!({"action": "adopt", "id": id, "expected": null, "fileVersion": seen}),
        )
    };
    assert!(rejected(&adopt(preview, &json!("0-0-0"))));
    assert_eq!(adopt(full, &seen).unwrap(), json!(true));
    let adopted = read("Adopted.json");
    let record = adopted
        .as_object()
        .unwrap()
        .values()
        .find(|e| e["id"] == full)
        .unwrap();
    assert_eq!(record["sha256"], sha(&model));
    assert!(record["file"]
        .as_str()
        .unwrap()
        .ends_with(&format!("cache/{full}.glb")));
    assert_eq!(fs::read_to_string(cache.join("index.json")).unwrap(), text);

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        symlink(
            cache.join(format!("{full}.glb")),
            cache.join(format!("{preview}.glb")),
        )
        .unwrap();
        assert!(asset(format!("{preview}.glb").as_str()).is_err());
        fs::rename(cache.join("index.json"), cache.join("real.json")).unwrap();
        symlink(cache.join("real.json"), cache.join("index.json")).unwrap();
        let rows = s.request("library", &key, json!({})).unwrap();
        let rows = rows.as_array().unwrap();
        assert_eq!(rows.len(), 2, "{rows:?}");
        let mine = rows.iter().find(|r| r["id"] == local["name"]).unwrap();
        assert_eq!(mine["type"], "local");
        assert!(mine["url"].is_string(), "{mine}");
        let gone = rows.iter().find(|r| r["id"] == full).unwrap();
        assert_eq!(gone["name"], format!("Tripo {}", &full[30..]));
        assert_eq!(gone["type"], "model");
        assert_eq!(gone["missing"], true);
        assert_eq!(gone["adopted"], true);
        for k in [
            "url",
            "pic",
            "picVersion",
            "size",
            "fileVersion",
            "referenceFile",
            "date",
            "version",
        ] {
            assert!(gone.get(k).is_none(), "{k}: {gone}");
        }
        for name in [
            format!("{full}.glb"),
            format!("{full}.png"),
            format!("{preview}.png"),
        ] {
            assert!(asset(name.as_str()).is_err(), "{name}");
        }
    }
}

#[test]
fn named_project_association_and_detach() {
    let (_t, s, base) = setup();
    assert!(!rejected(&s.request(
        "workspace",
        ROOT,
        json!({"action": "info"})
    )));
    let made = create(&s, "衣装").unwrap();
    let id = made["id"].as_str().unwrap().to_owned();
    assert!(!rejected(&s.request(
        "workspace",
        &id,
        json!({"action": "info"})
    )));
    assert!(!rejected(&import(&s, &id, "m.glb", "", &glb("aaaa"))));
    let row = first_row(&s, &id);
    let model = row["id"].as_str().unwrap().to_owned();
    assert!(!rejected(&import(&s, &id, "ref.png", &model, &png_bytes())));
    let row = first_row(&s, &id);
    assert!(row["referenceFile"].is_string(), "{row}");
    let r = s.request(
        "workspace",
        &id,
        json!({"action": "detach", "model": model}),
    );
    assert!(!rejected(&r), "{r:?}");
    let row = first_row(&s, &id);
    assert!(row.get("referenceFile").is_none(), "{row}");
    let index = base
        .join("Projects")
        .join("衣装")
        .join("References")
        .join("index.json");
    let mapping: Value = serde_json::from_slice(&fs::read(index).unwrap()).unwrap();
    assert!(mapping.get(&model).is_none(), "{mapping}");
}

#[test]
fn attachment_publication_fails_when_model_disappears() {
    let (_t, s, base) = setup();
    let id = create(&s, "衣装").unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(!rejected(&import(&s, &id, "m.glb", "", &glb("aaaa"))));
    let model = first_row(&s, &id)["id"].as_str().unwrap().to_owned();
    assert!(!rejected(&import(&s, &id, "old.png", &model, &png_bytes())));
    let project = base.join("Projects").join("衣装");
    let data = png_bytes();
    let staged = s.stage(&id, "new.png", &model, data.len() as u64).unwrap();
    staged.fill(&mut &data[..]).unwrap();
    for name in names(&project.join("Models")) {
        fs::remove_file(project.join("Models").join(name)).unwrap();
    }
    let before = published(&base);
    assert!(rejected(&s.finish(staged)));
    assert_eq!(published(&base), before);
    for dir in [base.clone(), project] {
        let refs = names(&dir.join("References"));
        assert!(!refs.iter().any(|n| n.starts_with("new")), "{refs:?}");
    }
}

#[test]
fn attachment_publication_fails_when_project_identity_changes() {
    let (_t, s, base) = setup();
    let a = create(&s, "衣装").unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let b = create(&s, "小物").unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    for key in [&a, &b] {
        assert!(!rejected(&import(&s, key, "m.glb", "", &glb("aaaa"))));
    }
    let model = first_row(&s, &a)["id"].as_str().unwrap().to_owned();
    assert!(!rejected(&import(&s, &a, "old.png", &model, &png_bytes())));
    let data = png_bytes();
    let staged = s.stage(&a, "new.png", &model, data.len() as u64).unwrap();
    staged.fill(&mut &data[..]).unwrap();
    let projects = base.join("Projects");
    set_project_id(&projects.join("衣装"), &b);
    set_project_id(&projects.join("小物"), &a);
    let before = published(&base);
    assert!(rejected(&s.finish(staged)));
    assert_eq!(published(&base), before);
    for dir in [base.clone(), projects.join("衣装"), projects.join("小物")] {
        let refs = names(&dir.join("References"));
        assert!(!refs.iter().any(|n| n.starts_with("new")), "{refs:?}");
    }
}

#[test]
fn same_name_import_does_not_clobber() {
    let (_t, s, base) = setup();
    let models = base.join("Models");
    let first = glb("aaaa");
    let r = import(&s, ROOT, "a.glb", "", &first);
    assert!(!rejected(&r), "{r:?}");
    assert_eq!(names(&models), ["a.glb"]);

    let r = import(&s, ROOT, "a.glb", "", &first);
    assert!(!rejected(&r), "{r:?}");
    assert_eq!(names(&models), ["a.glb"]);
    assert_eq!(fs::read(models.join("a.glb")).unwrap(), first);

    let second = glb("bbbbbbbb");
    let r = import(&s, ROOT, "a.glb", "", &second);
    assert!(!rejected(&r), "{r:?}");
    let files = names(&models);
    assert_eq!(files.len(), 2, "{files:?}");
    assert_eq!(fs::read(models.join("a.glb")).unwrap(), first);
    let other = files.iter().find(|n| *n != "a.glb").unwrap();
    assert_eq!(fs::read(models.join(other)).unwrap(), second);
}

#[test]
fn short_stream_rejected() {
    let (_t, s, base) = setup();
    let data = glb("aaaa");
    let r = s.import(ROOT, "a.glb", "", data.len() as u64 + 100, &mut &data[..]);
    assert!(rejected(&r));
    assert!(names(&base.join("Models")).is_empty());
}

#[test]
fn malformed_glb_rejected_even_when_stream_length_matches() {
    let (_t, s, base) = setup();
    let data = glb("aaaa");
    let mut truncated = data.clone();
    truncated.truncate(data.len() - 4);
    let mut version = data.clone();
    version[4] = 1;
    let mut chunk = data.clone();
    chunk[16..20].copy_from_slice(b"BIN\0");
    let mut oversized = data.clone();
    oversized[12..16].copy_from_slice(&1024u32.to_le_bytes());
    let mut padded = data;
    padded.extend_from_slice(&[0; 4]);
    for bad in [truncated, version, chunk, oversized, padded] {
        assert!(rejected(&import(&s, ROOT, "a.glb", "", &bad)));
        assert!(names(&base.join("Models")).is_empty());
    }
}

#[cfg(any(windows, target_os = "linux"))]
#[test]
fn normalization_duplicates_hidden() {
    let (_t, s, base) = setup();
    let models = base.join("Models");
    fs::write(models.join("ガ.glb"), glb("aaaa")).unwrap();
    fs::write(models.join("カ\u{3099}.glb"), glb("bbbb")).unwrap();
    fs::write(models.join("solo.glb"), glb("cccc")).unwrap();
    #[cfg(target_os = "linux")]
    {
        fs::write(models.join("Dup.glb"), glb("dddd")).unwrap();
        fs::write(models.join("dup.glb"), glb("eeee")).unwrap();
    }
    let rows = s.request("library", ROOT, json!({})).unwrap();
    let ids: Vec<&str> = rows
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["solo.glb"]);
}

#[test]
fn selection_rejects_stale_hash_and_updated_file() {
    let (_t, s, base) = setup();
    let initial = glb("aaaa");
    let digest = sha(&initial);
    let r = import(&s, ROOT, "s.glb", "", &initial);
    assert!(!rejected(&r), "{r:?}");
    let row = first_row(&s, ROOT);
    let id = row["id"].clone();
    let pick = |version: &Value, sha: Value| {
        let one = json!({"id": &id, "fileVersion": version, "sha256": sha});
        json!([one.clone(), one])
    };
    let r = s.request("selection", ROOT, pick(&row["fileVersion"], json!(digest)));
    assert_eq!(r.unwrap(), json!(true));
    let selection_path = base.join("Selection.json");
    let chosen = fs::read(&selection_path).unwrap();
    let selection: Value = serde_json::from_slice(&chosen).unwrap();
    for side in ["A", "B"] {
        assert_eq!(selection[side]["id"], id);
        assert_eq!(selection[side]["sha256"], json!(digest));
        assert_eq!(selection[side]["fileVersion"], row["fileVersion"]);
    }
    for stale in [json!("0".repeat(64)), json!(null), json!("abc")] {
        let r = s.request("selection", ROOT, pick(&row["fileVersion"], stale));
        assert_eq!(r.unwrap(), json!(false));
        assert_eq!(fs::read(&selection_path).unwrap(), chosen);
    }

    let files = names(&base.join("Models"));
    assert_eq!(files.len(), 1);
    let path = base.join("Models").join(&files[0]);
    let updated = glb("bbbb");
    assert_eq!(initial.len(), updated.len());
    fs::write(&path, &updated).unwrap();
    let fresh = first_row(&s, ROOT);
    let r = s.request(
        "selection",
        ROOT,
        pick(&fresh["fileVersion"], json!(digest)),
    );
    assert_eq!(r.unwrap(), json!(false));
    assert_eq!(fs::read(&path).unwrap(), updated);
    assert_eq!(fs::read(&selection_path).unwrap(), chosen);
}

fn save_review(s: &Store, image: String) -> anyhow::Result<Value> {
    s.request(
        "review",
        ROOT,
        json!({
            "action": "save",
            "panels": [{"id": "a", "name": "前"}],
            "comment": "袖の確認",
            "marks": [],
            "image": image,
        }),
    )
}

#[test]
fn review_png_validation_and_assets() {
    let (_t, s, base) = setup();
    let notes = base.join("ReviewNotes");
    let mut truncated = png_bytes();
    truncated.truncate(truncated.len() / 2);
    let b64 = base64::engine::general_purpose::STANDARD;
    for bad in [
        "data:image/png;base64,!!!".to_owned(),
        format!("data:image/png;base64,{}", b64.encode(b"not a png")),
        format!("data:image/png;base64,{}", b64.encode(&truncated)),
    ] {
        assert!(rejected(&save_review(&s, bad)));
        assert!(names(&notes).is_empty());
    }
    let list = s
        .request("review", ROOT, json!({"action": "list"}))
        .unwrap();
    assert_eq!(list.as_array().unwrap().len(), 0);

    let good = format!("data:image/png;base64,{}", b64.encode(png_bytes()));
    let saved = save_review(&s, good).unwrap();
    assert!(!rejected(&Ok(saved.clone())), "{saved}");
    let rel = saved["path"].as_str().unwrap();
    let mut refs: Vec<&str> = rel.split(['/', '\\']).filter(|p| !p.is_empty()).collect();
    let png = s.asset(&refs).unwrap();
    assert!(fs::read(png).unwrap().starts_with(b"\x89PNG"));
    *refs.last_mut().unwrap() = "Note.json";
    assert!(s.asset(&refs).is_err());
    let list = s
        .request("review", ROOT, json!({"action": "list"}))
        .unwrap();
    assert_eq!(list.as_array().unwrap().len(), 1);
}

#[cfg(unix)]
#[test]
fn symlinked_assets_denied() {
    let (t, s, base) = setup();
    let outside = t.path().join("outside.glb");
    fs::write(&outside, glb("aaaa")).unwrap();
    if std::os::unix::fs::symlink(&outside, base.join("Models").join("link.glb")).is_ok() {
        assert!(s.asset(&["Models", "link.glb"]).is_err());
    }
}
