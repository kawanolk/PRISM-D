//! MCP over newline-delimited JSON-RPC. Only the fixed operations below reach
//! the selected project. This module has no file, network or script interface.

use anyhow::{ensure, Result};
use serde_json::{json, Value};
use std::io::{self, BufRead, Read, Write};

const INPUT: usize = 1024 * 1024;
const OUTPUT: usize = 8 * 1024 * 1024;
const MODERN: &str = "2026-07-28";
const LEGACY: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

struct Tool {
    method: &'static str,
    definition: Value,
}

fn object(properties: Value, required: &[&str]) -> Value {
    json!({"type":"object","properties":properties,"required":required,"additionalProperties":false})
}

fn tools(reviewer: bool) -> Vec<Tool> {
    let mut tools = Vec::new();
    let mut add =
        |name: &str, method: &'static str, description: &str, schema: Value, read: bool| {
            tools.push(Tool {
                method,
                definition: json!({
                    "name":name, "description":description, "inputSchema":schema,
                    "annotations":{"readOnlyHint":read,"destructiveHint":false,
                                   "idempotentHint":read,"openWorldHint":false}
                }),
            });
        };
    let empty = object(json!({}), &[]);
    let model = json!({"type":"string","minLength":1,"description":"prism_list_models が返した作業内のモデル ID"});
    let pane = json!({"type":"string","enum":["a","b","c","d","e","f","A","B","C","D","E","F"]});
    let direction = json!({"type":"string","enum":["front","left","right","back","top","bottom","frontLeft","frontRight","backRight","backLeft"]});
    let slot = json!({"type":"string","enum":["a","b","A","B"]});
    let job = object(
        json!({"id":{"type":"string","minLength":1,"maxLength":100,
        "description":"prism_submit が返した検査 ID"}}),
        &["id"],
    );
    let camera = object(
        json!({
            "yaw":{"type":"number","minimum":-3600,"maximum":3600,"description":"左右の角度（度）"},
            "pitch":{"type":"number","minimum":-90,"maximum":90,"description":"上下の角度（度）"},
            "focus":{"type":"array","minItems":3,"maxItems":3,"items":{"type":"number","minimum":-100,"maximum":100}},
            "span":{"type":"number","minimum":0.001,"maximum":100}
        }),
        &[],
    );
    let mode = json!({"type":"string","enum":["color","clay","wire","albedo","grid","mask","normal","relief"]});
    let points = json!({"type":"array","minItems":2,"maxItems":3,"items":{
        "type":"array","minItems":2,"maxItems":2,"items":{"type":"number","minimum":-10000,"maximum":10000}}});
    let reference = json!({"type":"string","description":"PNG または JPEG の base64 データ URL。外部 URL やファイルパスは使用不可",
        "pattern":"^data:image/(png|jpeg);base64,[A-Za-z0-9+/]+=*$"});
    // Match web/inspection-suite.js. The viewer checks per-kind combinations,
    // model state, ROI bounds, and VRM-specific parameters against the scene.
    let step = object(
        json!({
            "kind":{"type":"string","enum":["layers","compare","three","silhouette","measure",
                "occlusion","collision","surface","mesh","vertices","lines","vrmRules","vrmSprings","vrmClip"]},
            "label":{"type":"string","maxLength":200},
            "target":{"type":"string","maxLength":500,"description":"A の部品名。カンマで区切り、完全一致には = を付けます"},
            "other":{"type":"string","maxLength":500,"description":"A の別の部品群"},
            "targetB":{"type":"string","maxLength":500,"description":"B の部品名"},
            "material":{"type":"string","maxLength":200},
            "view":camera, "mode":mode, "modes":{"type":"array","items":mode,"minItems":1,"maxItems":8},
            "size":{"type":"integer","minimum":256,"maximum":800},
            "light":{"type":"string","enum":["normal","bright","weak","left","right"]},
            "axis":{"type":"string","enum":["x","y"]},
            "roi":{"type":"array","minItems":4,"maxItems":4,"items":{"type":"integer","minimum":0,"maximum":800}},
            "threshold":{"type":"number","minimum":1,"maximum":255},
            "toleranceMm":{"type":"number","minimum":0,"maximum":1000},
            "samples":{"type":"integer","minimum":16,"maximum":100000},
            "textureSize":{"type":"integer","minimum":64,"maximum":8192},
            "alignment":{"type":"string","enum":["none","auto","points"]},
            "pointsA":points, "pointsB":points, "reference":reference,
            "cvMode":{"type":"string","enum":["edges","overlay","distance","curve","color","flow","detail"]},
            "useB":{"type":"boolean"},"selfOnly":{"type":"boolean"},
            "config":{"type":"object","description":"VRM 検査用の設定（parts、checks、groups など）"}
        }),
        &["kind"],
    );
    let recipe = object(
        json!({
            "name":{"type":"string","minLength":1,"maxLength":120},
            "type":{"type":"string","enum":["prism-inspection-recipe"]},
            "version":{"type":"integer","enum":[1]},
            "steps":{"type":"array","minItems":1,"maxItems":64,"items":step},
            "reference":reference,"fast":{"type":"boolean"},"clearCache":{"type":"boolean"}
        }),
        &["steps"],
    );

    let stage = json!({"type":"string","enum":["character","base","shape","texture","optimize","rig","vrm"],"description":"全身（既定）・素体・造形・テクスチャ・軽量化・リグ・VRM"});
    let character = json!({"type":"string","maxLength":48,"description":"作業内の登録名。省略時は共通項目だけを使用"});
    let roles = if reviewer {
        json!(["reviewer"])
    } else {
        json!(["reviewer", "judge"])
    };
    add("prism_review_brief","reviewBrief","審査依頼と報告用JSONひな形を取得。採点担当には reviewer（既定）を使い、根拠と点数を記入してください。",
        object(json!({"stage":stage,"character":character,"role":{"type":"string","enum":roles}}),&[]),true);
    add(
        "prism_list_review_characters",
        "listReviewCharacters",
        "選択中の作業で使用できるキャラクター名と追加検査項目を確認します。",
        empty.clone(),
        true,
    );
    if !reviewer {
        add("prism_get_review_criteria","getReviewCriteria","判定担当向け。全身と6工程の採点基準・合格条件を取得。審査担当には prism_review_brief を使用します。", empty.clone(), true);
        add("prism_judge_review","judgeReview","判定担当専用。依頼時の工程・キャラクターと、別の審査担当が記入した報告書を照合して合否・理由を返します。検査実行や採用は行いません。",
            object(json!({"stage":stage,"character":character,"report":{"type":"object","description":"prism_review_brief の template に書き込んだ報告書"}}),&["report"]),true);
        add("prism_set_review_character","setReviewCharacter","作業内のキャラクター別追加項目を登録または全件置換。既存分を残す場合は一覧を確認して併記してください。",
            object(json!({"character":{"type":"string","minLength":1,"maxLength":48},"criteria":{"type":"array","minItems":1,"maxItems":24,"items":{"type":"string","minLength":1,"maxLength":80}}}),&["character","criteria"]),false);
    }
    add(
        "prism_status",
        "status",
        "現在の作業とビューアの接続状態を確認します。",
        empty.clone(),
        true,
    );
    add("prism_list_models", "listModels", "作業内のモデルを一覧にします。hasMore が true なら offset に取得済み件数を指定してください。",
        object(json!({"limit":{"type":"integer","minimum":1,"maximum":500,"default":50},
                     "offset":{"type":"integer","minimum":0,"maximum":4294967295_u64,"default":0}}), &[]), true);
    add(
        "prism_model_info",
        "modelInfo",
        "指定したモデルの情報を確認します。",
        object(json!({"id":model}), &["id"]),
        true,
    );
    add(
        "prism_propose_library",
        "proposeLibrary",
        "ライブラリ構成案と AI への指示文を生成します。ファイルは変更しません。",
        object(
            json!({"method":{"type":"string","enum":["name","format"]},"request":{"type":"string","description":"追加の希望"}}),
            &[],
        ),
        true,
    );
    add(
        "prism_load_model",
        "loadModel",
        "A〜F にモデルを表示。A・B は検査対象です。同じモデルの再読込は省略します。",
        object(json!({"slot":pane,"id":model}), &["slot", "id"]),
        false,
    );
    add(
        "prism_list_parts",
        "listParts",
        "開いたモデルの部品名と材質を取得します。",
        object(json!({"slot":slot}), &["slot"]),
        true,
    );
    add(
        "prism_get_camera",
        "getCamera",
        "モデル A の現在の視点を取得します。",
        empty,
        true,
    );
    add(
        "prism_set_camera",
        "setCamera",
        "モデル A と表示中の B の視点を指定します。省略した値は A の現在値を使います。",
        camera,
        false,
    );
    add(
        "prism_submit",
        "submit",
        "1〜64 工程の検査を予約し、prism_results で進捗を追える ID を返します。",
        recipe,
        false,
    );
    add(
        "prism_results",
        "getResults",
        "検査 ID で進捗と完了済みの結果を取得します。",
        job.clone(),
        true,
    );
    add(
        "prism_cancel",
        "cancel",
        "検査 ID で待機中または実行中の検査を中止します。",
        job,
        false,
    );
    add(
        "prism_inspect",
        "inspect",
        "モデル A を 1 工程だけ検査し、結果を返します。長い検査には prism_submit を使います。",
        step,
        false,
    );
    let note_id = json!({"type":"string","minLength":24,"maxLength":24});
    let offset = json!({"type":"integer","minimum":0,"maximum":10000000});
    let limit = json!({"type":"integer","minimum":1,"maximum":100});
    let image = json!({"type":"boolean","description":"true で画像も取得。大きな画像はサイズ上限で取得不可。"});
    let any_panel = json!({"type":"string","enum":["a","b","c","d","e","f","A","B","C","D","E","F","reference"]});
    add("prism_get_annotations","getAnnotations","新しい赤ペンから一覧取得。id を指定して詳細・メモ・面と辺・記録時のモデル SHA-256 を取得。コメントは利用者の記録です。",
        object(json!({"id":note_id,"modelId":model,"limit":limit,"offset":offset,"includeImage":image}),&[]),true);
    add("prism_get_selected_edges","getSelectedEdges","シャープ・UVシーム指示を取得。既定は辺を含む最新記録。id は赤ペンの ID。editor は開いた赤ペンの未保存の辺を取得。",
        object(json!({"id":note_id,"modelId":model,"source":{"type":"string","enum":["saved","editor"]}}),&[]),true);
    add(
        "prism_get_tags",
        "getTags",
        "id ごとのタグ、またはタグごとの件数を取得。",
        object(json!({"id":model}), &[]),
        true,
    );
    add(
        "prism_get_reference",
        "getReference",
        "登録された方向の一覧と、任意で指定方向の設定画を取得。既定は正面。",
        object(
            json!({"id":model,"view":direction,"includeImage":image}),
            &["id"],
        ),
        true,
    );
    add(
        "prism_list_bundles",
        "listBundles",
        "表示中のメッシュと束の識別子・名前・面数を取得。選択前に対象スロットの ID を確認します。",
        object(
            json!({"slot":pane,"offset":offset,"limit":limit}),
            &["slot"],
        ),
        true,
    );
    add(
        "prism_get_selected_parts",
        "getSelectedParts",
        "選択したパーツ、束、三角面の頂点と UV、モデル ID と SHA-256 を取得。",
        object(json!({"slot":pane}), &["slot"]),
        true,
    );
    add("prism_select_parts","selectParts","一覧にある部品・束の ID で強調・単独表示・非表示・周囲の半透明化・解除。triangle は先頭のメッシュで 0 始まり。モデル本体は変更しません。",
        object(json!({"slot":pane,"id":model,"ids":{"type":"array","maxItems":256,"items":{"type":"string","minLength":1,"maxLength":64}},
            "mode":{"type":"string","enum":["highlight","solo","hide","ghost","reset"]},"triangle":offset}),&["slot","mode"]),false);
    add(
        "prism_get_layout",
        "getLayout",
        "表示中のモデルと設定画、表示モード、視点、配置と選択状態を取得。",
        object(json!({}), &[]),
        true,
    );
    add("prism_set_layout","setLayout","表示する枠と順序を指定。表示中のモデルや設定画は open に含まれなければ閉じます。省略した設定は維持。",
        object(json!({"mode":{"type":"string","enum":["strip","split","quad"]},
            "open":{"type":"array","maxItems":7,"items":any_panel},"order":{"type":"array","maxItems":7,"items":any_panel},
            "bottom":any_panel,"height":{"type":"integer","minimum":30,"maximum":70},"linked":{"type":"boolean"}}),&[]),false);
    add("prism_set_display","setDisplay","表示モードと方向を変更。表示対象は A〜F。カメラ連動時は開いている全モデルが同じ方向を向きます。",
        object(json!({"slot":pane,"mode":{"type":"string","enum":["texture","clay","triangle","skeleton","normal","relief","quad","bundles","uv","uvChecker"]},"view":direction,
            "uvChannel":{"type":"string","enum":["uv","uv1","uv2","uv3"]},"checkerRepeat":{"type":"integer","enum":[1,2,4,8]}}),&["slot"]),false);
    add(
        "prism_capture_view",
        "captureView",
        "指定した開いている枠の現在の表示だけを PNG 画像として取得。端末の画面全体は含みません。",
        object(
            json!({"slot":any_panel,"size":{"type":"integer","minimum":64,"maximum":1600}}),
            &["slot"],
        ),
        true,
    );
    add("prism_get_memory","getMemory","表示中のメモリの概算、共有による節約量、GPU リソース数を取得。プロセス全体と実 VRAM は対象外。",
        object(json!({}),&[]),true);
    add("prism_compare_changes","compareChanges","A の修正前モデルと B の修正後モデルの変位を比較。変更点と最大変位を返し、B に色で表示。reset で解除。",
        object(json!({"thresholdMm":{"type":"number","minimum":0,"maximum":100000},"show":{"type":"boolean"},"reset":{"type":"boolean"}}),&[]),false);
    add("prism_present","present","AI のバックグラウンド画面をユーザーに表示し、その操作を引き渡します。表示したウィンドウはユーザーが閉じるまで残ります。",object(json!({}),&[]),false);
    add("prism_bridge","bridge","登録済みの Blender または Angelo を起動。export で専用 GLB を新規出力、resolve で元の面や辺を照合、apply で選択・シーム・シャープを別名の .blend に保存。既存ファイルは上書きしません。source/out は作業ルートからの相対パス、id はモデル ID。resolve/apply は reviewId または selection の片方を指定。",
        object(json!({"engine":{"type":"string","enum":["blender","angelo"]},"operation":{"type":"string","enum":["export","resolve","apply"]},
            "source":{"type":"string","minLength":1,"maxLength":1024},"id":model,"slot":pane,"reviewId":note_id,
            "selection":{"type":"object","description":"prism_get_selected_parts が返したオブジェクト、または検証用の元番号指定"},
            "out":{"type":"string","minLength":1,"maxLength":1024}}),&["engine","operation","source","id"]),false);
    if reviewer {
        tools.retain(|t| {
            !matches!(
                t.method,
                "bridge" | "getAnnotations" | "getSelectedEdges" | "getLiveEdges"
            )
        });
    }
    tools
}

