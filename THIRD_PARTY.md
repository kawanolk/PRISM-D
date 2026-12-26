# PRISM-D で使用しているライブラリ

配布物には、次のライブラリのコードと利用条件が含まれます。Mac 版では `PRISM-D.app/Contents/Resources` に、Windows 版では実行ファイルと同じフォルダにこの文書と `licenses` があります。

| 用途 | ライブラリ | ライセンスと著作権表示 |
| --- | --- | --- |
| 3D 描画、カメラ、GLB・FBX の読み込み | [three.js](https://github.com/mrdoob/three.js) | [three.txt](licenses/three.txt) |
| MToon マテリアル | [@pixiv/three-vrm](https://github.com/pixiv/three-vrm) | [three-vrm.txt](licenses/three-vrm.txt) |
| アイコン | [Lucide](https://github.com/lucide-icons/lucide) | [lucide.txt](licenses/lucide.txt) |
| 画像解析 | [opencv-for-chrome-extensions](https://www.npmjs.com/package/opencv-for-chrome-extensions) 1.0.2（OpenCV 4.6.0-dev、Apache-2.0。npm ラッパーは nilkun 作、MIT） | [opencv.txt](licenses/opencv.txt) |
| 圧縮メッシュの復号 | [Draco](https://github.com/google/draco) | [Draco.txt](licenses/Draco.txt) |
| 圧縮メッシュの復号 | [meshoptimizer](https://github.com/zeux/meshoptimizer) | [meshoptimizer.txt](licenses/meshoptimizer.txt) |
| FBX データの展開 | [fflate](https://github.com/101arrowz/fflate) | [fflate.txt](licenses/fflate.txt) |
| 起動、ファイル管理、ローカル通信 | Rust の依存クレート | [Rust-crates.txt](licenses/Rust-crates.txt) |
| 標準ライブラリ | [Rust](https://www.rust-lang.org/) | [Rust-library.html.txt](licenses/Rust-library.html.txt) |

Rust の依存クレート一覧は `Cargo.lock` に対応しています。対象 OS によってリンクされるクレートは異なります。標準ライブラリの表示は、ビルドに使用した Rust 1.100.1 に付属する著作権情報をテキストとして収録しています。

ブラウザの動作試験で使用する [Playwright](https://github.com/microsoft/playwright) と、ビルド用の Node.js・Python・Rust コンパイラは、PRISM-D の実行ファイルに同梱されません。
