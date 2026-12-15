//! The inference engine: llama.cpp linked into this process (llama-cpp-2),
//! running on one dedicated thread that owns the model and its context.
//! Requests are queued and answered in order; the model stays loaded between
//! requests (reusing the KV cache for the shared prompt prefix) and is freed
//! after a while without requests.

use std::num::NonZeroU32;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::Arc;
use std::time::{Duration, Instant};

use llama_cpp_2::context::params::LlamaContextParams;
use llama_cpp_2::context::LlamaContext;
use llama_cpp_2::llama_backend::LlamaBackend;
use llama_cpp_2::llama_batch::LlamaBatch;
use llama_cpp_2::model::params::LlamaModelParams;
use llama_cpp_2::model::LlamaModel;
use llama_cpp_2::mtmd::{MtmdBitmap, MtmdContext, MtmdContextParams, MtmdInputText};
use llama_cpp_2::sampling::LlamaSampler;
use llama_cpp_2::token::LlamaToken;
use serde::Serialize;

use crate::gemma::{format_prompt, Message, OutputParser, Piece, Utf8Buffer};

pub const DEFAULT_CONTEXT: u32 = 8192;
const MIN_CONTEXT: u32 = 2048;
const BATCH: usize = 512;
/// Tokens per image (Gemma 4 accepts 70–1120; more = finer detail, slower).
/// An image is evaluated in one micro-batch, so UBATCH must hold it.
const IMAGE_MAX_TOKENS: i32 = 560;
const UBATCH: u32 = 1024;
pub const IDLE_UNLOAD: Duration = Duration::from_secs(10 * 60);

#[derive(Debug, Clone, Serialize, Default)]
pub struct Stats {
    /// Model load time, when this request loaded it
    pub load_ms: Option<u64>,
    pub prompt_tokens: usize,
    /// Prompt tokens reused from the previous request (KV cache)
    pub cached_tokens: usize,
    pub prompt_ms: u64,
    pub generated_tokens: usize,
    pub generate_ms: u64,
    /// "stop" | "length" (window full) | "abort"
    pub finish: String,
    /// Resident memory of the whole app after the reply, in MB
    pub rss_mb: Option<u64>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Event {
    Loading,
    Thinking { text: String },
    Content { text: String },
    Done { stats: Stats },
    Error { message: String },
}

pub struct ChatRequest {
    pub model_path: PathBuf,
    pub n_ctx: u32,
    /// The model's vision projector, needed when a message carries images
    pub vision_path: Option<PathBuf>,
    pub messages: Vec<Message>,
    pub think: bool,
    pub cancel: Arc<AtomicBool>,
    pub on_event: Box<dyn FnMut(Event) + Send>,
}

pub struct Engine {
    tx: mpsc::Sender<ChatRequest>,
}

impl Engine {
    pub fn start(idle_unload: Duration) -> Self {
        let (tx, rx) = mpsc::channel::<ChatRequest>();
        std::thread::Builder::new()
            .name("llama".into())
            .spawn(move || run(rx, idle_unload))
            .expect("start the inference thread");
        Self { tx }
    }

