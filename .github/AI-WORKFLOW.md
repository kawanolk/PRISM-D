# PRISM-D を AI に操作してもらう

## 最初の接続

1. 配布フォルダの **PRISM-D.exe** を開き、サイドバーで作業を選びます。AI が対象を取り違えないように、名前の付いた作業では **AI 接続 → 現在の作業だけに接続する** を選ぶと便利です。
2. **Blender・Angelo と連携する** を展開して、使う制作アプリの実行ファイルを選びます。両方指定できます。閲覧・比較だけなら省略できます。
3. **Codex** または **Claude Code** を選び、コピーした登録コマンドを PowerShell で一度実行します。別の MCP クライアントには JSON も使えます。旧版を登録済みなら、同名の登録を新しい設定に更新します。自動でユーザー全体の設定を書き換える処理はありません。
4. 新しい AI セッションで「PRISM-D の接続状態、作業名、利用できる制作アプリを確認して」と依頼します。AI は `prism_status` の `project` と `engines`、`prism_list_models` の ID を確認します。

パスと作業 ID は登録時のものです。実行ファイルの移動、別作業への固定、制作アプリの変更後は登録を更新します。対象作業を固定しない場合、PRISM-D の起動中は選択中の作業、終了中は標準ライブラリが対象です。

## AI 検査と採点基準

画面上部の **AI 検査基準** で工程を選びます。全身は基本11項目に正面の顔と髪の再現度を加えた13項目です。工程別の表は素体、造形、テクスチャ、軽量化、リグ、VRMの6種類です。各表で正面、左45°、右45°、左横、右横の5視点と背面を確認します。各方向の所見を、部位や品質ごとに採点する根拠として使います。

**新規** からキャラクター名と追加項目を1行に1つ入力します。最大24項目まで作業ごとに保存でき、選択中の表と重複する項目は1度だけ採点します。作業内の保存先は `ReviewNotes/PrismCharacters.json` です。AI が登録する場合は先に `prism_list_review_characters` で確認し、`prism_set_review_character` に名前と残す項目すべてを渡します。

### 審査担当と判定担当の分け方

1. 調整担当が対象の版、工程、資料、適用範囲を指定し、制作や修正に関わっていない新しい担当に **審査AI用にコピー** の内容を渡します。過去の点数や判定、合格条件は渡しません。
2. 審査担当は実物を多方向から見て、初見の所見を記録してから資料と照合します。方向別の根拠・項目別の点数・改善案を記録し、指定のJSONひな形を埋めます。動作は実際の再生で確認し、実施できないものは未確認として残します。
3. 別の担当に **判定AI用にコピー** の内容と記入済みの報告書を渡します。判定担当は対象版、画像と根拠の対応、所見の妥当性を確認し、`prism_judge_review` を呼びます。画面の **審査報告から合否を確認** にJSONを貼って同じ条件で確認できます。未記入のひな形は合格になりません。
4. 全項目90点以上（各100点）、S0〜S2が0件、適用範囲内の未確認が0件で合格です。平均点による相殺はしません。S3は記録して進めます。修正後は同じ箇所と影響する部位を再確認します。AI判定と利用者による採用は別です。

**AI 接続 → 審査AI専用にする** を選ぶと専用の `prism-d-reviewer` 接続が生成されます。審査担当のセッションではこの接続だけを有効にします。通常の判定担当と同じセッションを共有すると過去の会話や他のツールから情報が伝わるため、別のセッションを使います。登録を変更しない場合は、審査用の指示文のみを渡す方法もあります。

### 連携するツール

- 通常接続の起動引数は `--mcp`、審査専用の起動引数は `--mcp --reviewer` です。専用接続は判定・合格条件の取得・キャラクター設定・赤ペン履歴・制作アプリ連携を公開しません。PRISM-D 以外のツールやファイルの権限は変わりません。
- `prism_review_brief` は `stage` に `character`（既定）、`base`、`shape`、`texture`、`optimize`、`rig`、`vrm` を指定します。追加項目を使う場合は `character` に登録名を指定します。担当は `role` で選びます。既定は `reviewer`、通常接続では `judge` も指定できます。
- 報告用の `template` にある `stage` と `character` は変えず、`version`、`firstLook`、`views`、`scores`、`issues`、`unchecked`、`note` を記入します。指摘の例は `{"severity":"S2","detail":"左横から見ると袖口のUVがねじれる。画像Bの手首付近"}` です。所見の根拠と改善時の加点見込みも添えます。
- `prism_judge_review` は依頼時の `stage`、`character` と提出された `report` を受け取り、`passed`、`reasons`、`counts` を返します。条件の照合だけを行います。見た目の採点、証拠の真正性の確認、外部AIの起動、モデルの編集・採用は行いません。
- 平面UVの確認は `prism_set_display` の `mode` に `uv`、立体上のうねりやねじれには `uvChecker` を指定します。後者は `uvChannel`（uv〜uv3）、`checkerRepeat`（1・2・4・8）で表示を調整できます。

