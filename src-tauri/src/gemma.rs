//! Gemma 4 chat format: building the prompt and splitting the model's output
//! into reasoning ("thought" channel) and reply. Matches the chat template
//! embedded in Gemma 4 GGUFs (checked against its Jinja rendering in tests).

use serde::Deserialize;

#[derive(Debug, Clone, Deserialize, PartialEq, Default)]
pub struct Message {
    pub role: String,
    pub content: String,
    /// Encoded images (PNG/JPEG bytes) attached to this message, shown to the
    /// model before its text. Need the model's vision projector.
    #[serde(skip)]
    pub images: Vec<Vec<u8>>,
}

impl Message {
    pub fn new(role: impl Into<String>, content: impl Into<String>) -> Self {
        Self { role: role.into(), content: content.into(), images: Vec::new() }
    }
}

/// Where an image goes in the prompt (llama.cpp's multimodal marker); the
/// vision projector replaces it with `<|image>` + the image's embeddings + `<image|>`
pub const MEDIA_MARKER: &str = "<__media__>";

const TURN_START: &str = "<|turn>";
const TURN_END: &str = "<turn|>";
const THINK: &str = "<|think|>";
const CHANNEL_START: &str = "<|channel>";
const CHANNEL_END: &str = "<channel|>";

/// The prompt for `messages`, ending with an open model turn. The BOS token is
/// added by the tokenizer. System messages are joined into one turn at the
/// start; consecutive turns from the same side are joined (Gemma requires
/// alternation). `think` turns reasoning on (`<|think|>` in the system turn).
pub fn format_prompt(messages: &[Message], think: bool) -> String {
    let system: Vec<&str> = messages
        .iter()
        .filter(|m| m.role == "system")
        .map(|m| m.content.trim())
        .filter(|c| !c.is_empty())
        .collect();

    let mut out = String::new();
    if think || !system.is_empty() {
        out.push_str(TURN_START);
        out.push_str("system\n");
        if think {
            out.push_str(THINK);
            out.push('\n');
        }
        out.push_str(&system.join("\n\n"));
        out.push_str(TURN_END);
        out.push('\n');
    }

    let mut turns: Vec<(&str, String)> = Vec::new();
    for m in messages {
        let role = match m.role.as_str() {
            "user" => "user",
            "assistant" | "model" => "model",
            _ => continue,
        };
        // Images first, then the text (as the template renders image parts)
        let mut content = MEDIA_MARKER.repeat(m.images.len());
        content.push_str(&m.content.replace(MEDIA_MARKER, ""));
        match turns.last_mut() {
            Some((r, text)) if *r == role => {
                text.push_str("\n\n");
                text.push_str(&content);
            }
            _ => turns.push((role, content)),
        }
    }
    for (role, text) in turns {
        out.push_str(TURN_START);
        out.push_str(role);
        out.push('\n');
        out.push_str(&strip_thinking(&text));
        out.push_str(TURN_END);
        out.push('\n');
    }
    out.push_str(TURN_START);
    out.push_str("model\n");
    out
}

// Earlier replies go back without their reasoning (as the template does)
fn strip_thinking(text: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find(CHANNEL_START) {
        out.push_str(&rest[..start]);
        match rest[start..].find(CHANNEL_END) {
            Some(end) => rest = &rest[start + end + CHANNEL_END.len()..],
            None => {
                rest = "";
                break;
            }
        }
    }
    out.push_str(rest);
    out
}

#[derive(Debug, Clone, PartialEq)]
pub enum Piece {
    Thinking(String),
    Content(String),
}

#[derive(Debug, PartialEq, Clone, Copy)]
enum State {
    Content,
    ChannelName,
    Thought,
}

/// Streaming parser for the model's output: text inside
/// `<|channel>thought\n … <channel|>` is reasoning, the rest is the reply.
/// Markers split across chunks are held back until they're complete.
pub struct OutputParser {
    state: State,
    pending: String,
    content_started: bool,
}

impl Default for OutputParser {
    fn default() -> Self {
        Self::new()
    }
}

impl OutputParser {
    pub fn new() -> Self {
        Self { state: State::Content, pending: String::new(), content_started: false }
    }

    pub fn feed(&mut self, chunk: &str) -> Vec<Piece> {
        self.pending.push_str(chunk);
        let mut out = Vec::new();
        loop {
            match self.state {
                State::ChannelName => match self.pending.find('\n') {
                    // The channel's name ("thought") isn't part of the text
                    Some(i) => {
                        self.pending.drain(..=i);
                        self.state = State::Thought;
                    }
                    None => break,
                },
                State::Content | State::Thought => {
                    let marker = if self.state == State::Content { CHANNEL_START } else { CHANNEL_END };
                    if let Some(i) = self.pending.find(marker) {
                        let text: String = self.pending.drain(..i).collect();
                        self.emit(&mut out, text);
                        self.pending.drain(..marker.len());
                        self.state = if self.state == State::Content { State::ChannelName } else { State::Content };
                        continue;
                    }
                    // Keep a possible start of the marker for the next chunk
                    let keep = partial_suffix(&self.pending, marker);
                    let text: String = self.pending.drain(..self.pending.len() - keep).collect();
                    self.emit(&mut out, text);
                    break;
                }
            }
        }
        out
    }

    /// Whatever is left at the end of the reply
    pub fn finish(&mut self) -> Vec<Piece> {
        let mut out = Vec::new();
        let text = std::mem::take(&mut self.pending);
        if self.state != State::ChannelName {
            self.emit(&mut out, text);
        }
        out
    }

