//! PDFs read by the real app binary running as the worker (`pdf.rs`).
//! The hostile ones used to take the whole app down.

use std::io::Write;
use std::path::Path;
use std::time::{Duration, Instant};

use ghost_ai::pdf::extract_with;

fn read(pdf: &[u8]) -> Result<String, String> {
    extract_with(Path::new(env!("CARGO_BIN_EXE_ghost-ai")), pdf)
}

/// A one-page PDF: the page's content stream and a form (/F) that can draw itself
fn pdf(content_filter: &str, content: &[u8], form: &[u8]) -> Vec<u8> {
    let stream = |dict: &str, data: &[u8]| {
        let mut o = format!("<< {dict} /Length {} >>\nstream\n", data.len()).into_bytes();
        o.extend_from_slice(data);
        o.extend_from_slice(b"\nendstream");
        o
    };
    let objects: Vec<Vec<u8>> = vec![
        b"<< /Type /Catalog /Pages 2 0 R >>".to_vec(),
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>".to_vec(),
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents 4 0 R /Resources << /XObject << /F 5 0 R >> /Font << /T 6 0 R >> >> >>".to_vec(),
        stream(content_filter, content),
        stream("/Type /XObject /Subtype /Form /BBox [0 0 1 1] /Resources << /XObject << /F 5 0 R >> >>", form),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_vec(),
    ];
    let mut out = b"%PDF-1.5\n".to_vec();
    let mut offsets = Vec::new();
    for (i, object) in objects.iter().enumerate() {
        offsets.push(out.len());
        write!(out, "{} 0 obj\n", i + 1).unwrap();
        out.extend_from_slice(object);
        out.extend_from_slice(b"\nendobj\n");
    }
    let xref = out.len();
    write!(out, "xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1).unwrap();
    for offset in offsets {
        write!(out, "{offset:010} 00000 n \n").unwrap();
    }
    write!(out, "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n", objects.len() + 1).unwrap();
    out
}

#[test]
fn reads_the_text_of_a_pdf() {
    let text = read(&pdf("", b"BT /T 12 Tf 10 700 Td (Hello Rust) Tj ET", b"")).unwrap();
    assert_eq!(text.trim(), "Hello Rust");
}

#[test]
fn a_malformed_pdf_is_an_error() {
    assert_eq!(read(b"not a pdf"), Err("Could not read this PDF".into()));
}

#[test]
fn a_form_that_draws_itself_only_crashes_the_worker() {
    assert!(read(&pdf("", b"/F Do", b"/F Do")).is_err());
}

#[test]
fn a_decompression_bomb_is_stopped() {
    // The same deflated MB of spaces 3000 times: ~3 MB that inflate to ~3 GB
    let spaces = vec![b' '; 1 << 20];
    let mut deflate = flate2::Compress::new(flate2::Compression::best(), true);
    let mut block = || {
        let mut out = Vec::with_capacity(1 << 16);
        deflate.compress_vec(&spaces, &mut out, flate2::FlushCompress::Full).unwrap();
        out
    };
    let mut bomb = block();
    let next = block();
    for _ in 0..3000 {
        bomb.extend_from_slice(&next);
    }
    let started = Instant::now();
    let result = read(&pdf("/Filter /FlateDecode", &bomb, b""));
    assert_eq!(result, Err("This PDF needs too much memory or time to read".into()));
    assert!(started.elapsed() < Duration::from_secs(90));
}
