# 一括検査と自動化API

PRISM-Dの一括検査を、画面、ブラウザーのJavaScript、コマンドラインから使うためのガイドです。APIのスキーマはバージョン1です。

検査結果は判断の補助であり、合格や採用を示すものではありません。最後は画像と実物のモデルを目で確認してください。

## AとBの役割

| 名前 | 内容 |
| --- | --- |
| A | 試作版、現在のモデル |
| B | 旧版、比較の基準にするモデル |
| 参照画像 | 設定画など、見た目の基準にするPNGまたはJPEG |

`other` はAの中にある2つ目の部品グループです。Bの部品を指定するときは `targetB` を使います。

## 画面での使い方

1. Aに試作版を読み込み、必要ならBに旧版を読み込みます。
2. **検証→一括検査** を開き、検査セットに名前を付けます。
3. 工程を追加し、種類、対象部品、角度を設定します。1工程で扱う角度は1つです。
4. 全周を見るときは **6方向を追加** を使います。
5. 設定画と比べる工程では参照画像を選びます。PNGまたはJPEGで、10MBまでです。
6. 実行し、数値、警告、画像を順に確認します。
7. 気になる箇所は、角度を合わせて拡大した工程を追加し、もう一度確かめます。

検査セットはプロジェクトごとに保存でき、1〜64工程を順番に実行します。

最初は `layers` で形と質感を確認し、`compare` か `three` で見た目の差を探します。その後、必要な箇所だけを `measure`、`collision`、`surface` で調べると、結果を読みやすくなります。

### 高速検査と差分検査

画面下の **実行方法** で選びます。

| 実行方法 | 動作 |
| --- | --- |
| 通常 | キャッシュを使わず、全工程を検査する |
| 高速 | モデル、表示状態、条件が前回と同じ工程の結果を再利用する |
| 差分 | 手動で選んだ変更パーツに関係する工程だけに絞り、高速検査を行う |

- 変更パーツは自動検出しません。全体を対象にする工程と、関係を判断できない工程は、選択にかかわらず実行します。未選択なら全工程が対象です。
- 差分の結果は限定範囲の確認で、全体の合格を示すものではありません。最後に **全件を再検査** を押してください。キャッシュを消去し、全工程を検査します。
- キャッシュは検査結果だけをページ内のメインメモリに保持します。上限は128件、合計96MBで、超えると長く使っていない結果から削除します。1件で24MBを超える結果は保存しません。ページを閉じるか再読み込みすると消えます。
- メモリを空けたいときや最初から計算し直したいときは **キャッシュを消去** を押します。検査の実行中は使えません。APIでは `clearCache: true` を指定します。

### 保存される検査セット

```json
{
  "type": "prism-inspection-recipe",
  "version": 1,
  "name": "基本確認",
  "steps": [
    {
      "kind": "layers",
      "label": "正面の質感",
      "view": { "yaw": 0, "pitch": 0 },
      "modes": ["color", "clay", "albedo", "grid"]
    },
    { "kind": "mesh", "label": "メッシュ構造" }
  ]
}
```

画面から保存した検査セットに参照画像は含まれません。読み込んだ後に選び直してください。

## JavaScript API

`window.PRISMD` のメソッドはすべて非同期で、JSONオブジェクトを1つ受け取ります。関数、ファイルパス、外部URLは渡せません。画像は `data:image/png;base64,...` またはJPEGのデータURLで渡します。

| メソッド | 引数 | 戻り値 |
| --- | --- | --- |
| `listModels` | `{}` | `[{id, name}]` |
| `loadModel` | `{slot, id}` | 指定した枠に一覧のモデルを読み込む |
| `listParts` | `{slot}` | `[{id, name, materials}]` |
| `getCamera` | `{}` | `{yaw, pitch, focus, span}` |
| `setCamera` | `{yaw, pitch, focus, span}` | 更新後のカメラ |
| `runInspectionSet` | `{name, steps, reference?, fast?, clearCache?}` | 完了後の `Report` |
| `submit` | `{name, steps, reference?, fast?, clearCache?}` | `{id}` |
| `getResults` | `{id}` | `{id, state, done, total, error?, report?}` |
| `cancel` | `{id}` | 指定した検査を中止する |
| `compare` | `Step` | `Report` |
| `measureGap` | `Step` | `Report` |
| `checkCollision` | `Step` | `Report` |
| `inspect` | `Step` | `Report` |
| `exportReport` | `{id?, report?, format}` | `{name, mime, base64}` |

