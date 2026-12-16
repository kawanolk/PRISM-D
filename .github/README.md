# PRISM-D

Mac と Windows で GLB・FBX を確認できる、ローカルの 3D モデル比較アプリです。Rust 製の実行ファイルがパソコン内で起動し、既定のブラウザに日本語の作業画面を開きます。ビューアの JavaScript、Three.js、アイコン、デコーダーは実行ファイルに含まれています。

## 使い始める

1. 配布用 ZIP を展開します。Mac では **PRISM-D.app**、Windows では **PRISM-D.exe** を開きます。起動には WebGL 2 が使えるブラウザが必要です。
2. 上部の **新規作業** で名前を決めます。作業ごとに新しいフォルダができ、同じ名前の作業があるときは別の名前を入力できます。
3. **モデルを追加** から GLB か FBX を選びます。ファイルをドロップしても追加できます。単体で読み込めるモデルを使ってください。
4. **設定画** では A に 3D モデルを表示します。B の **設定画を開く** から PNG・JPEG・WebP を関連付けます。別の 3D モデルと並べるときは **修正** を選びます。
5. **比較を保存** で A・B の選択を記録できます。**採用** は別の操作です。**赤ペン** では画像に印やコメントを付けて保存し、履歴から開き直せます。
6. 作業名を押すと作業を切り替えられます。終了するときは右上の電源ボタンを押します。複数のタブで開いているときは、すべてのタブで作業を終えてから終了してください。

Mac 版は Apple Silicon と Intel の両方を収録し、ビルド時の対象は macOS 11 以降です。署名はローカルテスト用のアドホック署名です。Developer ID による署名と Apple の公証は行っていません。ダウンロードしたアプリの起動が制限される場合は、下記の手順で手元のソースからビルドできます。

**採用後に変更** と表示されたら、開いているモデルと採用時のファイルの内容が異なります。採用時の記録を残したい場合は解除せず、元のファイルを同じ場所に戻してください。モデルが見つからない場合も採用記録は残ります。

## データの保存先

| OS | 標準のデータフォルダ |
| --- | --- |
| macOS | `~/Library/Application Support/PRISM-D` |
| Windows | `%LOCALAPPDATA%\PRISM-D` |

**Astra から更新した場合** は、新しい `PRISM-D` フォルダがなく、同じ場所に以前の `Astra` フォルダがあると、そのまま使います。両方ある場合は `PRISM-D` を優先します。フォルダの移動や統合は行いません。別の保存先を選ぶときは `--data-dir` で指定してください。

標準ライブラリはデータフォルダの直下にあります。名前を付けた作業はその中の `Projects/<作業名>` に保存されます。作業名のボタンから現在の保存先を確認できます。

| ファイル・フォルダ | 内容 |
| --- | --- |
| `Project.json` | 作業を識別する ID。名前を付けた作業のみに作成されます |
| `Models/` | 追加したモデルのコピー |
| `References/` | 設定画のコピーとモデルとの対応表 |
| `Adopted.json` | 採用を確定したモデルの ID、相対パス、SHA-256 |
| `Selection.json` | 最後に保存した A・B のモデル情報と SHA-256 |
| `ReviewNotes/` | 赤ペン画像、コメント、指摘位置などの履歴 |
| `cache/` | 作業中の一時ファイルや移行した作業のキャッシュ |

**別の PC に持っていくとき** は、両方で PRISM-D を終了してから、対象の `Projects/<作業名>` を中身ごと移行先の `Projects` にコピーします。移行先で同名の作業を上書きしないでください。コピーした作業を同一の `Projects` に重複して置くと、同じ ID の保存先を特定できなくなります。表示名、お気に入り、分類、非表示の設定は、使用中のブラウザに保存されます。

Rust 版はローカルファイルの確認と保存に対応しています。Tripo アカウントとの同期、課金を伴う再生成、個別の制作資料やモデルは含みません。アプリはループバックアドレス `127.0.0.1` で待ち受けます。

## ソースから起動

[Rust の安定版と Cargo](https://rust-lang.org/tools/install/) および [Node.js](https://nodejs.org/) を用意してください。CI は Node.js 24 を使います。Mac では Xcode Command Line Tools、Windows の標準的な MSVC 環境では Visual Studio Build Tools の C++ ビルドツールが必要です。

リポジトリのルートで実行します。

```sh
npm ci --ignore-scripts
cargo run --locked --release
```

Web 画面を変更した場合は、再ビルドすると変更が実行ファイルに組み込まれます。実行時に Node.js、Python、Rust の開発環境は不要です。

| 起動オプション | 用途 |
| --- | --- |
| `--data-dir PATH` | 別のデータフォルダを指定 |
| `--port N` | ポートを指定。既定は 18748、0 は空きポートを自動選択 |
| `--no-open` | ブラウザを自動で開かず URL を出力 |
| `--idle-seconds N` | 通信が途絶えてから終了するまでの秒数。既定は 600、0 は無効 |

### Mac 用アプリの作成

macOS 上で、上記の開発環境に加えて Python 3 を用意します。Apple Silicon と Intel の両方で使えるアプリを作成します。

```sh
npm ci --ignore-scripts
bash scripts/build-macos.sh
```

初回の出力先は `dist/PRISM-D.app` と `dist/PRISM-D-macos.zip` です。実行ファイルのビルド、アプリの署名、起動・保存・再起動の試験を行います。

### 動作確認

```sh
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --locked --release
node tests/smoke.cjs target/release/prism-d
```

Windows ではテストの実行ファイル名を `target/release/prism-d.exe` にします。ブラウザの操作も確認するには、テスト用 Chromium を用意して `--browser` を追加します。既存の Chrome を使う場合は、実行ファイルのパスを環境変数 `CHROME_PATH` に指定できます。

```sh
npx --no-install playwright-core install chromium
node tests/smoke.cjs target/release/prism-d --browser
```

テストは一時ディレクトリに作ったサンプルデータで実行します。[GitHub Actions](workflows/build.yml) はプッシュ時、プルリクエスト時、手動実行時にテストとビルドを行い、結果を Actions の成果物として保存します。自動公開の処理はありません。

`--browser` で手元のモデルも試すときは、環境変数 `ASTRA_TEST_FBX` または `ASTRA_TEST_GLB` にファイルの絶対パスを指定します。対応する設定画は `ASTRA_TEST_ART` に指定します。テスト用の作業フォルダにコピーして表示を確認します。

## GitHub に保存する範囲

このリポジトリは Rust 版のソース、共通画面、テスト、ビルド手順、ライセンスを管理します。`Projects`、`Models`、`References`、`ReviewNotes`、`cache`、採用・比較の記録、ビルド成果物は Git の対象外です。管理対象にファイルを追加するときは [.gitignore](../.gitignore) の許可リストと `git status` を確認してください。

使用ライブラリについては [第三者のライセンス](../THIRD_PARTY.md) を参照してください。
