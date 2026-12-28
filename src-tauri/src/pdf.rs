//! Text of a PDF, read in a separate process. A PDF comes from someone else
//! (a job description, an invitation) and the parser has no limits: a few
//! hundred bytes can make it recurse until the stack overflows, which aborts
//! the whole process (`catch_unwind` doesn't catch it), and a few MB can
//! inflate to many GB. So the app starts itself again as a worker
//! (`WORKER_ARG`) that only reads the PDF from stdin and writes its text to
//! stdout, and stops itself past `MAX_MEMORY` or `MAX_TIME`. Whatever happens
//! to the worker, the app and the recording in progress go on.

use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// First argument that makes the app run as the worker (`main.rs`)
pub const WORKER_ARG: &str = "--read-pdf-from-stdin";

/// Ordinary documents stay far below these
const MAX_MEMORY: usize = 1024 * 1024 * 1024;
const MAX_TIME: Duration = Duration::from_secs(60);
/// Text kept from one PDF; the index holds much less (`documents.rs`)
const MAX_TEXT_BYTES: usize = 32 * 1024 * 1024;
const CHECK_EVERY: Duration = Duration::from_millis(10);

const EXIT_UNREADABLE: i32 = 1;
const EXIT_OVER_LIMIT: i32 = 3;

const UNREADABLE: &str = "Could not read this PDF";
const OVER_LIMIT: &str = "This PDF needs too much memory or time to read";

/// The text of a PDF, or why it can't be used (shown to the user)
pub fn extract(bytes: &[u8]) -> Result<String, String> {
    let exe = std::env::current_exe().map_err(|_| UNREADABLE.to_string())?;
    extract_with(&exe, bytes)
}

/// `extract` with the app's executable given (tests)
pub fn extract_with(exe: &Path, bytes: &[u8]) -> Result<String, String> {
    let mut worker = Command::new(exe)
        .arg(WORKER_ARG)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        // The parser's messages may quote the document: not for the logs
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| UNREADABLE.to_string())?;
    // The worker reads all of stdin before writing anything, so this can't
    // deadlock; if it died, the write fails and its exit status says why
    if let Some(mut stdin) = worker.stdin.take() {
        let _ = stdin.write_all(bytes);
    }
    let mut text = Vec::new();
    if let Some(stdout) = worker.stdout.take() {
        let _ = stdout.take(MAX_TEXT_BYTES as u64 + 1).read_to_end(&mut text);
    }
    if text.len() > MAX_TEXT_BYTES {
        let _ = worker.kill();
    }
    let code = worker.wait().ok().and_then(|status| status.code());
    outcome(code, text)
}

/// Text only from a worker that finished; one killed by a signal (stack
/// overflow) has no exit code
fn outcome(code: Option<i32>, text: Vec<u8>) -> Result<String, String> {
    if code == Some(EXIT_OVER_LIMIT) || text.len() > MAX_TEXT_BYTES {
        return Err(OVER_LIMIT.into());
    }
    if code != Some(0) {
        return Err(UNREADABLE.into());
    }
    String::from_utf8(text).map_err(|_| UNREADABLE.into())
}

fn over_limit(memory: Option<usize>, elapsed: Duration) -> bool {
    elapsed > MAX_TIME || memory.is_some_and(|m| m > MAX_MEMORY)
}

/// The worker process: called first thing in `main`, before any window,
/// Keychain or file access
pub fn worker() -> ! {
    // Measured from inside because macOS doesn't enforce memory rlimits
    std::thread::spawn(|| {
        let started = Instant::now();
        loop {
            if over_limit(memory_stats::memory_stats().map(|m| m.physical_mem), started.elapsed()) {
                std::process::exit(EXIT_OVER_LIMIT);
            }
            std::thread::sleep(CHECK_EVERY);
        }
    });
    std::process::exit(match read_and_write() {
        Some(()) => 0,
        None => EXIT_UNREADABLE,
    })
}

fn read_and_write() -> Option<()> {
    let mut bytes = Vec::new();
    std::io::stdin().take(crate::docs::MAX_BYTES + 1).read_to_end(&mut bytes).ok()?;
    let text = std::panic::catch_unwind(|| pdf_extract::extract_text_from_mem(&bytes)).ok()?.ok()?;
    let mut out = std::io::stdout();
    out.write_all(text.as_bytes()).ok()?;
    out.flush().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    // The worker itself is tested with the real app binary in tests/pdf_worker.rs

    #[test]
    fn only_a_finished_worker_gives_text() {
        assert_eq!(outcome(Some(0), "Olá".into()), Ok("Olá".into()));
        // Partial output of a worker that failed, crashed or was stopped
        assert_eq!(outcome(Some(EXIT_UNREADABLE), "Ol".into()), Err(UNREADABLE.into()));
        assert_eq!(outcome(None, "Ol".into()), Err(UNREADABLE.into()));
        assert_eq!(outcome(Some(EXIT_OVER_LIMIT), "Ol".into()), Err(OVER_LIMIT.into()));
        assert_eq!(outcome(None, vec![b'a'; MAX_TEXT_BYTES + 1]), Err(OVER_LIMIT.into()));
        assert_eq!(outcome(Some(0), vec![0xff]), Err(UNREADABLE.into()));
    }

    #[test]
    fn limits_cover_memory_and_time() {
        assert!(!over_limit(Some(200 << 20), Duration::from_secs(5)));
        assert!(over_limit(Some(MAX_MEMORY + 1), Duration::ZERO));
        assert!(over_limit(Some(0), MAX_TIME + Duration::from_secs(1)));
        assert!(over_limit(None, MAX_TIME + Duration::from_secs(1)));
    }

    #[test]
    fn a_missing_executable_is_an_error() {
        assert_eq!(extract_with(Path::new("/nonexistent/ghost-ai"), b"%PDF"), Err(UNREADABLE.into()));
    }
}