- `slot` は `'a'` または `'b'` です。
- `state` は `queued`、`running`、`completed`、`cancelled`、`failed` のいずれかです。
- `format` は `html`、`json`、`zip`、`compact` のいずれかです。省略時は `html` です。
- `fast: true` で高速検査を行います。省略時は `false` です。変更パーツによる絞り込みは画面だけの機能なので、APIでは必要な工程だけを `steps` に渡してください。
- `clearCache: true` で、検査の開始時に高速検査のキャッシュを消去します。
- `loadModel` は、その枠に表示中のモデルを置き換えます。指定できるのは `listModels` が返すIDだけです。

### すぐに結果を受け取る

ブラウザーの開発者ツールで実行できます。先にAを読み込んでください。

```js
const camera = await window.PRISMD.getCamera({});

const report = await window.PRISMD.runInspectionSet({
  name: '正面と側面の確認',
  steps: [
    { kind: 'layers', label: '正面', view: { ...camera, yaw: 0, pitch: 0 } },
    { kind: 'layers', label: '側面', view: { ...camera, yaw: 90, pitch: 0 } },
    { kind: 'mesh', label: 'メッシュ構造' },
  ],
});

for (const { step, rows, warnings } of report.steps) {
  console.log(step.label);
  console.table(rows);
  warnings.forEach((warning) => console.warn(warning));
}
```

### 進行状況を見ながら実行して保存する

```js
const { id } = await window.PRISMD.submit({
  name: '構造の確認',
  steps: [{ kind: 'mesh' }, { kind: 'vertices', useB: false }],
});

let result;
do {
  await new Promise((resolve) => setTimeout(resolve, 500));
  result = await window.PRISMD.getResults({ id });
  console.log(`${result.state} ${result.done}/${result.total}`);
} while (result.state === 'queued' || result.state === 'running');

if (result.state !== 'completed') throw new Error(result.error ?? result.state);

const file = await window.PRISMD.exportReport({ id, format: 'html' });
const bytes = Uint8Array.from(atob(file.base64), (char) => char.charCodeAt(0));
const url = URL.createObjectURL(new Blob([bytes], { type: file.mime }));
const link = document.createElement('a');
link.href = url;
link.download = file.name;
link.click();
setTimeout(() => URL.revokeObjectURL(url), 1000);
```

検査はセッションごとの待ち行列で順番に処理されます。待機数と保持する結果の数には上限があるため、必要なレポートは早めに書き出してください。

## 工程の種類

すべての工程で `kind` が必要です。`label`、`view`、`size` は共通で使えます。

| `kind` | 用途 | 必要なもの | 主な任意項目 |
| --- | --- | --- | --- |
| `layers` | 部品と質感の表示別確認 | A | `target` `material` `modes` `light` |
| `compare` | Bまたは参照画像との比較 | Aと、Bまたは参照画像 | `target` `targetB` `material` `mode` `light` `useB` `threshold` `roi` `alignment` `pointsA` `pointsB` `cvMode` `reference` |
| `three` | 参照画像、B、Aの三者比較 | A、B、参照画像 | `target` `targetB` `material` `mode` `light` `threshold` `roi` `alignment` `pointsA` `pointsB` `cvMode` `reference` |
| `silhouette` | 輪郭の比較 | Aと、Bまたは参照画像 | `target` `targetB` `material` `useB` `threshold` `roi` `alignment` `pointsA` `pointsB` `reference` |
| `measure` | 投影した幅と隙間の測定 | A | `target` `other` `material` `mode` `light` `axis` `threshold` `roi` |
| `occlusion` | 隠れている割合と遮る部品 | A | `target` `other` `material` `mode` `light` |
| `collision` | 貫通と交差 | A | `target` `other` `targetB` `material` `useB` `selfOnly` |
| `surface` | 表面距離、UV、ウェイトの差 | A、B | `target` `targetB` `material` `toleranceMm` `samples` `textureSize` |
| `mesh` | メッシュ構造 | A | `target` `material` |
| `vertices` | 頂点の差と対称性 | A | `target` `targetB` `material` `useB` `toleranceMm` |
| `lines` | 線の途切れ | A | `target` `targetB` `material` `mode` `light` `useB` `threshold` `roi` |