// Enforce the structural constraints in the schemas above before dispatching.
fn validate(schema: &Value, value: &Value, field: &str) -> Result<()> {
    let kind = &schema["type"];
    let valid = match kind.as_str() {
        Some("object") => value.is_object(),
        Some("array") => value.is_array(),
        Some("number") => value.is_number(),
        Some("integer") => value.is_i64() || value.is_u64(),
        Some("boolean") => value.is_boolean(),
        Some("string") => value.is_string(),
        _ => false,
    };
    ensure!(valid, "{field} の型は {kind} です。");
    if let Some(choices) = schema["enum"].as_array() {
        ensure!(
            choices.contains(value),
            "{field} は {} から指定してください。",
            schema["enum"]
        );
    }
    match value {
        Value::Object(fields) if schema["additionalProperties"] == false => {
            for key in schema["required"].as_array().into_iter().flatten() {
                ensure!(
                    fields.contains_key(key.as_str().unwrap()),
                    "{field} に {key} が必要です。"
                );
            }
            for (key, item) in fields {
                let sub = &schema["properties"][key];
                ensure!(!sub.is_null(), "{field} に未対応の項目があります。");
                validate(sub, item, &format!("{field}.{key}"))?;
            }
        }
        Value::Array(items) => {
            let n = items.len() as u64;
            ensure!(
                schema["minItems"].as_u64().is_none_or(|min| n >= min)
                    && schema["maxItems"].as_u64().is_none_or(|max| n <= max),
                "{field} の要素数を確認してください。"
            );
            for (i, item) in items.iter().enumerate() {
                validate(&schema["items"], item, &format!("{field}[{i}]"))?;
            }
        }
        Value::Number(n) => {
            let x = n.as_f64().unwrap();
            ensure!(
                schema["minimum"].as_f64().is_none_or(|min| x >= min)
                    && schema["maximum"].as_f64().is_none_or(|max| x <= max),
                "{field} が範囲外です。"
            );
        }
        Value::String(s) => {
            let len = s.chars().count() as u64;
            ensure!(
                schema["minLength"]
                    .as_u64()
                    .is_none_or(|min| len >= min && !s.trim().is_empty())
                    && schema["maxLength"].as_u64().is_none_or(|max| len <= max),
                "{field} の長さを確認してください。"
            );
            if field == "arguments.id" {
                ensure!(
                    !s.contains(['\\', ':', '\0'])
                        && s.split('/').all(|v| !matches!(v, "" | "." | "..")),
                    "一覧または検査の ID を指定してください。"
                );
            }
            if field.ends_with(".reference") {
                let body = s
                    .strip_prefix("data:image/png;base64,")
                    .or_else(|| s.strip_prefix("data:image/jpeg;base64,"))
                    .unwrap_or_default();
                let bytes = body.trim_end_matches('=');
                ensure!(
                    !bytes.is_empty()
                        && body.len().is_multiple_of(4)
                        && body.len() - bytes.len() <= 2
                        && bytes
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/')),
                    "{field} は PNG または JPEG の base64 データ URL を指定してください。"
                );
            }
        }
        _ => {}
    }
    Ok(())
}

