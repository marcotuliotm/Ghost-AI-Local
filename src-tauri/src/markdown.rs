//! Model replies as HTML for the UI (GitHub-flavored Markdown: tables, task
//! lists, strikethrough) with lightly highlighted code.
//!
//! Nothing in a reply may reach the network or navigate the overlay, so the
//! output never contains a live link, an image or raw HTML: HTML in the reply
//! is shown as text, links become a dotted span with the URL as a tooltip, and
//! images become "[image: alt]". All text goes through pulldown-cmark's
//! escaping; the few attributes written here are escaped too. The page's CSP
//! (no inline scripts) is a second line of defence.

use pulldown_cmark::{html, CodeBlockKind, CowStr, Event, Options, Parser, Tag, TagEnd};

const COPY_BUTTON: &str = r#"<button type="button" data-copy-code="" class="absolute top-1 right-1 px-1.5 py-0.5 rounded-full text-footnote bg-ghost-fill text-ghost-text-muted opacity-0 group-hover/code:opacity-100 hover:text-ghost-text transition-opacity" title="Copy code">Copy</button>"#;

fn escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

/// Markdown -> safe HTML
pub fn render(text: &str) -> String {
    let options = Options::ENABLE_TABLES | Options::ENABLE_TASKLISTS | Options::ENABLE_STRIKETHROUGH;
    let mut events: Vec<Event> = Vec::new();
    // Text collected inside an image (its alt) or a code block
    let mut image_alt: Option<String> = None;
    let mut code: Option<(String, String)> = None;

    for event in Parser::new_ext(text, options) {
        if let Some(alt) = image_alt.as_mut() {
            match event {
                Event::End(TagEnd::Image) => {
                    let alt = image_alt.take().unwrap_or_default();
                    let label = if alt.trim().is_empty() { "[image]".to_string() } else { format!("[image: {}]", alt.trim()) };
                    events.push(Event::Html(format!(r#"<span class="text-ghost-text-muted">{}</span>"#, escape(&label)).into()));
                }
                Event::Text(t) | Event::Code(t) => alt.push_str(&t),
                _ => {}
            }
            continue;
        }
        if let Some((_, body)) = code.as_mut() {
            match event {
                Event::End(TagEnd::CodeBlock) => {
                    let (lang, body) = code.take().unwrap_or_default();
                    let class = if lang.is_empty() { "hljs".to_string() } else { format!("hljs language-{}", escape(&lang)) };
                    events.push(Event::Html(
                        format!(
                            r#"<div class="relative group/code"><pre><code class="{class}">{}</code></pre>{COPY_BUTTON}</div>"#,
                            highlight(&body, &lang)
                        )
                        .into(),
                    ));
                }
                Event::Text(t) => body.push_str(&t),
                _ => {}
            }
            continue;
        }
        match event {
            Event::Start(Tag::Image { .. }) => image_alt = Some(String::new()),
            Event::Start(Tag::CodeBlock(kind)) => {
                let lang = match kind {
                    CodeBlockKind::Fenced(info) => info.split_whitespace().next().unwrap_or("").to_lowercase(),
                    CodeBlockKind::Indented => String::new(),
                };
                code = Some((lang, String::new()));
            }
            Event::Start(Tag::Link { dest_url, .. }) => {
                events.push(Event::Html(format!(r#"<span class="underline decoration-dotted" title="{}">"#, escape(&dest_url)).into()))
            }
            Event::End(TagEnd::Link) => events.push(Event::Html(CowStr::Borrowed("</span>"))),
            Event::Start(Tag::Table(alignments)) => {
                events.push(Event::Html(CowStr::Borrowed(r#"<div class="overflow-x-auto my-1.5">"#)));
                events.push(Event::Start(Tag::Table(alignments)));
            }
            Event::End(TagEnd::Table) => {
                events.push(Event::End(TagEnd::Table));
                events.push(Event::Html(CowStr::Borrowed("</div>")));
            }
            // Raw HTML is shown as typed, never interpreted
            Event::Html(raw) | Event::InlineHtml(raw) => events.push(Event::Text(raw)),
            other => events.push(other),
        }
    }
    // A reply cut off mid-block (streaming) still shows what it has
    if let Some((lang, body)) = code {
        events.push(Event::Html(format!(r#"<div class="relative group/code"><pre><code class="hljs">{}</code></pre>{COPY_BUTTON}</div>"#, highlight(&body, &lang)).into()));
    }
    let mut out = String::with_capacity(text.len() * 2);
    html::push_html(&mut out, events.into_iter());
    out
}

// --- a small code highlighter (keywords, strings, numbers, comments) ---

const KEYWORDS: &[&str] = &[
    // JS / TS
    "async", "await", "break", "case", "catch", "class", "const", "continue", "default", "delete", "do", "else", "export",
    "extends", "finally", "for", "from", "function", "if", "import", "in", "instanceof", "interface", "let", "new", "of",
    "return", "static", "super", "switch", "this", "throw", "try", "type", "typeof", "var", "void", "while", "yield",
    // Python
    "and", "as", "def", "elif", "except", "global", "is", "lambda", "nonlocal", "not", "or", "pass", "raise", "with",
    // Rust / Go / C-like
    "enum", "fn", "impl", "loop", "match", "mod", "move", "mut", "pub", "ref", "self", "struct", "trait", "unsafe", "use",
    "where", "func", "go", "package", "chan", "defer", "range", "select", "map", "public", "private", "protected", "final",
    "abstract", "implements", "throws", "int", "float", "double", "char", "bool", "boolean", "string", "long", "short",
    "unsigned", "sizeof", "typedef", "goto",
    // SQL (lower case: matched case-insensitively)
    "select", "insert", "update", "into", "values", "where", "join", "left", "right", "inner", "outer", "on", "group",
    "by", "order", "having", "limit", "create", "table", "drop", "alter", "and", "not", "null",
];
const LITERALS: &[&str] = &["true", "false", "null", "undefined", "none", "nil", "nan"];

fn hash_comments(lang: &str) -> bool {
    matches!(lang, "py" | "python" | "sh" | "bash" | "zsh" | "shell" | "rb" | "ruby" | "yaml" | "yml" | "toml" | "r" | "perl" | "dockerfile" | "makefile")
}

fn span(out: &mut String, class: &str, text: &str) {
    out.push_str(r#"<span class="hljs-"#);
    out.push_str(class);
    out.push_str(r#"">"#);
    out.push_str(&escape(text));
    out.push_str("</span>");
}

/// Escaped `code` with keywords, literals, strings, numbers and comments
/// wrapped in hljs-* spans (the classes the stylesheet colors)
pub fn highlight(code: &str, lang: &str) -> String {
    let plain = matches!(lang, "" | "text" | "txt" | "plaintext" | "markdown" | "md");
    if plain {
        return escape(code);
    }
    let hash = hash_comments(lang);
    let sql = matches!(lang, "sql" | "mysql" | "postgres" | "postgresql" | "sqlite");
    let chars: Vec<char> = code.chars().collect();
    let mut out = String::with_capacity(code.len() * 2);
    let mut i = 0;
    let take_until = |from: usize, end: &dyn Fn(usize) -> bool| -> usize {
        let mut j = from;
        while j < chars.len() && !end(j) {
            j += 1;
        }
        j
    };
    while i < chars.len() {
        let c = chars[i];
        let next = chars.get(i + 1).copied();
        // Line comments
        if (c == '/' && next == Some('/') && !hash) || (c == '#' && hash) || (c == '-' && next == Some('-') && sql) {
            let j = take_until(i, &|j| chars[j] == '\n');
            span(&mut out, "comment", &chars[i..j].iter().collect::<String>());
            i = j;
            continue;
        }
        // Block comments
        if c == '/' && next == Some('*') && !hash {
            let mut j = i + 2;
            while j < chars.len() && !(chars[j] == '*' && chars.get(j + 1) == Some(&'/')) {
                j += 1;
            }
            let j = (j + 2).min(chars.len());
            span(&mut out, "comment", &chars[i..j].iter().collect::<String>());
            i = j;
            continue;
        }
        // Strings (one line, or a backtick template)
        if c == '"' || c == '\'' || c == '`' {
            let mut j = i + 1;
            while j < chars.len() && chars[j] != c && (c == '`' || chars[j] != '\n') {
                if chars[j] == '\\' {
                    j += 1;
                }
                j += 1;
            }
            let j = (j + 1).min(chars.len());
            span(&mut out, "string", &chars[i..j].iter().collect::<String>());
            i = j;
            continue;
        }
        // Numbers (not inside a name)
        if c.is_ascii_digit() && (i == 0 || !(chars[i - 1].is_alphanumeric() || chars[i - 1] == '_')) {
            let j = take_until(i, &|j| !(chars[j].is_ascii_alphanumeric() || chars[j] == '.' || chars[j] == '_'));
            span(&mut out, "number", &chars[i..j].iter().collect::<String>());
            i = j;
            continue;
        }
        // Words
        if c.is_alphabetic() || c == '_' {
            let j = take_until(i, &|j| !(chars[j].is_alphanumeric() || chars[j] == '_'));
            let word: String = chars[i..j].iter().collect();
            let lower = word.to_lowercase();
            let key = if sql { lower.as_str() } else { word.as_str() };
            if LITERALS.contains(&lower.as_str()) && (sql || LITERALS.contains(&word.as_str()) || word == "None" || word == "True" || word == "False") {
                span(&mut out, "literal", &word);
            } else if KEYWORDS.contains(&key) {
                span(&mut out, "keyword", &word);
            } else if chars.get(j) == Some(&'(') {
                span(&mut out, "title", &word);
            } else {
                out.push_str(&escape(&word));
            }
            i = j;
            continue;
        }
        out.push_str(&escape(&c.to_string()));
        i += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_gfm() {
        let html = render("## Plan\n\n- one\n- **two**\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n- [ ] send draft — A\n\n~~old~~");
        assert!(html.contains("<h2>Plan</h2>"));
        assert!(html.contains("<strong>two</strong>"));
        assert!(html.contains(r#"<div class="overflow-x-auto my-1.5"><table>"#));
        assert!(html.contains("</table>\n</div>") || html.contains("</table></div>"));
        assert!(html.contains(r#"type="checkbox""#));
        assert!(html.contains("<del>old</del>"));
    }

    #[test]
    fn never_outputs_links_images_or_raw_html() {
        let html = render(
            "[site](https://example.com \"t\") ![tracker](https://example.com/pixel.png) <img src=\"https://example.com/x.png\" onerror=\"alert(1)\">\n\n<script>alert(1)</script>\n\n[x](javascript:alert(1)) <https://auto.link>",
        );
        for bad in ["<a ", "<img", "<script", "href="] {
            assert!(!html.contains(bad), "{bad} in {html}");
        }
        assert!(html.contains(r#"<span class="underline decoration-dotted" title="https://example.com">site</span>"#));
        assert!(html.contains("[image: tracker]"));
        assert!(html.contains("&lt;script&gt;"));
        assert!(html.contains("&lt;img src="));
    }

    #[test]
    fn escapes_attribute_values() {
        let html = render("[x](https://e.com/\"onmouseover=\"alert(1))");
        assert!(!html.contains("\"onmouseover"));
    }

    #[test]
    fn code_blocks_are_highlighted_and_copyable() {
        let html = render("```js\nconst x = \"a<b\" // note\nfoo(1)\n```");
        assert!(html.contains(r#"<code class="hljs language-js">"#));
        assert!(html.contains(r#"<span class="hljs-keyword">const</span>"#));
        assert!(html.contains(r#"<span class="hljs-string">&quot;a&lt;b&quot;</span>"#));
        assert!(html.contains(r#"<span class="hljs-comment">// note</span>"#));
        assert!(html.contains(r#"<span class="hljs-title">foo</span>"#));
        assert!(html.contains(r#"<span class="hljs-number">1</span>"#));
        assert!(html.contains("data-copy-code"));
        // Unclosed block while streaming
        assert!(render("```py\nprint(1)").contains("hljs-title"));
    }

    #[test]
    fn highlighter_knows_comment_styles() {
        assert!(highlight("x = 1 # hi", "python").contains(r#"<span class="hljs-comment"># hi</span>"#));
        assert!(highlight("SELECT a FROM t -- why", "sql").contains(r#"<span class="hljs-comment">-- why</span>"#));
        assert!(highlight("SELECT a", "sql").contains(r#"<span class="hljs-keyword">SELECT</span>"#));
        assert!(highlight("x = None", "python").contains("hljs-literal"));
        assert_eq!(highlight("a < b", ""), "a &lt; b");
        assert!(!highlight("v2 = 3", "js").contains(r#"hljs-number">2"#));
    }
}