    pub fn chat(&self, req: ChatRequest) -> Result<(), String> {
        self.tx.send(req).map_err(|_| "The inference thread stopped".to_string())
    }
}

pub fn rss_mb() -> Option<u64> {
    memory_stats::memory_stats().map(|m| (m.physical_mem / (1024 * 1024)) as u64)
}

fn run(rx: mpsc::Receiver<ChatRequest>, idle_unload: Duration) {
    let mut backend = match LlamaBackend::init() {
        Ok(b) => b,
        Err(e) => {
            for mut req in rx {
                (req.on_event)(Event::Error { message: format!("llama.cpp failed to start: {e}") });
            }
            return;
        }
    };
    if std::env::var_os("GHOST_LLAMA_LOGS").is_none() {
        backend.void_logs();
    }

    let mut next = rx.recv().ok();
    while let Some(mut req) = next.take() {
        // Load the model this request asks for
        (req.on_event)(Event::Loading);
        let started = Instant::now();
        let params = LlamaModelParams::default().with_n_gpu_layers(999);
        let model = match LlamaModel::load_from_file(&backend, &req.model_path, &params) {
            Ok(m) => m,
            Err(e) => {
                (req.on_event)(Event::Error { message: format!("Could not load the model: {e}") });
                next = rx.recv().ok();
                continue;
            }
        };
        let n_ctx = req.n_ctx.max(MIN_CONTEXT).min(model.n_ctx_train().max(MIN_CONTEXT));
        let ctx_params = LlamaContextParams::default()
            .with_n_ctx(NonZeroU32::new(n_ctx))
            .with_n_batch(UBATCH)
            .with_n_ubatch(UBATCH);
        let mut ctx = match model.new_context(&backend, ctx_params) {
            Ok(c) => c,
            Err(e) => {
                (req.on_event)(Event::Error { message: format!("Could not create the context: {e}") });
                next = rx.recv().ok();
                continue;
            }
        };
        let mut load_ms = Some(started.elapsed().as_millis() as u64);
        let (path, requested_ctx) = (req.model_path.clone(), req.n_ctx);
        let mut cached: Vec<LlamaToken> = Vec::new();
        // Vision projector, loaded the first time a request carries images
        let mut vision: Option<(PathBuf, MtmdContext)> = None;

        loop {
            serve(&model, &mut ctx, n_ctx, &mut cached, &mut vision, &mut req, load_ms.take());
            match rx.recv_timeout(idle_unload) {
                // Same model and window: keep it (and its KV cache)
                Ok(r) if r.model_path == path && r.n_ctx == requested_ctx => req = r,
                Ok(r) => {
                    next = Some(r);
                    break;
                }
                // Idle: free the model, wait for the next request
                Err(RecvTimeoutError::Timeout) => {
                    next = None;
                    break;
                }
                Err(RecvTimeoutError::Disconnected) => return,
            }
        }
        drop(vision);
        drop(ctx);
        drop(model);
        if next.is_none() {
            next = rx.recv().ok();
        }
    }
}

fn serve(
    model: &LlamaModel,
    ctx: &mut LlamaContext<'_>,
    n_ctx: u32,
    cached: &mut Vec<LlamaToken>,
    vision: &mut Option<(PathBuf, MtmdContext)>,
    req: &mut ChatRequest,
    load_ms: Option<u64>,
) {
    let mut stats = Stats { load_ms, ..Default::default() };
    let has_images = req.messages.iter().any(|m| !m.images.is_empty());
    let result = if has_images {
        load_vision(model, vision, req.vision_path.as_ref())
            .and_then(|mtmd| generate_with_images(model, ctx, n_ctx, mtmd, req, &mut stats))
            .map(|()| {
                // Positions after an image don't map to text tokens: start the next request clean
                ctx.clear_kv_cache();
                cached.clear();
            })
    } else {
        generate(model, ctx, n_ctx, cached, req, &mut stats)
    };
    match result {
        Ok(()) => {
            stats.rss_mb = rss_mb();
            (req.on_event)(Event::Done { stats });
        }
        Err(message) => {
            // The KV cache may hold half a prompt now
            ctx.clear_kv_cache();
            cached.clear();
            (req.on_event)(Event::Error { message });
        }
    }
}

fn generate(
    model: &LlamaModel,
    ctx: &mut LlamaContext<'_>,
    n_ctx: u32,
    cached: &mut Vec<LlamaToken>,
    req: &mut ChatRequest,
    stats: &mut Stats,
) -> Result<(), String> {
    let vocab = model.vocab();
    let prompt = format_prompt(&req.messages, req.think);
    let tokens = vocab.tokenize(prompt.as_bytes(), true, true);
    if tokens.len() + 16 >= n_ctx as usize {
        return Err(format!("The prompt ({} tokens) doesn't fit the {} token window.", tokens.len(), n_ctx));
    }

    // Reuse the KV cache for the prefix shared with the previous request
    let mut reuse = cached.iter().zip(&tokens).take_while(|(a, b)| a == b).count();
    reuse = reuse.min(tokens.len() - 1); // at least one token to evaluate
    if reuse < cached.len() {
        let trimmed = ctx.clear_kv_cache_seq(Some(0), Some(reuse as u32), None).unwrap_or(false);
        if !trimmed {
            ctx.clear_kv_cache();
            reuse = 0;
        }
    }
    cached.truncate(reuse);
    stats.cached_tokens = reuse;
    stats.prompt_tokens = tokens.len();

    // Evaluate the rest of the prompt
    let started = Instant::now();
    let mut batch = LlamaBatch::new(BATCH, 1);
    let rest = &tokens[reuse..];
    for (chunk_index, chunk) in rest.chunks(BATCH).enumerate() {
        if req.cancel.load(Ordering::Relaxed) {
            stats.finish = "abort".into();
            *cached = tokens[..reuse + chunk_index * BATCH].to_vec();
            return Ok(());
        }
        batch.clear();
        let base = reuse + chunk_index * BATCH;
        for (i, &token) in chunk.iter().enumerate() {
            let is_last = base + i == tokens.len() - 1;
            batch.add(token, (base + i) as i32, &[0], is_last).map_err(|e| e.to_string())?;
        }
        ctx.decode(&mut batch).map_err(|e| format!("Prompt evaluation failed: {e}"))?;
    }
    stats.prompt_ms = started.elapsed().as_millis() as u64;
    *cached = tokens.clone();
    let logits_index = batch.n_tokens() - 1;
    sample_reply(model, ctx, n_ctx, tokens.len(), logits_index, Some(cached), req, stats)
}

fn load_vision<'v>(
    model: &LlamaModel,
    vision: &'v mut Option<(PathBuf, MtmdContext)>,
    path: Option<&PathBuf>,
) -> Result<&'v mut MtmdContext, String> {
    let path = path.ok_or("Image support for this model isn't downloaded yet.")?;
    if vision.as_ref().map(|(p, _)| p != path).unwrap_or(true) {
        *vision = None;
        let params = MtmdContextParams {
            use_gpu: true,
            print_timings: false,
            n_threads: std::thread::available_parallelism().map(|n| n.get() as i32).unwrap_or(4),
            image_max_tokens: IMAGE_MAX_TOKENS,
            ..MtmdContextParams::default()
        };
        let ctx = MtmdContext::init_from_file(&path.to_string_lossy(), model, &params)
            .map_err(|e| format!("Could not load image support: {e}"))?;
        if !ctx.support_vision() {
            return Err("This model file has no image support.".into());
        }
        *vision = Some((path.clone(), ctx));
    }
    Ok(&mut vision.as_mut().unwrap().1)
}