fn execute(
    tool: &Tool,
    mut args: Value,
    call: &mut impl FnMut(&str, Value) -> Result<Value>,
) -> Result<Value> {
    validate(&tool.definition["inputSchema"], &args, "arguments")?;
    if let Some(Value::String(slot)) = args.get_mut("slot") {
        slot.make_ascii_lowercase();
    }
    if tool.method == "listModels" {
        let offset = args["offset"].as_u64().unwrap_or(0) as usize;
        let limit = args["limit"].as_u64().unwrap_or(50) as usize;
        let Value::Array(rows) = call(tool.method, json!({}))? else {
            anyhow::bail!("モデル一覧を取得できませんでした。");
        };
        let total = rows.len();
        let models: Vec<_> = rows.into_iter().skip(offset).take(limit).collect();
        return Ok(
            json!({"models":models,"total":total,"offset":offset,"hasMore":offset.saturating_add(limit)<total}),
        );
    }
    call(tool.method, args)
}

fn error(id: &Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc":"2.0","id":id,"error":{"code":code,"message":message}})
}

fn tool_result(outcome: Result<Value>) -> Value {
    let value = match outcome {
        Ok(value) => value,
        Err(e) => return json!({"isError":true,"content":[{"type":"text","text":e.to_string()}]}),
    };
    let mut value = value;
    let image = value.as_object_mut().and_then(|obj| obj.remove("preview"));
    let mut result = json!({"content":[{"type":"text","text":value.to_string()}],"isError":false});
    if let Some(mut img) = image {
        if img["data"].is_string() && img["mimeType"].is_string() {
            img["type"] = json!("image");
            result["content"].as_array_mut().unwrap().push(img);
        }
    }
    if value.is_object() {
        result["structuredContent"] = value;
    } else {
        result["structuredContent"]["result"] = value;
    }
    result
}

