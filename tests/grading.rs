#[allow(dead_code)]
#[path = "../src/notes.rs"]
mod notes;
#[allow(dead_code)]
#[path = "../src/store.rs"]
mod store;

use serde_json::{json, Value};
use store::Store;

fn reviewed(mut report: Value) -> Value {
    report["version"] = json!("test-1");
    report["firstLook"] = json!("初見の所見");
    report["note"] = json!("各部を実物で確認");
    for score in report["scores"].as_object_mut().unwrap().values_mut() {
        *score = json!(90);
    }
    for view in report["views"].as_object_mut().unwrap().values_mut() {
        *view = json!("検査画像を照合");
    }
    report
}

fn decision(report: &Value) -> Value {
    Store::review_sheet(&json!({"action":"judge","report":report}), &[]).unwrap()
}

#[test]
fn proper_stages_and_role_separation() {
    let rules = Store::review_rules().unwrap();
    let criteria = rules["stages"]["character"]["criteria"].as_array().unwrap();
    assert_eq!(criteria.len(), 13);
    assert_eq!(
        criteria[..11],
        rules["profiles"]["character"]["criteria"]
            .as_array()
            .unwrap()[..]
    );
    assert_eq!(
        rules["requiredViews"],
        rules["profiles"]["views"]["criteria"]
    );
    assert_eq!(rules["stages"].as_object().unwrap().len(), 7);
    for stage in [
        "base",
        "shape",
        "texture",
        "optimize",
        "rig",
        "vrm",
        "character",
    ] {
        let brief = Store::review_sheet(&json!({"action":"brief","stage":stage}), &[]).unwrap();
        let s = brief.to_string();
        for term in ["90点", "合格条件", "minimum", "prism_judge_review", "旧R13"] {
            assert!(!s.contains(term), "leaked {term} at {stage}");
        }
        assert_eq!(brief["criteria"], rules["stages"][stage]["criteria"]);
        assert_eq!(brief["template"]["views"].as_object().unwrap().len(), 6);
        let report = reviewed(brief["template"].clone());
        let result = Store::review_sheet(
            &json!({"action":"judge","stage":stage,"report":report}),
            &[],
        )
        .unwrap();
        assert_eq!(result["passed"], true);
    }
    assert!(Store::review_sheet(&json!({"action":"brief","stage":"other"}), &[]).is_err());
}

#[test]
fn judging_enforces_individual_scores_evidence_and_severity() {
    let task = Store::review_sheet(&json!({"action":"brief"}), &[]).unwrap();
    let empty = &task["template"];
    assert_eq!(decision(empty)["passed"], false);
    let report = reviewed(empty.clone());
    assert_eq!(decision(&report)["passed"], true);
    for field in [
        "firstLook",
        "note",
        "version",
        "stage",
        "character",
        "issues",
        "unchecked",
        "scores",
        "views",
    ] {
        let mut broken = report.clone();
        broken.as_object_mut().unwrap().remove(field);
        assert_eq!(decision(&broken)["passed"], false, "{field}");
    }
    for field in ["正面", "左45°", "右45°", "左横", "右横", "背面"] {
        let mut broken = report.clone();
        broken["views"][field] = json!("  ");
        assert_eq!(decision(&broken)["passed"], false);
        broken["views"][field] = json!("未確認");
        assert_eq!(decision(&broken)["passed"], false);
    }
    for value in [
        json!(89.99),
        json!(101),
        json!(-5),
        Value::Null,
        json!("100"),
        json!(true),
    ] {
        let mut broken = report.clone();
        broken["scores"]["髪"] = json!(100);
        broken["scores"]["正面の顔の再現度"] = value;
        assert_eq!(decision(&broken)["passed"], false);
    }
    for severity in ["S0", "S1", "S2", "S3", "S4", ""] {
        let mut candidate = report.clone();
        candidate["issues"] = json!([{"severity":severity,"detail":"接続部"}]);
        assert_eq!(decision(&candidate)["passed"], severity == "S3");
    }
    let mut pending = report.clone();
    pending["unchecked"] = json!(["足元"]);
    assert_eq!(decision(&pending)["passed"], false);
    let mut legacy = report;
    legacy["critical"] = json!(["接続部"]);
    assert_eq!(decision(&legacy)["passed"], false);
}

#[test]
fn character_scoped_to_workspace_and_never_silently_dropped() {
    let tmp = tempfile::tempdir().unwrap();
    let store = Store::new(tmp.path().to_owned()).unwrap();
    let project = store
        .request("workspace", "", json!({"action":"create","name":"別作業"}))
        .unwrap();
    let key = project["id"].as_str().unwrap();
    let mut input = json!({"action":"save","character":"衣装A","criteria":["リボン","髪"]});
    let brief = json!({"action":"brief","character":"衣装A"});
    store.grading(key, &input).unwrap();
    assert!(store.grading("", &brief).is_err());
    let readonly = Store::ai_readonly(tmp.path()).unwrap();
    assert!(readonly.grading(key, &input).is_err());
    let plan = readonly.grading(key, &brief).unwrap();
    assert_eq!(plan["criteria"].as_array().unwrap().len(), 14);
    let report = reviewed(plan["template"].clone());
    let judge = json!({"action":"judge","character":"衣装A","report":report});
    assert_eq!(readonly.grading(key, &judge).unwrap()["passed"], true);
    input["criteria"] = json!(["リボン", "花"]);
    store.grading(key, &input).unwrap();
    assert_eq!(readonly.grading(key, &judge).unwrap()["passed"], false);
    for invalid in [
        json!([]),
        json!(["髪", "髪"]),
        json!(["  "]),
        json!(["x\ny"]),
        json!(["あ".repeat(81)]),
    ] {
        input["criteria"] = invalid;
        assert!(store.grading(key, &input).is_err());
    }
    store
        .grading(key, &json!({"action":"remove","character":"衣装A"}))
        .unwrap();
    assert!(readonly.grading(key, &judge).is_err());
}

#[test]
fn invalid_settings_are_not_overwritten() {
    let tmp = tempfile::tempdir().unwrap();
    let store = Store::new(tmp.path().to_owned()).unwrap();
    let path = store.base.join("ReviewNotes/PrismCharacters.json");
    std::fs::write(&path, b"{}").unwrap();
    assert!(store
        .grading(
            "",
            &json!({"action":"save","character":"A","criteria":["袖"]})
        )
        .is_err());
    assert_eq!(std::fs::read(path).unwrap(), b"{}");
}