/// A prompt with images: the vision projector turns each image into
/// embeddings between the text tokens. The KV cache isn't reused.
fn generate_with_images(
    model: &LlamaModel,
    ctx: &mut LlamaContext<'_>,
    n_ctx: u32,
    mtmd: &mut MtmdContext,
    req: &mut ChatRequest,
    stats: &mut Stats,
) -> Result<(), String> {
    let prompt = format_prompt(&req.messages, req.think);
    let bitmaps = req
        .messages
        .iter()
        .flat_map(|m| &m.images)
        .map(|img| MtmdBitmap::from_buffer(mtmd, img, false).map_err(|_| "Unsupported image format".to_string()))
        .collect::<Result<Vec<_>, String>>()?;
    let refs: Vec<&MtmdBitmap> = bitmaps.iter().collect();
    let chunks = mtmd
        .tokenize(MtmdInputText { text: prompt, add_special: true, parse_special: true }, &refs)
        .map_err(|e| format!("Could not read the image: {e}"))?;
    let n_prompt = chunks.total_positions().max(0) as usize;
    if n_prompt + 16 >= n_ctx as usize {
        return Err(format!("The prompt with the image ({n_prompt} tokens) doesn't fit the {n_ctx} token window."));
    }
    stats.prompt_tokens = chunks.total_tokens();
    stats.cached_tokens = 0;
    if req.cancel.load(Ordering::Relaxed) {
        stats.finish = "abort".into();
        return Ok(());
    }
    ctx.clear_kv_cache();
    let started = Instant::now();
    let n_past = chunks
        .eval_chunks(mtmd, ctx, 0, 0, UBATCH as i32, true)
        .map_err(|e| format!("Image evaluation failed: {e}"))?;
    stats.prompt_ms = started.elapsed().as_millis() as u64;
    // eval_chunks leaves the logits of the prompt's last token at the end
    sample_reply(model, ctx, n_ctx, n_past as usize, -1, None, req, stats)
}

/// Sample the reply token by token from `pos` on, streaming it as events.
/// `cached` (text prompts) records the evaluated tokens for KV reuse.
#[allow(clippy::too_many_arguments)]
fn sample_reply(
    model: &LlamaModel,
    ctx: &mut LlamaContext<'_>,
    n_ctx: u32,
    mut pos: usize,
    mut logits_index: i32,
    mut cached: Option<&mut Vec<LlamaToken>>,
    req: &mut ChatRequest,
    stats: &mut Stats,
) -> Result<(), String> {
    let vocab = model.vocab();
    let mut batch = LlamaBatch::new(1, 1);

    // Gemma's recommended sampling
    let mut sampler = LlamaSampler::chain_simple([
        LlamaSampler::top_k(64),
        LlamaSampler::top_p(0.95, 1),
        LlamaSampler::temp(1.0),
        LlamaSampler::dist(seed()),
    ]);

    let started = Instant::now();
    let mut parser = OutputParser::new();
    let mut utf8 = Utf8Buffer::default();
    stats.finish = "stop".into();
    loop {
        if req.cancel.load(Ordering::Relaxed) {
            stats.finish = "abort".into();
            break;
        }
        let token = sampler.sample(ctx, logits_index);
        if vocab.is_eog(token) {
            break;
        }
        if pos + 1 >= n_ctx as usize {
            stats.finish = "length".into();
            break;
        }
        // Special tokens rendered as text, so the parser sees the channel markers
        let text = utf8.push(&vocab.token_to_piece(token, true, None));
        for piece in parser.feed(&text) {
            emit(req, piece);
        }
        stats.generated_tokens += 1;

        batch.clear();
        batch.add(token, pos as i32, &[0], true).map_err(|e| e.to_string())?;
        ctx.decode(&mut batch).map_err(|e| format!("Generation failed: {e}"))?;
        if let Some(c) = cached.as_deref_mut() {
            c.push(token);
        }
        pos += 1;
        logits_index = 0;
    }
    for piece in parser.finish() {
        emit(req, piece);
    }
    stats.generate_ms = started.elapsed().as_millis() as u64;
    Ok(())
}

fn emit(req: &mut ChatRequest, piece: Piece) {
    (req.on_event)(match piece {
        Piece::Thinking(text) => Event::Thinking { text },
        Piece::Content(text) => Event::Content { text },
    });
}

fn seed() -> u32 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.subsec_nanos())
        .unwrap_or(42)
}