#[derive(PartialEq)]
enum Phase {
    New,
    Initializing,
    Ready,
}

struct Session {
    phase: Phase,
    tools: Vec<Tool>,
}

impl Session {
    fn respond(
        &mut self,
        mut message: Value,
        call: &mut impl FnMut(&str, Value) -> Result<Value>,
    ) -> Option<Value> {
        let invalid = || Some(error(&Value::Null, -32600, "Invalid request"));
        if message["jsonrpc"] != "2.0" {
            return invalid();
        }
        if message.get("result").is_some() || message.get("error").is_some() {
            // We never issue requests to the client. Do not reply to replies.
            return None;
        }
        let Some(method) = message["method"].as_str() else {
            return invalid();
        };
        let Some(id) = message.get("id") else {
            if method == "notifications/initialized"
                && self.phase == Phase::Initializing
                && message.get("params").is_none_or(Value::is_object)
            {
                self.phase = Phase::Ready;
            }
            return None;
        };
        if !id.is_string() && !id.is_i64() && !id.is_u64() {
            return invalid();
        }
        let id = id.clone();
        let bad_params = || Some(error(&id, -32602, "Invalid params"));
        if message.get("params").is_some_and(|v| !v.is_object()) {
            return bad_params();
        }
        let params = &message["params"];
        let meta = &params["_meta"];
        let versions = || {
            std::iter::once(MODERN)
                .chain(LEGACY.iter().copied())
                .collect::<Vec<_>>()
        };
        let server = json!({"name":"prism-d","version":env!("CARGO_PKG_VERSION")});
        let capabilities = json!({"tools":{}});
        // 2026-07-28 clients send their version on each request. They do not
        // change the handshake state for older clients.
        let modern = meta.get("io.modelcontextprotocol/protocolVersion");
        if let Some(version) = modern {
            if !version.is_string() {
                return bad_params();
            }
            if version != MODERN {
                let mut reply = error(&id, -32022, "Unsupported protocol version");
                reply["error"]["data"] = json!({"supported":versions(),"requested":version});
                return Some(reply);
            }
            if !meta["io.modelcontextprotocol/clientCapabilities"].is_object() {
                return bad_params();
            }
        }
        let modern = modern.is_some();
        let mut result = match method {
            "ping" => json!({}),
            "server/discover" if modern => {
                json!({"supportedVersions":versions(),"capabilities":capabilities})
            }
            "initialize" if !modern && self.phase == Phase::New => {
                let Some(requested) = params["protocolVersion"].as_str() else {
                    return bad_params();
                };
                let version = if LEGACY.contains(&requested) {
                    requested
                } else {
                    LEGACY[0]
                };
                self.phase = Phase::Initializing;
                json!({"protocolVersion":version,"serverInfo":server,"capabilities":capabilities})
            }
            "initialize" => return Some(error(&id, -32600, "Unexpected initialize")),
            "tools/list" | "tools/call" if !modern && self.phase != Phase::Ready => {
                return Some(error(&id, -32002, "Server not initialized"));
            }
            "tools/list" => {
                if params.get("cursor").is_some() {
                    return bad_params();
                }
                json!({"tools":self.tools.iter().map(|t|&t.definition).collect::<Vec<_>>()})
            }
            "tools/call" => {
                let Some(name) = params["name"].as_str() else {
                    return bad_params();
                };
                let Some(tool) = self.tools.iter().find(|t| t.definition["name"] == name) else {
                    return Some(error(&id, -32602, "Unknown tool"));
                };
                let args = match message["params"].get_mut("arguments") {
                    Some(v) if v.is_object() => v.take(),
                    Some(_) => return bad_params(),
                    None => json!({}),
                };
                tool_result(execute(tool, args, call))
            }
            _ => return Some(error(&id, -32601, "Method not found")),
        };
        if modern {
            result["resultType"] = json!("complete");
            result["_meta"]["io.modelcontextprotocol/serverInfo"] = server;
        }
        let mut reply = json!({"jsonrpc":"2.0","id":id});
        reply["result"] = result;
        Some(reply)
    }
}