    fn emit(&mut self, out: &mut Vec<Piece>, text: String) {
        let text = text.replace(TURN_END, "");
        if self.state == State::Thought {
            if !text.is_empty() {
                out.push(Piece::Thinking(text));
            }
            return;
        }
        // The reply starts at its first visible character
        let text = if self.content_started { text } else { text.trim_start().to_string() };
        if !text.is_empty() {
            self.content_started = true;
            out.push(Piece::Content(text));
        }
    }
}

// Length of the longest suffix of `text` that is a prefix of `marker`
fn partial_suffix(text: &str, marker: &str) -> usize {
    (1..marker.len().min(text.len() + 1))
        .rev()
        .find(|&n| text.is_char_boundary(text.len() - n) && marker.starts_with(&text[text.len() - n..]))
        .unwrap_or(0)
}

/// Collects bytes from token pieces and hands out only complete UTF-8 text
/// (a multi-byte character can be split across tokens).
#[derive(Default)]
pub struct Utf8Buffer {
    bytes: Vec<u8>,
}

impl Utf8Buffer {
    pub fn push(&mut self, piece: &[u8]) -> String {
        self.bytes.extend_from_slice(piece);
        match std::str::from_utf8(&self.bytes) {
            Ok(s) => {
                let s = s.to_string();
                self.bytes.clear();
                s
            }
            Err(e) => {
                let valid = e.valid_up_to();
                // An invalid (not just incomplete) sequence is replaced
                if e.error_len().is_some() {
                    let s = String::from_utf8_lossy(&self.bytes).into_owned();
                    self.bytes.clear();
                    return s;
                }
                let s = String::from_utf8(self.bytes[..valid].to_vec()).unwrap_or_default();
                self.bytes.drain(..valid);
                s
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn msg(role: &str, content: &str) -> Message {
        Message::new(role, content)
    }

    #[test]
    fn images_become_markers_before_the_text() {
        let mut m = msg("user", "What is this? <__media__>");
        m.images = vec![vec![1], vec![2]];
        assert_eq!(
            format_prompt(&[m], false),
            "<|turn>user\n<__media__><__media__>What is this? <turn|>\n<|turn>model\n"
        );
    }

    // Expected strings rendered from the Gemma 4 GGUF's Jinja chat template
    // (without the leading <bos>, which the tokenizer adds)
    #[test]
    fn prompt_matches_the_template() {
        let conv = [msg("system", "SYS"), msg("user", "Q1"), msg("assistant", "A1"), msg("user", "Q2")];
        assert_eq!(
            format_prompt(&conv, false),
            "<|turn>system\nSYS<turn|>\n<|turn>user\nQ1<turn|>\n<|turn>model\nA1<turn|>\n<|turn>user\nQ2<turn|>\n<|turn>model\n"
        );
        assert_eq!(
            format_prompt(&conv, true),
            "<|turn>system\n<|think|>\nSYS<turn|>\n<|turn>user\nQ1<turn|>\n<|turn>model\nA1<turn|>\n<|turn>user\nQ2<turn|>\n<|turn>model\n"
        );
        assert_eq!(format_prompt(&[msg("user", "Q1")], false), "<|turn>user\nQ1<turn|>\n<|turn>model\n");
        assert_eq!(
            format_prompt(&[msg("user", "Q1")], true),
            "<|turn>system\n<|think|>\n<turn|>\n<|turn>user\nQ1<turn|>\n<|turn>model\n"
        );
    }

    #[test]
    fn prompt_joins_system_and_same_side_turns_and_drops_reasoning() {
        let conv = [
            msg("system", "A"),
            msg("system", "B"),
            msg("user", "x"),
            msg("user", "y"),
            msg("assistant", "<|channel>thought\nhidden<channel|>Answer"),
            msg("user", "z"),
        ];
        assert_eq!(
            format_prompt(&conv, false),
            "<|turn>system\nA\n\nB<turn|>\n<|turn>user\nx\n\ny<turn|>\n<|turn>model\nAnswer<turn|>\n<|turn>user\nz<turn|>\n<|turn>model\n"
        );
    }

    fn run(chunks: &[&str]) -> (String, String) {
        let mut p = OutputParser::new();
        let mut pieces = Vec::new();
        for c in chunks {
            pieces.extend(p.feed(c));
        }
        pieces.extend(p.finish());
        let mut thinking = String::new();
        let mut content = String::new();
        for piece in pieces {
            match piece {
                Piece::Thinking(t) => thinking.push_str(&t),
                Piece::Content(c) => content.push_str(&c),
            }
        }
        (thinking, content)
    }

    #[test]
    fn parser_splits_reasoning_from_reply() {
        assert_eq!(
            run(&["<|channel>", "thought", "\n", "Let me ", "think.", "<channel|>", "The ", "answer."]),
            ("Let me think.".into(), "The answer.".into())
        );
        // Markers split inside one chunk boundary
        assert_eq!(run(&["<|chan", "nel>thought\nhm<chann", "el|>\n\nok"]), ("hm".into(), "ok".into()));
        assert_eq!(run(&["Just ", "a reply", "<turn|>"]), ("".into(), "Just a reply".into()));
        // An empty thought channel (reasoning off) leaves only the reply
        assert_eq!(run(&["<|channel>thought\n<channel|>Hi"]), ("".into(), "Hi".into()));
        // A lone '<' that isn't a marker is kept
        assert_eq!(run(&["a < b"]), ("".into(), "a < b".into()));
    }

    #[test]
    fn utf8_buffer_waits_for_complete_characters() {
        let mut b = Utf8Buffer::default();
        let bytes = "Brasília".as_bytes();
        let split = bytes.iter().position(|&c| c == 0xC3).unwrap() + 1;
        assert_eq!(b.push(&bytes[..split]), "Bras");
        assert_eq!(b.push(&bytes[split..]), "ília");
    }
}
