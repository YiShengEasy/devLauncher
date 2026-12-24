#[cfg(target_os = "macos")]
use std::env;
#[cfg(target_os = "macos")]
use std::path::PathBuf;
#[cfg(target_os = "macos")]
use std::process::Command;

fn main() {
    // A clean checkout may run cargo test before the frontend build.
    std::fs::create_dir_all("../codex-remote/dist").expect("prepare Codex Remote asset directory");
    std::fs::create_dir_all("../codex-remote/runtime").expect("prepare remote pairing module");
    println!("cargo:rerun-if-changed=../codex-remote/runtime");
    println!("cargo:rerun-if-changed=../codex-remote/dist");
    println!("cargo:rerun-if-changed=../codex-remote/server");
    for name in [
        "console",
        "service",
        "frp-supervisor",
        "local-control",
        "pair-page",
    ] {
        println!("cargo:rerun-if-changed=../codex-remote/{name}.mjs");
    }
    // The build script runs on the host, which may be a Mac targeting Windows.
    #[cfg(target_os = "macos")]
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        build_video_encoder();
        build_macos_helper("src/file_media.swift", "devlauncher_file_media");
        build_macos_helper("src/macos_translate.swift", "devlauncher_translate_helper");
        build_macos_helper(
            "src/filehub/analysis/extract.swift",
            "devlauncher_file_extract",
        );
    }
    tauri_build::build()
}

#[cfg(target_os = "macos")]
fn build_macos_helper(source: &str, name: &str) {
    let manifest_dir = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("missing manifest dir"));
    let source = manifest_dir.join(source);
    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("missing OUT_DIR"));
    let output = out_dir.join(name);
    let module_cache = out_dir.join("swift-module-cache");
    std::fs::create_dir_all(&module_cache).expect("failed to create Swift module cache");

    println!("cargo:rerun-if-changed={}", source.display());

    let status = Command::new("xcrun")
        .args(["swiftc", "-O", "-parse-as-library"])
        .arg(&source)
        .arg("-o")
        .arg(&output)
        .env("CLANG_MODULE_CACHE_PATH", &module_cache)
        .env("SWIFT_MODULE_CACHE_PATH", &module_cache)
        .status()
        .expect("failed to start swift compiler for macOS helper");

    if !status.success() {
        panic!("failed to compile macOS helper {name}");
    }
}

#[cfg(target_os = "macos")]
fn build_video_encoder() {
    let source = "src/builtins/remotedesk/h264.m";
    println!("cargo:rerun-if-changed={source}");
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    let arch = match env::var("CARGO_CFG_TARGET_ARCH").unwrap().as_str() {
        "aarch64" => "arm64",
        "x86_64" => "x86_64",
        other => panic!("unsupported macOS architecture: {other}"),
    };
    let obj = out.join("h264.o");
    assert!(
        Command::new("xcrun")
            .args([
                "clang",
                "-arch",
                arch,
                "-O2",
                "-fobjc-arc",
                "-c",
                source,
                "-o"
            ])
            .arg(&obj)
            .status()
            .unwrap()
            .success(),
        "compile VideoToolbox encoder"
    );
    assert!(
        Command::new("xcrun")
            .args(["libtool", "-static", "-o"])
            .arg(out.join("libdlvideo.a"))
            .arg(obj)
            .status()
            .unwrap()
            .success(),
        "archive VideoToolbox encoder"
    );
    println!("cargo:rustc-link-search=native={}", out.display());
    println!("cargo:rustc-link-lib=static=dlvideo");
    // Rust links with -nodefaultlibs. Supply Clang's availability checks
    // for the encoder's @available(macOS 12.3, *) guard.
    let runtime = Command::new("xcrun")
        .args(["clang", "-print-file-name=libclang_rt.osx.a"])
        .output()
        .expect("locate macOS Clang runtime");
    assert!(runtime.status.success(), "locate macOS Clang runtime");
    let path = String::from_utf8(runtime.stdout).unwrap();
    println!("cargo:rustc-link-arg={}", path.trim());
    println!("cargo:rustc-link-arg=-Wl,-weak_framework,ScreenCaptureKit");
    for framework in ["VideoToolbox", "CoreMedia", "CoreVideo", "Foundation"] {
        println!("cargo:rustc-link-lib=framework={framework}");
    }
}
