# PRISM-D を AI に操作してもらう

## 最初の接続

1. 配布フォルダの **PRISM-D.exe** を開き、サイドバーで作業を選びます。AI が対象を取り違えないように、名前の付いた作業では **AI 接続 → 現在の作業だけに接続する** を選ぶと便利です。
2. **Blender・Angelo と連携する** を展開して、使う制作アプリの実行ファイルを選びます。両方指定できます。閲覧・比較だけなら省略できます。
3. **Codex** または **Claude Code** を選び、コピーした登録コマンドを PowerShell で一度実行します。別の MCP クライアントには JSON も使えます。旧版を登録済みなら、同名の登録を新しい設定に更新します。自動でユーザー全体の設定を書き換える処理はありません。
4. 新しい AI セッションで「PRISM-D の接続状態、作業名、利用できる制作アプリを確認して」と依頼します。AI は `prism_status` の `project` と `engines`、`prism_list_models` の ID を確認します。

パスと作業 ID は登録時のものです。実行ファイルの移動、別作業への固定、制作アプリの変更後は登録を更新します。対象作業を固定しない場合、PRISM-D の起動中は選択中の作業、終了中は標準ライブラリが対象です。

## AI 検査と採点基準

画面上部の **AI 検査基準** で採点方式を選び、**AI への指示をコピー** を押します。AI は `prism_get_review_criteria` で同じ基準を取得できます。ツールは読み取り専用です。コピーや基準の取得で検査・採点・モデル変更は始まりません。

- **5視点（標準）** では正面、左45°、右45°、左横、右横を個別に採点します。背面も検査します。
- **全身11項目** は全身の部位や質感、設定画との一致、書き出しを項目別に評価する場合に使います。
- どちらも各100点満点で全項目90点以上、重大な破綻と対象範囲の未確認がともに0件で合格です。平均点による相殺はしません。旧R13の顔と髪の配点は参考資料です。

独立した担当が初見の所見を記録した後、資料と照合します。計測値は箇所の特定に使い、外見の点数に直接換算しません。審査結果には対象版と範囲、点数（`scores`）、重大な破綻（`critical`）、未確認（`unchecked`）、所見と理由（`note`）を含めます。軽微な指摘は再現条件と影響を記録し、採用は利用者が判断します。

## そのまま使える依頼例

> Hair の修正前と修正後を比較して。対象の版が不明なら先にファイル名を確認して。A に修正前、B に修正後、C に UV、D に変更箇所の斜め表示を並べて。0.4 mm を超える部分と最大変位を示し、最後に比較画面を私に見せて。モデルは変更しないで。

> 最新の赤ペンを読み、指定した辺と対象ファイルの一致を確認して。Angelo でシャープと UV シームを新しい .blend にだけ反映して。元の .blend は残し、照合できない場合は止めて理由を教えて。

> モデルを束ごとに色分けして。気になる束だけを強調した 3D と UV を並べて、正面の設定画も開いておいて。

## AI が行う処理

| 段階 | MCP 操作 |
| --- | --- |
| 検査基準の確認 | `prism_get_review_criteria` で標準の `views` または全身の `character` と共通の合格条件を確認 |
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