### 項目の詳細

| 項目 | 値 | 説明 |
| --- | --- | --- |
| `target` | 文字列 | Aの部品名の一部をカンマ区切りで指定する。`=名前` は完全一致、空欄は全部品 |
| `other` | 文字列 | 同じAの中にある2つ目の部品グループ |
| `targetB` | 文字列 | Bの部品。省略時は `target` と同じ |
| `material` | 文字列 | 対象をマテリアル名の一部でさらに絞る。大文字と小文字は区別しない |
| `view` | `{yaw?, pitch?, focus?, span?}` | 省略した値は現在のAの視点から補う |
| `size` | 256〜800の整数 | 画像の一辺のピクセル数。既定値は512 |
| `mode` | `color` `clay` `wire` `albedo` `grid` `mask` | 表示方法。既定値は `color` |
| `modes` | `mode` の配列 | `layers` 用。既定値は `color` `clay` `albedo` `grid` |
| `light` | `normal` `bright` `weak` `left` `right` | 通常光、強光、弱光、左斜光、右斜光 |
| `axis` | `x` `y` | 測定方向。既定値は `y` |
| `roi` | `[x, y, 幅, 高さ]` | 調べる範囲。`size` の画像内に収まる整数ピクセル |
| `threshold` | 1〜255 | 判定のしきい値。既定値は `measure` と `silhouette` が128、`lines` が30 |
| `toleranceMm` | 0〜1000 | 許容差。単位はmm、既定値は0.2 |
| `samples` | 16〜100000の整数 | 表面距離を調べる標本数 |
| `textureSize` | 64〜8192の整数 | UVの差をピクセルに換算するときのテクスチャの大きさ |
| `alignment` | `none` `auto` `points` | 位置合わせなし、自動、対応点 |
| `pointsA` `pointsB` | `[[x, y], ...]` | 2〜3組の対応点。AとBで数を揃える |
| `cvMode` | `edges` `overlay` `distance` `curve` `color` `flow` `detail` | 画像比較の表示方法 |
| `reference` | データURL | 工程ごとの参照画像。`compare` `three` `silhouette` で使う |
| `useB` | 真偽値 | `true` はBを使い、`false` は使わない。省略時は、参照画像との比較を除き、読み込み済みのBを使う |
| `selfOnly` | 真偽値 | `collision` の対象を自己交差に絞る |

### 角度と座標

- `yaw` は左右、`pitch` は上下の角度で、単位は度です。
- `focus` と `span` は表示用の座標です。モデルは中央に寄せられ、高さが約2になるように拡大縮小されています。実寸ではありません。
- 画面と同じ構図で検査するには、`getCamera` の戻り値を `view` に渡します。
- `pointsA` と `pointsB` は、画像を正方形の余白付き画面に収めた後のピクセル座標です。元画像の座標とは異なる場合があります。

## レポート

```json
{
  "type": "prism-inspection-set",
  "version": 1,
  "id": "example",
  "name": "基本確認",
  "createdAt": "2026-01-01T00:00:00.000Z",
  "models": {
    "a": { "id": "a-id", "name": "trial", "digest": "..." },
    "b": null
  },
  "steps": [
    {
      "step": { "kind": "mesh", "label": "メッシュ構造", "size": 512 },
      "rows": [{ "label": "項目名", "value": 0, "unit": "" }],
      "warnings": [],
      "images": [{ "label": "表示名", "url": "data:image/png;base64,..." }],
      "data": {}
    }
  ]
}
```

