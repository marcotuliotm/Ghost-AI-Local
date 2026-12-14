use std::env;
use std::path::PathBuf;

fn main() {
    build_whisper();
    tauri_build::build()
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
