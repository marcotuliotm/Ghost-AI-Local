use std::env;
use std::path::PathBuf;
use std::process::Command;

fn main() {
    build_whisper();
    link_swift_runtime();
    link_compiler_rt();
    // Every app command must be granted per window in capabilities/: the
    // crop overlay gets only its two commands
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(COMMANDS)))
        .expect("failed to run tauri-build")
}

/// The commands registered in main.rs (`generate_handler!`). Listing them
/// here makes Tauri check them against the capabilities: a command that no
/// capability of a window grants can't be called from that window.
const COMMANDS: &[&str] = &[
    "settings_load",
    "settings_save",
    "stream_abort",
    "builtin_list",
    "builtin_download",
    "builtin_cancel",
    "builtin_delete",
    "builtin_chat",
    "whisper_load",
    "whisper_status",
    "speaker_load",
    "speaker_status",
    "audio_start",
    "audio_stop",
    "speakers_set",
    "speakers_merge",
    "transcript_reset",
    "save_text_file",
    "sessions_status",
    "sessions_legacy_scan",
    "sessions_legacy_import",
    "sessions_save",
    "sessions_search",
    "sessions_get",
    "sessions_markdown",
    "sessions_delete",
    "sessions_delete_all",
    "docs_add",
    "markdown_render",
    "docs_list",
    "docs_remove",
    "docs_set_enabled",
    "docs_search",
    "copy_text",
    "window_action",
    "app_info",
    "set_opacity",
    "set_compact_mode",
    "shortcuts_update",
    "shortcuts_suspend",
    "screenshot_capture",
    "screenshot_crop",
    "crop_preview",
    "crop_finish",
    "permission_status",
    "request_mic_permission",
    "open_privacy_settings",
];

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

/// llama.cpp's Metal code checks the macOS version at run time
/// (`@available`), which compiles to calls to `__isPlatformVersionAtLeast`
/// in clang's runtime library (libclang_rt.osx.a). rustc links with
/// `-nodefaultlibs`, so clang doesn't add that library by itself and the
/// release link fails with "Undefined symbols: ___isPlatformVersionAtLeast".
/// Ask clang where its runtime is and link it.
fn link_compiler_rt() {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }
    let Ok(out) = Command::new("xcrun").args(["--sdk", "macosx", "clang", "--print-resource-dir"]).output() else {
        return;
    };
    if !out.status.success() {
        println!("cargo:warning=clang --print-resource-dir failed: run xcode-select --install");
        return;
    }
    let lib = PathBuf::from(String::from_utf8_lossy(&out.stdout).trim()).join("lib/darwin/libclang_rt.osx.a");
    if lib.is_file() {
        println!("cargo:rustc-link-arg={}", lib.display());
    } else {
        println!("cargo:warning=clang runtime not found at {}", lib.display());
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