`step` には、実際に使った視点と画像サイズが入ります。参照画像は本体を含めず、SHA-256だけを記録します。`value` の `null` は、値を求められなかったことを表します。ゼロとは区別してください。

HTMLはオフラインで閲覧と印刷ができます。JSONは自動処理、ZIPはまとめての保管に向いています。

ZIPは、互換性を保つ通常の `zip` が標準です。軽量ZIPは `compact` を明示したときだけ使います。既存のツールで読み取る場合や、相手の環境が分からない場合は `zip` を選んでください。

### 高速検査の計測値

`fast: true` で実行したレポートには `performance` が加わります。画面では結果の先頭にある **高速検査** から確認できます。

| 項目 | 内容 |
| --- | --- |
| `totalMs` | 検査にかかった時間。モデルの読み込みとレポートの書き出しは含まない |
| `times` | 処理別の `count` と `ms`。`render` は描画、`encode` は画像の変換、`poolHit` は描画資源を再利用した回数 |
| `cache` | 使用量 `bytes`、上限 `limitBytes`、件数 `entries`、再利用 `hits`、再計算 `misses`、再利用率 `hitRate`（0〜1）、保存の見送り `unstored`、再計算の理由 `reasons` |
| `steps` | 工程ごとの `cached` と `ms`。再計算した工程には `reason` が付く |

時間の単位はミリ秒です。並行する処理があるため、`times` の合計は `totalMs` と一致しません。時間を比べるときは、GPU、モデル、検査条件、キャッシュの状態を揃えてください。

再計算の理由は、`new` が初回、`changed` がモデルや表示状態の変化、`evicted` が上限による削除、`bypass` がキャッシュを使わない実行です。`state`、`renderer`、`digest`、`hash` は、状態や照合値を確認できず、安全のため再計算したことを表します。`unstored` は、1件の上限を超えた場合や、検査の前後で状態が一致しなかった場合などに増えます。

## コマンドライン

`scripts/prism-api.cjs` は、専用の一時環境でPRISM-Dとヘッドレス版Chromiumを起動します。作業中の画面を変えずに検査したいときは、開いているセッションを操作せず、こちらを使ってください。

描画には既定でハードウェアGPUを使います（WindowsではD3D11）。モデルを読み込む前に実際のWebGL2レンダラーを確認し、名前を標準エラー出力に表示します。SwiftShaderなどのソフトウェア描画の場合や、GPUを特定できない場合は、エラーで終了します。

### 準備

ソースコード一式と、同じバージョンからビルドした `prism-d.exe` が必要です。配布版の実行ファイルとは別に用意します。

```powershell
npm ci --ignore-scripts
cargo build --locked --release
npx --no-install playwright-core install chromium
```

インストール済みのChromeやChromiumを使う場合は、最後のコマンドの代わりに環境変数 `CHROME_PATH` へ実行ファイルのパスを設定します。

### 書式

```text
node scripts/prism-api.cjs <binary> <trial.glb> [old.glb] [--set <set.json> --out <new .html|.json|.zip> [--reference <art.png|jpeg>]]
node scripts/prism-api.cjs <binary> <trial.glb> [old.glb] --batch <batch.json>
```

モデルには、GLBまたはFBXのファイルを明示します。最初がA、次がBです。

### PowerShellで一括実行する

```powershell
$binary = '.\target\release\prism-d.exe'
$setPath = Join-Path $PWD 'set.json'

$set = @{
    type    = 'prism-inspection-recipe'
    version = 1
    name    = '新旧の確認'
    steps   = @(
        @{ kind = 'compare'; label = '正面'; view = @{ yaw = 0; pitch = 0 }; useB = $true }
        @{ kind = 'surface'; label = '表面距離'; toleranceMm = 0.2 }
        @{ kind = 'mesh'; label = 'メッシュ構造' }
    )
}

[IO.File]::WriteAllText($setPath, ($set | ConvertTo-Json -Depth 8))

node scripts/prism-api.cjs $binary .\trial.glb .\old.glb --set $setPath --out .\report.html
if ($LASTEXITCODE -ne 0) { throw '検査に失敗しました。' }
```

