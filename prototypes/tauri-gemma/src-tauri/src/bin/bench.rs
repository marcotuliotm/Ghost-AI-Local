//! Headless benchmark of the in-process engine (same code the app uses):
//!   cargo run --release --bin bench -- <model.gguf> [n_ctx]
//! Loads the model, answers a few prompts (one with reasoning, one follow-up
//! that reuses the KV cache, one stopped early) and prints timings + memory.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use ghost_gemma::engine::{rss_mb, ChatRequest, Engine, Event, Stats};
use ghost_gemma::gemma::Message;

fn msg(role: &str, content: &str) -> Message {
    Message { role: role.into(), content: content.into() }
}

fn ask(engine: &Engine, model: &PathBuf, n_ctx: u32, messages: Vec<Message>, think: bool, stop_after: Option<Duration>) -> (String, String, Stats, f64) {
    let (tx, rx) = mpsc::channel();
    let cancel = Arc::new(AtomicBool::new(false));
    let started = Instant::now();
    engine
        .chat(ChatRequest {
            model_path: model.clone(),
            n_ctx,
            messages,
            think,
            cancel: cancel.clone(),
            on_event: Box::new(move |e| {
                let _ = tx.send(e);
            }),
        })
        .unwrap();
    let (mut thinking, mut content, mut first) = (String::new(), String::new(), None);
    loop {
        if let Some(limit) = stop_after {
            if started.elapsed() > limit {
                cancel.store(true, Ordering::Relaxed);
            }
        }
        match rx.recv_timeout(Duration::from_millis(50)) {
            Ok(Event::Thinking { text }) => {
                first.get_or_insert(started.elapsed());
                thinking.push_str(&text)
            }
            Ok(Event::Content { text }) => {
                first.get_or_insert(started.elapsed());
                content.push_str(&text)
            }
            Ok(Event::Done { stats }) => {
                return (thinking, content, stats, first.map(|d| d.as_secs_f64()).unwrap_or(f64::NAN));
            }
            Ok(Event::Error { message }) => panic!("{message}"),
            Ok(Event::Loading) | Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(e) => panic!("{e}"),
        }
    }
}

fn report(name: &str, (thinking, content, s, first): &(String, String, Stats, f64)) {
    let tps = |n: usize, ms: u64| if ms > 0 { n as f64 * 1000.0 / ms as f64 } else { 0.0 };
    println!(
        "{name}: load {} | prompt {} tok ({} cached) {:.0} tok/s | gen {} tok {:.1} tok/s | first text {:.1}s | finish {} | rss {} MB",
        s.load_ms.map(|m| format!("{:.1}s", m as f64 / 1000.0)).unwrap_or("-".into()),
        s.prompt_tokens,
        s.cached_tokens,
        tps(s.prompt_tokens - s.cached_tokens, s.prompt_ms),
        s.generated_tokens,
        tps(s.generated_tokens, s.generate_ms),
        first,
        s.finish,
        s.rss_mb.unwrap_or(0),
    );
    if !thinking.is_empty() {
        println!("  thinking ({} chars): {:?}…", thinking.len(), thinking.chars().take(80).collect::<String>());
    }
    println!("  reply: {:?}", content.chars().take(200).collect::<String>());
}

fn main() {
    let mut args = std::env::args().skip(1);
    let model = PathBuf::from(args.next().expect("usage: bench <model.gguf> [n_ctx]"));
    let n_ctx: u32 = args.next().map(|s| s.parse().unwrap()).unwrap_or(4096);
    println!("rss before load: {} MB", rss_mb().unwrap_or(0));
    let engine = Engine::start(Duration::from_secs(600));
    let system = msg("system", "You are Ghost AI, a concise meeting assistant. Answer in one or two sentences.");

    let q1 = vec![system.clone(), msg("user", "What is the capital of Brazil?")];
    let r1 = ask(&engine, &model, n_ctx, q1.clone(), false, None);
    report("1 cold (load + reply)", &r1);

    let mut q2 = q1.clone();
    q2.push(msg("assistant", &r1.1));
    q2.push(msg("user", "And its population, roughly?"));
    report("2 follow-up (KV cache)", &ask(&engine, &model, n_ctx, q2, false, None));

    let q3 = vec![system.clone(), msg("user", "Is 91 a prime number? Answer yes or no.")];
    report("3 reasoning", &ask(&engine, &model, n_ctx, q3, true, None));

    let q4 = vec![system, msg("user", "Write a 400-word essay about the ocean.")];
    report("4 stopped after 3s", &ask(&engine, &model, n_ctx, q4, false, Some(Duration::from_secs(3))));
}