fn send(writer: &mut impl Write, mut reply: Value) -> io::Result<()> {
    let mut data = serde_json::to_vec(&reply)?;
    // Large reports can fit as text alone. Never emit truncated JSON.
    if data.len() > OUTPUT {
        if let Some(result) = reply["result"].as_object_mut() {
            result.remove("structuredContent");
            data.clear();
            serde_json::to_writer(&mut data, &reply)?;
        }
        if data.len() > OUTPUT {
            data = serde_json::to_vec(&error(&reply["id"], -32603, "Response exceeds 8 MiB"))?;
        }
    }
    writer.write_all(&data)?;
    writer.write_all(b"\n")?;
    writer.flush()
}

fn serve(
    reviewer: bool,
    mut reader: impl BufRead,
    mut writer: impl Write,
    call: &mut impl FnMut(&str, Value) -> Result<Value>,
) -> io::Result<()> {
    let mut session = Session {
        phase: Phase::New,
        tools: tools(reviewer),
    };
    let mut line = Vec::new();
    loop {
        line.clear();
        // Bound allocation even when a client sends a stream without a newline.
        if reader
            .by_ref()
            .take((INPUT + 2) as u64)
            .read_until(b'\n', &mut line)?
            == 0
        {
            return Ok(());
        }
        let complete = line.ends_with(b"\n");
        if complete {
            line.pop();
            if line.ends_with(b"\r") {
                line.pop();
            }
        }
        if line.len() > INPUT {
            if !complete {
                reader.skip_until(b'\n')?;
            }
            send(
                &mut writer,
                error(&Value::Null, -32600, "Request exceeds 1 MiB"),
            )?;
            continue;
        }
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let reply = match serde_json::from_slice(&line) {
            Ok(message) => session.respond(message, call),
            Err(_) => Some(error(&Value::Null, -32700, "Parse error")),
        };
        if let Some(response) = reply {
            send(&mut writer, response)?;
        }
    }
}