`--out` には新しいファイル名を指定します。既存のファイルは上書きしません。参照画像を使う場合は `--reference .\art.png` を追加します。

### 複数の検査を1回の起動で実行する

`--batch` では、同じモデルを開いたまま複数の検査セットを順番に実行します。起動とモデルの読み込みは1回だけで、高速検査のキャッシュも項目間で引き継ぎます。次の内容を `batch.json` として保存します。

```json
[
  { "set": "front.json", "out": "front.zip", "fast": true },
  { "set": "side.json", "out": "side.zip", "reference": "art.png", "fast": true, "compact": true }
]
```

```powershell
node scripts/prism-api.cjs $binary .\trial.glb .\old.glb --batch .\batch.json
```

- 1〜128件を指定できます。相対パスは `batch.json` のあるフォルダーを基準にします。
- `set` と `out` は必須です。`reference`、`fast`、`compact` は省略できます。`compact: true` は `.zip` の出力だけで使え、省略時は通常のZIPになります。
- 出力先のフォルダーは先に作成してください。既存のファイルや重複する出力先は指定できません。`--set`、`--out`、`--reference` とは併用できません。
- 途中で失敗すると、残りの項目は実行せずに終了します。それまでに保存したファイルは残ります。
- 起動・読み込みの時間と、項目ごとの検査、書き出し、保存の時間を標準エラー出力に表示します。

### 標準入力から操作する

`--set` と `--batch` をどちらも省略すると、1行に1つのJSONを受け付けます。起動後、最初に準備完了の行が出力されます。

```json
{"ready":true,"models":[]}
```

要求と応答の形は次のとおりです。`models` の中身は省略しています。

```json
{"id":1,"method":"listParts","params":{"slot":"a"}}
{"id":1,"ok":true,"result":[]}
{"id":2,"method":"inspect","params":{"kind":"mesh"}}
{"id":2,"ok":false,"error":"エラーの内容"}
```

次の例を `client.cjs` として保存すると、検査からHTMLの保存までを実行できます。

```js
const { spawn } = require('node:child_process');
const { writeFile } = require('node:fs/promises');
const readline = require('node:readline');

const [binary, trial, old] = process.argv.slice(2);
if (!binary || !trial) throw new Error('実行ファイルとモデルを指定してください。');

const args = ['scripts/prism-api.cjs', binary, trial];
if (old) args.push(old);

const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'inherit'] });
const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
let nextId = 1;

async function receive() {
  const { value, done } = await lines.next();
  if (done) throw new Error('応答の前に終了しました。');
  return JSON.parse(value);
}

async function call(method, params = {}) {
  child.stdin.write(`${JSON.stringify({ id: nextId++, method, params })}\n`);
  const response = await receive();
  if (!response.ok) throw new Error(response.error);
  return response.result;
}

async function main() {
  try {
    const { ready } = await receive();
    if (!ready) throw new Error('起動できませんでした。');

    const report = await call('inspect', { kind: 'mesh', label: 'メッシュ構造' });
    console.table(report.steps[0].rows);

    const file = await call('exportReport', { report, format: 'html' });
    await writeFile('report.html', Buffer.from(file.base64, 'base64'), { flag: 'wx' });
  } finally {
    child.stdin.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
```

```powershell
node client.cjs .\target\release\prism-d.exe .\trial.glb
```

標準入力を閉じると終了します。必要な応答を受け取ってから閉じてください。標準入力から任意のファイルを読み書きすることはできません。モデルは起動時の引数で渡します。

## 結果を読むときの注意

### 画像を使う検査

