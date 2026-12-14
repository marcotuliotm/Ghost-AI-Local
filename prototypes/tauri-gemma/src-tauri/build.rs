use std::env;
use std::path::PathBuf;
use std::process::Command;

fn main() {
    build_whisper();
    link_swift_runtime();
    tauri_build::build()
}

/// The ScreenCaptureKit crate has a Swift bridge that needs the toolchain's
/// Swift compatibility libraries (libswiftCompatibility56.a, …) at link time.
/// The crate only adds the full-Xcode path; with just the Command Line Tools
/// the link fails with `__swift_FORCE_LOAD_$_swiftCompatibility56`. Ask xcrun
/// where `swiftc` is and add its `lib/swift/macosx`, which exists in both.
fn link_swift_runtime() {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }
    let Ok(out) = Command::new("xcrun").args(["--sdk", "macosx", "--find", "swiftc"]).output() else {
        println!("cargo:warning=xcrun not found: install the Xcode Command Line Tools (xcode-select --install)");
        return;
    };
    if !out.status.success() {
        println!("cargo:warning=xcrun could not find swiftc: run xcode-select --install");
        return;
    }
    let swiftc = PathBuf::from(String::from_utf8_lossy(&out.stdout).trim());
    // <toolchain>/usr/bin/swiftc → <toolchain>/usr/lib/swift/macosx
    if let Some(usr) = swiftc.parent().and_then(|bin| bin.parent()) {
        let dir = usr.join("lib/swift/macosx");
        if dir.is_dir() {
            println!("cargo:rustc-link-search=native={}", dir.display());
        } else {
            println!("cargo:warning=Swift libraries not found at {}", dir.display());
        }
    }
}

/// Compile whisper.cpp (vendored in `whisper.cpp/`, v1.8.3) against the ggml
/// that llama-cpp-sys-2 already builds and links, so there is one ggml in the
/// program (and one Metal backend on macOS). The `whisper-rs` crate can't be
/// used next to `llama-cpp-2`: it brings its own, older ggml and linking fails
/// with duplicate symbols.
fn build_whisper() {
    // Exported by llama-cpp-sys-2 (`links = "llama"`) to crates that depend on
    // it directly: <its out dir>/lib/cmake → headers in <its out dir>/include.
    let cmake_dir = PathBuf::from(
        env::var("DEP_LLAMA_GGML_CMAKE_DIR").expect("llama-cpp-sys-2 did not export its ggml (DEP_LLAMA_GGML_CMAKE_DIR)"),
    );
    let ggml_include = cmake_dir.join("../../include");

    let mut build = cc::Build::new();
    build
        .cpp(true)
        .std("c++17")
        .include("whisper.cpp")
        .include(&ggml_include)
        .file("whisper.cpp/whisper.cpp")
        .file("whisper.cpp/ghost_whisper.cpp")
        .define("WHISPER_VERSION", "\"1.8.3\"")
        .define("NDEBUG", None)
        .opt_level(3)
        .debug(false)
        .warnings(false);
    if env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        // matches the Metal build of llama.cpp's ggml (KV-cache padding)
        build.define("GGML_USE_METAL", None);
    }
    build.compile("ghost_whisper");

    println!("cargo:rerun-if-changed=whisper.cpp");
    println!("cargo:rerun-if-env-changed=DEP_LLAMA_GGML_CMAKE_DIR");
}
