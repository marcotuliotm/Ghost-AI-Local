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
use llama_cpp_2::sampling::LlamaSampler;
use llama_cpp_2::token::LlamaToken;
use serde::Serialize;

use crate::gemma::{format_prompt, Message, OutputParser, Piece, Utf8Buffer};

pub const DEFAULT_CONTEXT: u32 = 8192;
const MIN_CONTEXT: u32 = 2048;
const BATCH: usize = 512;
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
            .with_n_batch(BATCH as u32);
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

        loop {
            serve(&model, &mut ctx, n_ctx, &mut cached, &mut req, load_ms.take());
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
    req: &mut ChatRequest,
    load_ms: Option<u64>,
) {
    let mut stats = Stats { load_ms, ..Default::default() };
    match generate(model, ctx, n_ctx, cached, req, &mut stats) {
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
    let mut pos = tokens.len();
    let mut logits_index = batch.n_tokens() - 1;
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
        cached.push(token);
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