- 幅と隙間は、投影したマスクから求める近似値です。奥行き方向の実際の距離ではありません。
- 実寸への換算は、モデルの単位がメートルであることを前提にしています。
- `occlusion` は、対象ごとに見えている範囲を調べます。遮る部品として数えるのは、選択した部品が最も手前にある場合だけです。プレビュー画像は対象ごとに1枚ずつ、最大8枚まで示し、省略した場合は警告します。見えている部分は青緑（`#14b8a6`）です。各画像は部品ごとに切り出した別々の投影で、カメラ表示の縮尺とは異なります。
- `occlusion` のワーカーは、画像を `maps`（`[{ rowIndex, image }]`）で返します。`rowIndex` は `rows` の添字で、画素のない行の画像は含みません。`image` は最初の画像を指す互換用の項目です。
- 自動位置合わせは、角度や形の違いを打ち消すものではありません。先に視点を揃え、必要なら対応点を使ってください。

### 形状を使う検査

- 形状は三角形の集まりとして扱います。制作ソフトの四角面や頂点数とは一致しないことがあります。
- `surface` の `before` は旧版Bから新版Aへ、`after` は新版Aから旧版Bへの距離です。両方向を標本点で調べるため、小さな差を見落とすことがあります。
- 表面の重ね表示には、手前の面に隠れた点も投影されます。
- UVの継ぎ目では、対応する位置が一つに定まらないことがあります。ウェイトはボーン名で対応付けます。必要な属性がない項目は省略されます。
- 開いたメッシュの体積は `null` になります。
- `collision` は読み込んだ静止状態だけを調べます。新旧の比較では、同じ名前のメッシュの組を順序を区別せずに対応付けます。動作中の貫通は確認できません。
- 干渉位置の新旧比較は、1mm近傍の点を同じ箇所の候補として扱います。同一箇所であることは保証しません。干渉点の一覧が上限で打ち切られた場合や、メッシュ名の変更・重複で対応が一つに定まらない場合は、不明のまま残します。
- 干渉位置の重ね表示には、手前の面に隠れた奥の点も投影されます。

### 容量と公開範囲

- 高解像度の画像や工程が多いとメモリを消費します。上限に達したら、必要なレポートを書き出してから高速検査のキャッシュを消去し、工程を複数の検査セットに分けてください。キャッシュの上限96MBに、表示中のモデルや実行中の検査、レポートの使用量は含まれません。
- 高速検査で再利用する描画資源の上限は、ブラウザーの `deviceMemory` を目安にします。これは端末のメインメモリの概数で、VRAMの容量や空きではありません。VRAM不足を確実に防ぐものではないため、描画が不安定なときは、GPUを使う他のアプリやタブを閉じ、工程を分けるか通常の検査を使ってください。
- 高速検査を選んでも、ハードウェアGPUの使用は保証されません。GPUでの描画を確かめる必要がある場合は、レンダラーを検査するコマンドラインを使い、表示された名前を記録してください。
- モデルの更新時にGPUへの転送を変更部分だけに抑えられるのは、条件が揃う場合に限ります。詳しくは [README](README.md#ソースから起動) を参照してください。
- モデルや画像を外部へ送信しません。検査結果によってモデルが自動的に採用されることもありません。
- レポートには、モデル名、部品名、ダイジェスト、レンダー画像などが含まれます。参照画像を使った比較画像に、その絵柄が残ることもあります。共有する前に内容を確認してください。

## 開発時のテスト

```powershell
node --test tests/inspection.cjs tests/inspection-metrics.cjs tests/suite.cjs
```

画面のテストには、サーバー、A、B、新しい出力フォルダーを順に渡します。環境変数には、Aに含まれる重複しない部品名を設定します。

```powershell
$env:PROCESS_A_TARGET = '対象の部品名'
$env:PROCESS_A_BLOCK = '遮る側の部品名'
node tests/suite-ui.cjs <server> <A> <B> <newDirectory>
```

`<...>` は実際の値に置き換えてください。
