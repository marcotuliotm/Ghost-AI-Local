// Thin C shim over whisper.cpp for the Rust side (src/whisper.rs), so Rust
// never has to mirror the layout of `whisper_full_params`.
//
// whisper.cpp is compiled by build.rs against llama.cpp's ggml (the one
// llama-cpp-sys-2 builds), so the program holds a single ggml — two copies
// collide at link time (duplicate symbols).

#include "whisper.h"

#include <cstring>
#include <vector>

extern "C" {

static void ghost_whisper_quiet(enum ggml_log_level, const char *, void *) {}

void ghost_whisper_set_quiet(bool quiet) {
    whisper_log_set(quiet ? ghost_whisper_quiet : nullptr, nullptr);
}

struct whisper_context * ghost_whisper_init(const char * path, bool use_gpu) {
    struct whisper_context_params cparams = whisper_context_default_params();
    cparams.use_gpu = use_gpu;
    cparams.flash_attn = use_gpu;
    return whisper_init_from_file_with_params(path, cparams);
}

// Greedy decoding of 16 kHz mono PCM. `language`: "en", "pt", … or "auto".
// `english_only`: .en models (no language token). Returns 0 on success.
int ghost_whisper_transcribe(struct whisper_context * ctx, const float * samples, int n_samples,
                             const char * language, bool english_only, int n_threads) {
    struct whisper_full_params p = whisper_full_default_params(WHISPER_SAMPLING_GREEDY);
    p.n_threads = n_threads;
    p.translate = false;
    p.no_context = true;
    p.no_timestamps = true;
    p.single_segment = false;
    p.suppress_blank = true;
    p.suppress_nst = true; // no [Music], (laughs)…
    p.print_special = false;
    p.print_progress = false;
    p.print_realtime = false;
    p.print_timestamps = false;
    if (english_only) {
        p.language = "en";
        p.detect_language = false;
    } else if (language == nullptr || std::strcmp(language, "auto") == 0) {
        p.language = "auto";
        p.detect_language = false; // detect, then transcribe
    } else {
        p.language = language;
    }
    return whisper_full(ctx, p, samples, n_samples);
}

int ghost_whisper_n_segments(struct whisper_context * ctx) {
    return whisper_full_n_segments(ctx);
}

const char * ghost_whisper_segment_text(struct whisper_context * ctx, int i) {
    return whisper_full_get_segment_text(ctx, i);
}

// Language detected or used for the last transcription ("en", "pt", …)
const char * ghost_whisper_language(struct whisper_context * ctx) {
    return whisper_lang_str(whisper_full_lang_id(ctx));
}

// Language heard in the audio of the last transcription, whatever language it
// was transcribed in: its English name ("portuguese"), or null on failure.
// `code` gets "pt", `prob` how sure Whisper is (0-1). Runs the encoder again.
const char * ghost_whisper_detect_language(struct whisper_context * ctx, int n_threads, const char ** code, float * prob) {
    std::vector<float> probs(whisper_lang_max_id() + 1, 0.0f);
    const int id = whisper_lang_auto_detect(ctx, 0, n_threads, probs.data());
    if (id < 0) {
        return nullptr;
    }
    *code = whisper_lang_str(id);
    *prob = probs[id];
    return whisper_lang_str_full(id);
}

void ghost_whisper_free(struct whisper_context * ctx) {
    whisper_free(ctx);
}

} // extern "C"
