# Blender・Angelo と PRISM-D の面・辺を対応させる

AI は `scripts/prism_bridge.py` を対象アプリのバックグラウンドで実行します。利用者は PRISM-D でモデルを確認し、必要な面を選択するか、赤ペンでシャープと UV 分割を指示します。元の `.blend` は維持され、指示の反映先は新しい `.blend` に限られます。

| 操作 | 結果 |
|---|---|
| `export` | 元オブジェクト・頂点・辺・面の番号を記録した確認用 GLB を新規作成 |
| `resolve` | 元ファイルと GLB を照合し、対象と座標を JSON で返す。ファイルは作成しない |
| `apply` | 同じ照合後に選択と辺の指示を反映し、指定した別名で保存 |

## AI が実行する手順

例では、PRISM-D で開いた作業フォルダに `model.blend` と `Models` フォルダがあり、配布フォルダから PowerShell で実行します。信頼できる制作ファイルをオブジェクトモードで保存してください。開いている制作アプリや未保存の編集状態には接続しません。

```powershell
$engine = 'C:\Program Files\Blender Foundation\Blender 5.3\blender.exe'
# Angelo の場合は上の値を Angelo.exe の絶対パスに変更
$project = 'D:\Art\Sample'
$script = (Resolve-Path .\scripts\prism_bridge.py).Path
$launch = @('--background','--factory-startup','--disable-autoexec',
            '--python-exit-code','2','--python',$script,'--')
$model = @('--project',$project,'--source','model.blend','--glb','Models/check.glb')
& $engine @launch export @model
```

成功時は終了コードが 0 になり、標準出力のうち `PRISM_BRIDGE ` で始まる 1 行に JSON が入ります。制作アプリの起動ログと区別して読み取ってください。`id` は作業内のモデル ID、`sha256` は GLB、`sourceSha256` は元の制作ファイルのハッシュです。`objects` にオブジェクト ID と元のオブジェクト名・メッシュ名があります。

1. PRISM-D で `check.glb` を A に表示し、面を選択します。
2. AI が `prism_get_selected_parts` の結果を取得し、`resolve` で対象を確認します。次の例は、すでに開いているデスクトップ版から同じ JSON を取得します。

```powershell
.\PRISM-D.exe --api getSelectedParts --json '{"slot":"a"}' |
    & $engine @launch resolve @model --input - --slot A
```

3. 赤ペンで辺を指定し、保存します。`prism_get_selected_edges` は既定で辺を含む最新の記録を返します。`prism_get_annotations` に記録 ID を指定して詳細を取得する方法もあります。AI は処理対象の記録 ID、モデル ID、SHA-256 とパネルを確認します。

```powershell
.\PRISM-D.exe --api getSelectedEdges |
    & $engine @launch resolve @model --input - --slot A
```

4. AI が同じ記録で `apply` を実行します。`--input` に作業内の JSON ファイルを指定するときは、実際の記録 ID を使ってください。以下は保存済みの記録を指定する例です。

```powershell
$note = 'ReviewNotes/20261230-120000-abcd1234/Note.json'
& $engine @launch apply @model --input $note --slot A --out model-edges.blend
```

面選択の JSON でも同じ `apply` 操作が使えます。`--input -` は UTF-8 の JSON を標準入力から 1 件受け取ります。MCP では `structuredContent` 内のデータ本体を使います。JSON 内にファイル入出力先や実行コマンドを指定する機能はありません。

## 座標と ID の読み方

`coordinates` に各座標系と、元のシーンの `unitSystem`・`scaleLength` が入ります。距離は制作シーンの座標値をそのまま使用します。単位が未設定の場合にメートルとは仮定できません。

| `actions` の値 | 意味 |
|---|---|
| `objectId` | 表示対象オブジェクトを名前順に並べた `m1`、`m2` など。1 始まり |
| `kind`、`index` | 元の `vertex`、`edge`、`face` と 0 始まりの番号。オブジェクト全体では `object` と `null` |
| `vertices` | 元の頂点番号。面を指定した場合、元の多角形を構成する全頂点 |
| `quad`、`triangle` | 元の四角面を選択したかどうかと、GLB の三角形番号。三角形番号は 0 始まり |
| `local`、`world` | Blender・Angelo のローカル座標とワールド座標。Z が上 |
| `glbLocal`、`glbWorld` | GLB のローカル座標とモデル全体のワールド座標。Y が上。PRISM-D の自動拡縮・回転を適用する前の値 |

座標変換は制作側の `(x, y, z)` を GLB の `(x, z, -y)` にします。逆変換は GLB の `(x, y, z)` を制作側の `(x, -z, y)` にします。

元データの ID から PRISM-D に戻る場合は、`export` で得た `id` と `sha256` に次のような `sourceSelection` を添えて `resolve` に渡します。`kind` は `vertex`、`edge`、`face` が使えます。返却された `objectId` と `triangle` を `prism_select_parts` の `ids` と `triangle` に指定すると、対象を含む最初の三角形を強調できます。

```json
{
  "id": "check.glb",
  "sha256": "ここを実際のGLBのSHA-256に置換",
  "sourceSelection": [
    {"meshId":"m1","kind":"vertex","index":3},
    {"meshId":"m1","kind":"edge","index":1,"action":"markSharp"},
    {"meshId":"m1","kind":"face","index":0}
  ]
}
```

`action` の既定値は `select` です。辺では `markSharp` と `markSeam` が使えます。`apply` は指定した辺のシャープ・シーム属性を有効にします。UV の自動展開や頂点移動は行いません。

## 対応範囲と拒否条件

- 制作側の `--project` は作業フォルダのパスです。PRISM-D 本体の `--project` は作業 ID です。`--source`、`--glb`、`--out` とファイル指定の `--input` は作業内の相対パスです。リンク、親ディレクトリの参照、出力の上書きは拒否します。保存先の親フォルダは事前に作成してください。新規出力の確定にはハードリンクに対応したファイルシステムを使います。
- 通常のライブラリは `Models/` 以下、`Project.json` で `direct` が有効な作業は作業フォルダ以下を GLB の基準にします。JSON 入力は 8 MiB までです。
- 対応は専用 GLB と、その書き出し時の `.blend` の組に限定されます。GLB は表示中のビューレイヤーの、面を持つ可視メッシュを使った静的な確認用です。モディファイア適用前の原形状、簡易材質、先頭 4 層までの UV 値を使います。リグ、アニメーション、テクスチャは書き出しません。GLB の頂点は元の面の各コーナーに対応します。UV は V を反転せず格納します。
- 元の制作ファイルから同じ GLB を再生成してハッシュを確認します。保存し直した制作ファイル、書き換えた GLB、番号の矛盾、同じ指示の重複、三角分割の対角線は拒否します。同一モデルが複数の画面にある場合は `--slot A` などで対象を指定します。メッシュ内の束だけを選んだ場合は、対象の面も選択してください。
- リンクライブラリがあるシーン、せん断・特異変換、浮動小数点数で ID を正確に格納できない巨大メッシュは対象外です。共有・編集不可のメッシュへの適用も拒否します。異なる制作アプリやバージョンで GLB の再生成結果が一致しない場合は、書き出しに使った環境で再確認してください。

開発時の往復試験は `python tests/bridge.py <Blenderの実行ファイル> <Angeloの実行ファイル>` で実行できます。各アプリに一時シーンを作成させ、新規ファイルの再読込と誤った指定の拒否を確認します。