## そのまま使える依頼例

> Hair の修正前と修正後を比較して。対象の版が不明なら先にファイル名を確認して。A に修正前、B に修正後、C に UV、D に変更箇所の斜め表示を並べて。0.4 mm を超える部分と最大変位を示し、最後に比較画面を私に見せて。モデルは変更しないで。

> 最新の赤ペンを読み、指定した辺と対象ファイルの一致を確認して。Angelo でシャープと UV シームを新しい .blend にだけ反映して。元の .blend は残し、照合できない場合は止めて理由を教えて。

> モデルを束ごとに色分けして。気になる束だけを強調した 3D と UV を並べて、正面の設定画も開いておいて。

## AI が行う処理

| 段階 | MCP 操作 |
| --- | --- |
| 検査基準の確認 | `prism_review_brief` で担当別の依頼を取得。判定担当は `prism_get_review_criteria` と `prism_judge_review` を使用 |
| 対象の確認 | `prism_status`、`prism_list_models`、`prism_model_info`、`prism_get_tags` |
| 指示の取得 | `prism_get_annotations` で履歴を確認し、ID を指定して詳細を再取得。`prism_get_selected_edges` で辺だけを抽出。`prism_get_reference` で方向別の資料を確認 |
| 形状の特定 | `prism_load_model`、`prism_list_bundles`、`prism_select_parts`、`prism_get_selected_parts`。取得した SHA-256 と作業内のモデル ID を照合 |
| 制作データと照合 | `prism_bridge` で確認用 GLB を書き出し、`resolve` で元 ID を照合。編集依頼があるときだけ `apply` で選択や辺の設定を別名保存 |
| 比較 | `prism_compare_changes` で変位を取得。検査には `prism_inspect` または `prism_submit` と `prism_results` を使用 |
| 結果の提示 | `prism_set_layout`、`prism_set_display` で表示を整え、`prism_capture_view` で表示を確認。`prism_present` を最後に呼ぶと、バックグラウンド画面を利用者に引き渡せます |

画面が必要になったときに Windows 版を起動します。すでに利用者が開いている場合はその画面を使います。AI が自分で開いた検査画面は検査終了時に閉じるため、数値検査を先に済ませ、最後に表示を整えて `prism_present` を実行します。一度引き渡した画面は AI の切断後も開いたままです。

### 画面を作る例

以下は各ツールの呼び出し例を順に並べたものです。ID は対象作業で一覧から取得し、実際の名前に置き換えます。変更部品の選択には `prism_list_bundles` の ID と、対象モデル内の三角形番号を使います。

```json
[
  {"name":"prism_load_model","arguments":{"slot":"a","id":"Hair_v01.glb"}},
  {"name":"prism_load_model","arguments":{"slot":"b","id":"Hair_v02.glb"}},
  {"name":"prism_load_model","arguments":{"slot":"c","id":"Hair_v02.glb"}},
  {"name":"prism_load_model","arguments":{"slot":"d","id":"Hair_v02.glb"}},
  {"name":"prism_set_layout","arguments":{"mode":"quad","open":["a","b","c","d"],"linked":false}},
  {"name":"prism_set_display","arguments":{"slot":"a","mode":"bundles","view":"front"}},
  {"name":"prism_set_display","arguments":{"slot":"c","mode":"uv"}},
  {"name":"prism_set_display","arguments":{"slot":"d","mode":"clay","view":"frontLeft"}},
  {"name":"prism_compare_changes","arguments":{"thresholdMm":0.4,"show":true}},
  {"name":"prism_capture_view","arguments":{"slot":"b","size":1024}},
  {"name":"prism_present","arguments":{}}
]
```

### 制作アプリに渡す例

信頼できる作業フォルダでのみ使ってください。モデル側の ID はモデル保存先を起点にします。通常の場合、次の `review.glb` は実際には `Models/review.glb` です。入力と出力の .blend は作業フォルダを起点にします。**同じ元ファイルから書き出した専用 GLB** が必要です。

```json
{"engine":"angelo","operation":"export","source":"hair.blend","id":"review.glb"}
```

この GLB を表示して作成した赤ペンの ID を履歴から選び、次のように `prism_bridge` に渡します。

```json
{"engine":"angelo","operation":"resolve","source":"hair.blend","id":"review.glb","slot":"a","reviewId":"20261230-120000-abcd1234"}
```

照合できたら、編集依頼に応じて `operation` を `apply` にし、`out` に新しい .blend 名を追加します。赤ペンの代わりに `selection` に `prism_get_selected_parts` の応答本体を渡す方法もあります。両方は同時に指定しません。既存ファイルへの上書き、任意のコード実行、ファイル削除のツールはありません。

この連携で自動反映するのは選択、シャープ、シームです。モデリング、UV の再展開、リグの修正は別の制作工程です。制作アプリで保存していない変更は取得できません。専用 GLB の仕様は [制作アプリ連携](BRIDGE.md)、各ツールの一覧は [デスクトップ版の使い方](DESKTOP.md) にあります。