pub fn run(reviewer: bool, mut call: impl FnMut(&str, Value) -> Result<Value>) -> Result<()> {
    match serve(reviewer, io::stdin().lock(), io::stdout().lock(), &mut call) {
        Err(e) if e.kind() == io::ErrorKind::BrokenPipe => Ok(()),
        other => other.map_err(Into::into),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn exchange(
        requests: &[Value],
        mut call: impl FnMut(&str, Value) -> Result<Value>,
    ) -> Vec<Value> {
        let input = requests
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\r\n");
        let mut output = Vec::new();
        serve(false, input.as_bytes(), &mut output, &mut call).unwrap();
        String::from_utf8(output)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    fn init(version: &str) -> Value {
        json!({"jsonrpc":"2.0","method":"initialize","id":0,"params":{
            "protocolVersion":version,"capabilities":{},"clientInfo":{"name":"test","version":"1"}
        }})
    }

    fn ready() -> Value {
        json!({"jsonrpc":"2.0","method":"notifications/initialized"})
    }

    fn request(id: i32, name: &str, args: Value) -> Value {
        json!({"jsonrpc":"2.0","method":"tools/call","id":id,"params":{"name":name,"arguments":args}})
    }

    #[test]
    fn grading_isolated_reviewer_cannot_discover_or_call_judgment() {
        let tools = tools(true);
        let brief = tools.iter().find(|t| t.method == "reviewBrief").unwrap();
        assert!(execute(brief, json!({"role":"judge"}), &mut |_, _| unreachable!()).is_err());
        for method in [
            "getReviewCriteria",
            "judgeReview",
            "setReviewCharacter",
            "bridge",
            "getAnnotations",
            "getSelectedEdges",
        ] {
            assert!(!tools.iter().any(|t| t.method == method));
        }
        assert!(tools.iter().any(|t| t.method == "inspect"));
    }

    #[test]
    fn handshake_notifications_and_tool_list() {
        let list = json!({"jsonrpc":"2.0","method":"tools/list","id":"tools"});
        let replies = exchange(
            &[
                list.clone(),
                init("unknown"),
                list.clone(),
                ready(),
                list,
                json!({"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":7}}),
                json!({"jsonrpc":"2.0","method":"tools/call","params":{"name":"prism_status"}}),
                json!({"jsonrpc":"2.0","method":"ping","id":42}),
                json!({"jsonrpc":"2.0","method":"eval","id":43}),
            ],
            |_, _| panic!("no application calls expected"),
        );
        assert_eq!(replies.len(), 6);
        assert_eq!(replies[0]["error"]["code"], -32002);
        assert_eq!(replies[1]["result"]["protocolVersion"], LEGACY[0]);
        assert_eq!(replies[2]["error"]["code"], -32002);
        assert_eq!(replies[3]["id"], "tools");
        let tools = replies[3]["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 32);
        assert!(tools
            .iter()
            .all(|t| t["inputSchema"]["additionalProperties"] == false
                && t["annotations"]["openWorldHint"] == false));
        assert_eq!(replies[4], json!({"jsonrpc":"2.0","id":42,"result":{}}));
        assert_eq!(replies[5]["error"]["code"], -32601);
    }

    #[test]
    fn per_request_protocol_and_negotiation() {
        let meta = json!({"io.modelcontextprotocol/protocolVersion":MODERN,"io.modelcontextprotocol/clientCapabilities":{}});
        let mut discover =
            json!({"jsonrpc":"2.0","method":"server/discover","id":1,"params":{"_meta":meta}});
        let mut status = request(2, "prism_status", json!({}));
        status["params"]["_meta"] = meta;
        let first = discover.clone();
        discover["params"]["_meta"]["io.modelcontextprotocol/protocolVersion"] = json!("unknown");
        let replies = exchange(&[first, status, discover], |method, args| {
            assert_eq!(method, "status");
            assert_eq!(args, json!({}));
            Ok(json!({"connected":true}))
        });
        assert_eq!(replies[0]["result"]["supportedVersions"][0], MODERN);
        assert_eq!(replies[1]["result"]["resultType"], "complete");
        assert_eq!(replies[1]["result"]["structuredContent"]["connected"], true);
        assert_eq!(replies[2]["error"]["code"], -32022);
    }

    #[test]
    fn project_only_dispatch_pagination_and_failures() {
        let replies = exchange(
            &[
                init("2025-06-18"),
                ready(),
                request(1, "prism_list_models", json!({"limit":1,"offset":1})),
                request(
                    2,
                    "prism_load_model",
                    json!({"id":"素体/v2/a.glb","slot":"A"}),
                ),
                request(
                    3,
                    "prism_submit",
                    json!({"steps":[{"kind":"mesh"},{"kind":"layers","view":{"yaw":90}}]}),
                ),
                request(4, "prism_results", json!({"id":"gone"})),
                request(
                    5,
                    "prism_load_model",
                    json!({"id":"../model.glb","slot":"a"}),
                ),
                request(6, "prism_model_info", json!({"id":"C:\\temp\\model.glb"})),
                request(
                    7,
                    "prism_submit",
                    json!({"steps":[{"kind":"compare","reference":"https://example.org/ref.png"}]}),
                ),
                request(8, "prism_status", json!({"project":"other"})),
                request(9, "prism_set_camera", json!({"pitch":91})),
                request(10, "prism_inspect", json!({"kind":"mesh","script":"1+1"})),
                request(11, "prism_list_models", json!({"limit":0})),
                request(12, "prism_eval", json!({})),
                request(13, "prism_inspect", json!([])),
            ],
            |method, args| match method {
                "listModels" => {
                    assert_eq!(args, json!({}));
                    Ok(json!([{"id":"root.glb"},{"id":"素体/v2/a.glb"},{"id":"last.vrm"}]))
                }
                "loadModel" => {
                    assert_eq!(args, json!({"id":"素体/v2/a.glb","slot":"a"}));
                    Ok(args)
                }
                "submit" => {
                    assert_eq!(args["steps"][0]["kind"], "mesh");
                    Ok(json!({"id":"job"}))
                }
                "getResults" => anyhow::bail!("検査が見つかりません。\nID を確認してください。"),
                _ => panic!("unexpected dispatch: {method}"),
            },
        );
        assert_eq!(replies.len(), 14);
        assert_eq!(replies[0]["result"]["protocolVersion"], "2025-06-18");
        assert_eq!(
            replies[1]["result"]["structuredContent"],
            json!({"models":[{"id":"素体/v2/a.glb"}],"total":3,"offset":1,"hasMore":true})
        );
        assert_eq!(replies[2]["result"]["structuredContent"]["slot"], "a");
        assert_eq!(replies[3]["result"]["structuredContent"]["id"], "job");
        for reply in &replies[4..12] {
            assert_eq!(reply["result"]["isError"], true, "{reply}");
        }
        for reply in &replies[12..] {
            assert_eq!(reply["error"]["code"], -32602);
        }
    }

    #[test]
    fn malformed_and_long_lines_do_not_corrupt_next_message() {
        let input = format!(
            "{{\n{}\n{{\"jsonrpc\":\"2.0\",\"method\":\"ping\",\"id\":1}}\n",
            "x".repeat(INPUT + 1000)
        );
        let mut output = Vec::new();
        serve(
            false,
            input.as_bytes(),
            &mut output,
            &mut |_, _| unreachable!(),
        )
        .unwrap();
        let replies: Vec<Value> = String::from_utf8(output)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(replies.len(), 3);
        assert_eq!(replies[0]["error"]["code"], -32700);
        assert_eq!(replies[1]["error"]["code"], -32600);
        assert_eq!(replies[2]["id"], 1);
    }
}
