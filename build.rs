//! Embeds the shared viewer client, gzip-compressed, into the Rust server binary.

use flate2::{write::GzEncoder, Compression};
use std::env;
use std::fmt::Write as _;
use std::fs;
use std::io::{self, Write as _};
use std::path::PathBuf;

/// URL paths served by the binary; `source` maps each one to its file.
const ASSETS: &[&str] = &[
    "index.html",
    "app.js",
    "desktop.js",
    "rubric.json",
    "review-api.js",
    "uv-checker.js",
    "rubric.js",
    "rubric.css",
    "project.js",
    "layout.js",
    "layout.css",
    "panel.html",
    "popout.js",
    "popout.css",
    "groups.js",
    "parts.js",
    "resources.js",
    "workbench.js",
    "model-diff.js",
    "model-diff.css",
    "mesh-display.js",
    "mesh-worker.js",
    "mesh-display.css",
    "review-edges.js",
    "viewpoints.js",
    "tags.js",
    "library.js",
    "library.css",
    "proposal.js",
    "proposal.css",
    "loaders.js",
    "textures.js",
    "bounds.js",
    "mtoon.js",
    "review.js",
    "vision.js",
    "vision.css",
    "vision-worker.js",
    "inspection.js",
    "inspection-render.js",
    "inspection-worker.js",
    "inspection-extra.js",
    "inspection-detail.js",
    "inspection-metrics.js",
    "inspection-surface.js",
    "inspection-scan.js",
    "inspection-dispatch.js",
    "inspection-suite.js",
    "inspection-run.js",
    "inspection-report.js",
    "inspection-zip-worker.js",
    "inspection-fast.js",
    "inspection-desk.js",
    "vrm.js",
    "inspection-vrm.js",
    "inspection-vrm-rules.js",
    "inspection-vrm-plan.js",
    "inspection-vrm-worker.js",
    "inspection.css",
    "node_modules/opencv-for-chrome-extensions/opencv.js",
    "style.css",
    "review.css",
    "theme.css",
    "vendor/three-vrm/three-vrm.module.js",
    "node_modules/lucide/dist/umd/lucide.min.js",
    "node_modules/three/build/three.module.js",
    "node_modules/three/build/three.core.js",
    "node_modules/three/examples/jsm/controls/OrbitControls.js",
    "node_modules/three/examples/jsm/loaders/FBXLoader.js",
    "node_modules/three/examples/jsm/loaders/GLTFLoader.js",
    "node_modules/three/examples/jsm/loaders/DRACOLoader.js",
    "node_modules/three/examples/jsm/curves/NURBSCurve.js",
    "node_modules/three/examples/jsm/curves/NURBSUtils.js",
    "node_modules/three/examples/jsm/utils/SkeletonUtils.js",
    "node_modules/three/examples/jsm/utils/BufferGeometryUtils.js",
    "node_modules/three/examples/jsm/libs/meshopt_decoder.module.js",
    "node_modules/three/examples/jsm/libs/fflate.module.js",
    "node_modules/three/examples/jsm/libs/draco/draco_decoder.js",
    "node_modules/three/examples/jsm/libs/draco/draco_decoder.wasm",
    "node_modules/three/examples/jsm/libs/draco/draco_wasm_wrapper.js",
];

const CHARSET: &str = "<meta charset=\"utf-8\">";
const RUNTIME: &str = "<meta name=\"astra-runtime\" content=\"rust\">";

/// The client lives in `web/` but is served from the root. Library paths
/// (`node_modules/`, `vendor/`) are the same in the repository and the URL.
fn source(asset: &str) -> String {
    if asset.contains('/') {
        asset.to_owned()
    } else {
        format!("web/{asset}")
    }
}

fn gzip(data: &[u8]) -> io::Result<Vec<u8>> {
    let mut encoder = GzEncoder::new(Vec::new(), Compression::best());
    encoder.write_all(data)?;
    encoder.finish()
}

/// Marks the page as served by the Rust server.
fn mark(html: String) -> String {
    if html.contains(RUNTIME) {
        return html;
    }
    let at = html
        .find(CHARSET)
        .expect("web/index.html must contain <meta charset=\"utf-8\">")
        + CHARSET.len();
    format!("{}{}{}", &html[..at], RUNTIME, &html[at..])
}

fn main() {
    let manifest = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR"));
    println!("cargo:rerun-if-changed=build.rs");

    let mut missing = Vec::new();
    for asset in ASSETS {
        let file = source(asset);
        let path = manifest.join(&file);
        println!("cargo:rerun-if-changed={}", path.display());
        if !path.is_file() {
            missing.push(file);
        }
    }
    if !missing.is_empty() {
        let hint = if missing.iter().any(|a| a.starts_with("node_modules/")) {
            "\nRun `npm ci --ignore-scripts` in the repository root to install the client libraries, then build again."
        } else {
            ""
        };
        panic!(
            "PRISM-D viewer assets are missing:\n  {}{}",
            missing.join("\n  "),
            hint
        );
    }

    // `Asset` is defined next to the include! in src/http.rs.
    let mut code = String::from("fn embedded(path: &str) -> Option<Asset> {\n    match path {\n");
    for (index, asset) in ASSETS.iter().enumerate() {
        let file = source(asset);
        let mut data =
            fs::read(manifest.join(&file)).unwrap_or_else(|e| panic!("read {file}: {e}"));
        if *asset == "index.html" {
            let html = String::from_utf8(data).expect("web/index.html must be UTF-8");
            data = mark(html).into_bytes();
        }
        let packed = gzip(&data).unwrap_or_else(|e| panic!("compress {file}: {e}"));
        let name = format!("asset-{index}.gz");
        fs::write(out.join(&name), packed).unwrap_or_else(|e| panic!("write {name}: {e}"));
        writeln!(
            code,
            "        {asset:?} => Some(Asset {{ size: {}, gzip: include_bytes!(concat!(env!(\"OUT_DIR\"), \"/{name}\")) }}),",
            data.len()
        )
        .expect("format asset table");
    }
    code.push_str("        _ => None,\n    }\n}\n");
    fs::write(out.join("assets.rs"), code).expect("write assets.rs");
}
