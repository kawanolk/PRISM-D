//! Embeds the shared viewer client into the Rust server binary.

use std::env;
use std::fmt::Write as _;
use std::fs;
use std::path::PathBuf;

const ASSETS: &[&str] = &[
    "index.html",
    "app.js",
    "project.js",
    "groups.js",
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
    "inspection-desk.js",
    "inspection.css",
    "node_modules/opencv-for-chrome-extensions/opencv.js",
    "style.css",
    "review.css",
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

fn main() {
    let manifest = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let out = PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR"));
    println!("cargo:rerun-if-changed=build.rs");

    let mut missing = Vec::new();
    for asset in ASSETS {
        let path = manifest.join(asset);
        println!("cargo:rerun-if-changed={}", path.display());
        if !path.is_file() {
            missing.push(*asset);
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

    let html = fs::read_to_string(manifest.join("index.html")).expect("read index.html");
    let html = if html.contains(RUNTIME) {
        html
    } else {
        let at = html
            .find(CHARSET)
            .expect("index.html must contain <meta charset=\"utf-8\">")
            + CHARSET.len();
        format!("{}{}{}", &html[..at], RUNTIME, &html[at..])
    };
    fs::write(out.join("index.html"), html).expect("write embedded index.html");

    let mut code =
        String::from("pub fn embedded(path: &str) -> Option<&'static [u8]> {\n    match path {\n");
    for asset in ASSETS {
        if *asset == "index.html" {
            code.push_str(
                "        \"index.html\" => Some(include_bytes!(concat!(env!(\"OUT_DIR\"), \"/index.html\"))),\n",
            );
        } else {
            writeln!(
                code,
                "        {:?} => Some(include_bytes!(concat!(env!(\"CARGO_MANIFEST_DIR\"), \"/{}\"))),",
                asset, asset
            )
            .expect("format asset table");
        }
    }
    code.push_str("        _ => None,\n    }\n}\n");
    fs::write(out.join("assets.rs"), code).expect("write assets.rs");
}
