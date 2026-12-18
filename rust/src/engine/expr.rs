use crate::yaml_doc::canon_provider_key;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::sync::OnceLock;

pub const DEFAULT_EFFORTS: &[&str] = &[
    "none", "minimal", "low", "medium", "high", "xhigh", "max",
];
pub const MAX_SNIPPET_CHARS: usize = 2000;
pub const DEFAULT_SHELL_GATE_TIMEOUT_MS: u64 = 60_000;
pub const DEFAULT_STEP_TIMEOUT_SEC: u64 = 0;
pub const MAX_TOTAL_EXECUTIONS: usize = 200;
pub const DRY_RUN_MIN_STEP_MS: u64 = 3000;
pub const DRY_RUN_MIN_SUBSTEP_MS: u64 = 1000;

pub fn is_terminal_state(s: &str) -> bool {
    matches!(s, "END" | "ABORT" | "HUMAN_ESCALATION")
}

pub fn get_base_name(p: &str) -> &str {
    let clean = p.trim_end_matches('/');
    match clean.rfind('/') {
        Some(idx) => &clean[idx + 1..],
        None => clean,
    }
}

pub fn get_dir_name(p: &str) -> &str {
    let clean = p.trim_end_matches('/');
    match clean.rfind('/') {
        None => ".",
        Some(0) => "/",
        Some(idx) => &clean[..idx],
    }
}

pub fn strip_extension(name: &str) -> String {
    if name.is_empty() {
        return String::new();
    }
    let base = get_base_name(name);
    match base.rfind('.') {
        Some(dot) if dot > 0 => base[..dot].to_string(),
        _ => base.to_string(),
    }
}

pub fn strip_ansi(text: &str) -> String {
    static CSI_RE: OnceLock<Regex> = OnceLock::new();
    static OSC_RE: OnceLock<Regex> = OnceLock::new();
    let csi = CSI_RE.get_or_init(|| Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]").unwrap());
    let osc = OSC_RE.get_or_init(|| Regex::new(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)").unwrap());
    let s1 = csi.replace_all(text, "");
    osc.replace_all(&s1, "").into_owned()
}

pub fn truncate_snippet(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        trimmed.to_string()
    } else {
        let head: String = trimmed.chars().take(max_chars).collect();
        format!("{head}\n... (truncated)")
    }
}

fn normalize_posix_path(raw: &str) -> String {
    if raw.is_empty() {
        return ".".to_string();
    }
    let is_abs = raw.starts_with('/');
    let mut stack: Vec<&str> = Vec::new();
    for seg in raw.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            if stack.last().copied() == Some("..") {
                stack.push("..");
            } else if !stack.is_empty() {
                stack.pop();
            } else if !is_abs {
                stack.push("..");
            }
            continue;
        }
        stack.push(seg);
    }
    if is_abs {
        if stack.is_empty() {
            "/".to_string()
        } else {
            format!("/{}", stack.join("/"))
        }
    } else if stack.is_empty() {
        ".".to_string()
    } else {
        stack.join("/")
    }
}

pub fn join_path(base: &str, rel: &str) -> String {
    let b = base.trim();
    let r = rel.trim();
    if r.is_empty() {
        return if b.is_empty() {
            ".".to_string()
        } else {
            normalize_posix_path(b)
        };
    }
    let win_abs = r.len() >= 3
        && r.as_bytes()[0].is_ascii_alphabetic()
        && r.as_bytes()[1] == b':'
        && (r.as_bytes()[2] == b'/' || r.as_bytes()[2] == b'\\');
    if r.starts_with('/') || r.starts_with("~/") || win_abs {
        return normalize_posix_path(r);
    }
    if b.is_empty() || b == "." || b == "./" {
        return normalize_posix_path(r);
    }
    let b_clean = b.trim_end_matches('/');
    let r_clean = r.trim_start_matches('/');
    normalize_posix_path(&format!("{b_clean}/{r_clean}"))
}

pub fn glob_to_regex(pattern: &str) -> Regex {
    let mut out = String::from("^");
    for ch in pattern.chars() {
        match ch {
            '*' => out.push_str(".*"),
            '?' => out.push('.'),
            '.' | '+' | '^' | '$' | '{' | '}' | '(' | ')' | '|' | '[' | ']' | '\\' => {
                out.push('\\');
                out.push(ch);
            }
            c => out.push(c),
        }
    }
    out.push('$');
    Regex::new(&out).unwrap_or_else(|_| Regex::new("a^").unwrap())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GitCommit {
    pub sha: String,
    pub subject: String,
}

pub fn parse_git_log_commits(stdout: &str) -> Vec<GitCommit> {
    let mut out = Vec::new();
    for raw_line in stdout.split('\n') {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(tab) = trimmed.find('\t') {
            out.push(GitCommit {
                sha: trimmed[..tab].trim().to_string(),
                subject: trimmed[tab + 1..].trim().to_string(),
            });
        } else if let Some(sp) = trimmed.find(' ') {
            out.push(GitCommit {
                sha: trimmed[..sp].trim().to_string(),
                subject: trimmed[sp + 1..].trim().to_string(),
            });
        } else {
            out.push(GitCommit {
                sha: trimmed.to_string(),
                subject: String::new(),
            });
        }
    }
    out
}

pub fn normalize_heading_key(s: &str) -> String {
    let stripped = s.trim_start_matches('#').trim().to_ascii_lowercase();
    let re = Regex::new(r"[^a-z0-9]+").unwrap();
    let snake = re.replace_all(&stripped, "_");
    snake.trim_matches('_').to_string()
}

pub fn slugify_id(s: &str, fallback: &str) -> String {
    let lower = s.trim().to_ascii_lowercase();
    let re = Regex::new(r"[^a-z0-9_-]+").unwrap();
    let rep = re.replace_all(&lower, "-");
    let trimmed = rep.trim_matches('-');
    if trimmed.is_empty() {
        fallback.to_string()
    } else {
        trimmed.to_string()
    }
}

pub fn build_effective_ctx(
    doc: Option<&Value>,
    var_values: &Map<String, Value>,
    extra_ctx: Option<&Value>,
) -> Value {
    let mut merged = extra_ctx
        .and_then(|v| v.as_object())
        .cloned()
        .unwrap_or_default();

    if let Some(ws) = doc.and_then(|d| d.get("workspace")).and_then(|w| w.as_object()) {
        let mut combined_ws = ws.clone();
        if let Some(extra_ws) = merged.get("workspace").and_then(|w| w.as_object()) {
            for (k, v) in extra_ws {
                combined_ws.insert(k.clone(), v.clone());
            }
        }
        merged.insert("workspace".to_string(), Value::Object(combined_ws));
    }

    let mut combined_vars = var_values.clone();
    if let Some(extra_vars) = merged.get("vars").and_then(|v| v.as_object()) {
        for (k, v) in extra_vars {
            combined_vars.insert(k.clone(), v.clone());
        }
    }
    merged.insert("vars".to_string(), Value::Object(combined_vars));
    Value::Object(merged)
}

fn parse_scalar_value(raw: &str) -> Option<Value> {
    let mut v = raw.trim();
    if v.is_empty() {
        return None;
    }
    if (v.starts_with('"') && v.ends_with('"')) || (v.starts_with('\'') && v.ends_with('\'')) {
        if v.len() >= 2 {
            v = v[1..v.len() - 1].trim();
        }
    }
    if v.len() >= 4 && ((v.starts_with("**") && v.ends_with("**")) || (v.starts_with("__") && v.ends_with("__"))) {
        v = v[2..v.len() - 2].trim();
    } else if v.len() >= 2 && v.starts_with('`') && v.ends_with('`') {
        v = v[1..v.len() - 1].trim();
    }
    if v.is_empty() {
        return None;
    }
    match v {
        "true" => Some(Value::Bool(true)),
        "false" => Some(Value::Bool(false)),
        "null" => Some(Value::Null),
        _ => {
            if is_plain_number(v) {
                if let Ok(i) = v.parse::<i64>() {
                    return Some(Value::Number(i.into()));
                }
                if let Ok(f) = v.parse::<f64>() {
                    if let Some(n) = serde_json::Number::from_f64(f) {
                        return Some(Value::Number(n));
                    }
                }
            }
            Some(Value::String(v.to_string()))
        }
    }
}

fn is_plain_number(s: &str) -> bool {
    static NUM_RE: OnceLock<Regex> = OnceLock::new();
    NUM_RE
        .get_or_init(|| Regex::new(r"^-?\d+(\.\d+)?$").unwrap())
        .is_match(s)
}

pub fn extract_text_fields(text: &str) -> Map<String, Value> {
    static LINE_KV_RE: OnceLock<Regex> = OnceLock::new();
    static FALLBACK_TAG_RE: OnceLock<Regex> = OnceLock::new();
    static STANDALONE_RE: OnceLock<Regex> = OnceLock::new();

    let kv_re = LINE_KV_RE.get_or_init(|| {
        Regex::new(r"^(?:[-*+>]\s+)?(?:#+\s+)?(?:\*\*|__)?([A-Za-z][A-Za-z0-9 _-]{0,48})(?:\*\*|__)?\s*:\s*(.+)$").unwrap()
    });
    let fallback_tag_re = FALLBACK_TAG_RE.get_or_init(|| {
        Regex::new(r"(?i)\b(?:VERDICT|STATUS|RESULT)\s*[:=-]\s*(?:\*\*)?(PASS|FAIL)(?:\*\*)?\b").unwrap()
    });
    let standalone_re = STANDALONE_RE.get_or_init(|| {
        Regex::new(r"(?im)^\s*(?:#+\s*)?(?:\*\*)?(PASS|FAIL)(?:\*\*)?\s*$").unwrap()
    });

    let mut fields = Map::new();
    for line in text.split('\n') {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(caps) = kv_re.captures(trimmed) {
            let raw_key = caps.get(1).unwrap().as_str().trim();
            let raw_val = caps.get(2).unwrap().as_str().trim();
            if let Some(parsed) = parse_scalar_value(raw_val) {
                let norm_key = Regex::new(r"[\s-]+")
                    .unwrap()
                    .replace_all(&raw_key.to_ascii_lowercase(), "_")
                    .into_owned();
                let lower_key = raw_key.to_ascii_lowercase();
                if lower_key != norm_key {
                    fields.insert(lower_key, parsed.clone());
                }
                fields.insert(norm_key, parsed);
            }
        }
    }

    if !fields.contains_key("status") {
        if let Some(v) = fields.get("verdict").cloned() {
            fields.insert("status".to_string(), v);
        }
    }
    if !fields.contains_key("status") {
        if let Some(caps) = fallback_tag_re.captures(text) {
            fields.insert(
                "status".to_string(),
                Value::String(caps.get(1).unwrap().as_str().to_ascii_uppercase()),
            );
        } else if let Some(caps) = standalone_re.captures(text) {
            fields.insert(
                "status".to_string(),
                Value::String(caps.get(1).unwrap().as_str().to_ascii_uppercase()),
            );
        }
    }

    fields
}

fn lookup_stem_in_obj(obj: &Map<String, Value>, stem: &str) -> Option<Value> {
    let mut fallback_val: Option<&Value> = None;
    for (k, v) in obj {
        if strip_extension(k) == stem {
            if k.to_ascii_lowercase().ends_with(".json") {
                return Some(v.clone());
            }
            if fallback_val.is_none() {
                fallback_val = Some(v);
            }
        }
    }
    fallback_val.cloned()
}

pub fn resolve_dotted_segments<'a>(root: &Value, segments: &[&str]) -> Option<Value> {
    let mut cur = root.clone();
    let mut i = 0usize;
    while i < segments.len() {
        if cur.is_null() {
            return None;
        }
        let seg = segments[i];

        if let Some(s) = cur.as_str() {
            let fields = extract_text_fields(s);
            if let Some(v) = fields.get(seg) {
                cur = v.clone();
                i += 1;
                continue;
            }
            if let Some(v) = fields.get(&seg.to_ascii_lowercase()) {
                cur = v.clone();
                i += 1;
                continue;
            }
            return None;
        }

        if let Some(obj) = cur.as_object() {
            if i + 1 < segments.len() {
                let joined2 = format!("{seg}.{}", segments[i + 1]);
                if let Some(v) = obj.get(&joined2) {
                    cur = v.clone();
                    i += 2;
                    continue;
                }
            }
            if let Some(v) = obj.get(seg) {
                cur = v.clone();
                i += 1;
                continue;
            }
            if obj.contains_key("byName") || obj.contains_key("byStem") {
                if i + 1 < segments.len() {
                    let joined2 = format!("{seg}.{}", segments[i + 1]);
                    if let Some(v) = obj
                        .get("byName")
                        .and_then(|bn| bn.as_object())
                        .and_then(|m| m.get(&joined2))
                    {
                        cur = v.clone();
                        i += 2;
                        continue;
                    }
                }
                if let Some(v) = obj
                    .get("byStem")
                    .and_then(|bs| bs.as_object())
                    .and_then(|m| m.get(seg))
                {
                    cur = v.clone();
                    i += 1;
                    continue;
                }
                if let Some(v) = obj
                    .get("byName")
                    .and_then(|bn| bn.as_object())
                    .and_then(|m| m.get(seg))
                {
                    cur = v.clone();
                    i += 1;
                    continue;
                }
            }
            if let Some(v) = lookup_stem_in_obj(obj, seg) {
                cur = v;
                i += 1;
                continue;
            }
            let seg_lower = seg.to_ascii_lowercase();
            if let Some((_, v)) = obj.iter().find(|(k, _)| k.to_ascii_lowercase() == seg_lower) {
                cur = v.clone();
                i += 1;
                continue;
            }
            return None;
        }

        if let Some(arr) = cur.as_array() {
            if seg.chars().all(|c| c.is_ascii_digit()) && !seg.is_empty() {
                if let Ok(idx) = seg.parse::<usize>() {
                    if let Some(v) = arr.get(idx) {
                        cur = v.clone();
                        i += 1;
                        continue;
                    }
                }
            }
            return None;
        }

        return None;
    }
    Some(cur)
}

fn value_for_template(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        Value::Null => String::new(),
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}

pub fn substitute_vars(
    input: &str,
    var_values: &Map<String, Value>,
    extra_ctx: Option<&Value>,
) -> String {
    static SUB_RE: OnceLock<Regex> = OnceLock::new();
    let re = SUB_RE.get_or_init(|| {
        Regex::new(r"\$\{\{\s*([^}]+?)\s*\}\}|\{([a-zA-Z0-9_.-]+)\}").unwrap()
    });

    let mut result = input.to_string();
    let var_val_obj = Value::Object(var_values.clone());

    for _pass in 0..4 {
        let mut changed = false;
        let next = re.replace_all(&result, |caps: &regex::Captures| {
            let full = caps.get(0).unwrap().as_str();
            if let Some(expr_m) = caps.get(1) {
                let expr_path = expr_m.as_str().trim();
                let segs: Vec<&str> = expr_path.split('.').filter(|s| !s.is_empty()).collect();
                let mut found: Option<Value> = None;
                if let Some(ec) = extra_ctx {
                    found = resolve_dotted_segments(ec, &segs);
                    if found.is_none() {
                        if let Some(doc_val) = ec.get("doc") {
                            found = resolve_dotted_segments(doc_val, &segs);
                        }
                    }
                }
                if found.is_none() {
                    found = resolve_dotted_segments(&var_val_obj, &segs);
                }
                if let Some(val) = found {
                    if !val.is_null() {
                        changed = true;
                        return value_for_template(&val);
                    }
                }
                return full.to_string();
            }
            if let Some(key_m) = caps.get(2) {
                let var_key = key_m.as_str();
                let mut val_opt: Option<Value> = None;
                if let Some(v) = var_values.get(var_key) {
                    if !v.is_null() && v.as_str() != Some("") {
                        val_opt = Some(v.clone());
                    }
                }
                if val_opt.is_none() {
                    if let Some(v) = extra_ctx
                        .and_then(|ec| ec.get("vars"))
                        .and_then(|vs| vs.get(var_key))
                    {
                        if !v.is_null() && v.as_str() != Some("") {
                            val_opt = Some(v.clone());
                        }
                    }
                }
                if val_opt.is_none() {
                    if let Some(ec) = extra_ctx {
                        if let Some(v) = ec.get(var_key) {
                            if !v.is_null() && v.as_str() != Some("") {
                                val_opt = Some(v.clone());
                            }
                        }
                    }
                }
                if val_opt.is_none() && var_key.contains('.') {
                    let segs: Vec<&str> = var_key.split('.').collect();
                    val_opt = resolve_dotted_segments(&var_val_obj, &segs);
                    if val_opt.is_none() {
                        if let Some(ec) = extra_ctx {
                            val_opt = resolve_dotted_segments(ec, &segs);
                        }
                    }
                }
                if let Some(val) = val_opt {
                    if !val.is_null() && val.as_str() != Some("") {
                        changed = true;
                        return value_for_template(&val);
                    }
                }
                return full.to_string();
            }
            full.to_string()
        });
        result = next.into_owned();
        if !changed {
            break;
        }
    }
    result
}

pub fn resolve_artifact_path(
    artifact: &Value,
    cwd: &str,
    var_values: &Map<String, Value>,
    extra_ctx: Option<&Value>,
) -> String {
    let eff_cwd = if cwd.trim().is_empty() { "." } else { cwd.trim() };
    if let Some(s) = artifact.as_str() {
        let p = substitute_vars(s, var_values, extra_ctx).trim().to_string();
        return if p.is_empty() {
            String::new()
        } else {
            join_path(eff_cwd, &p)
        };
    }
    let Some(obj) = artifact.as_object() else {
        return String::new();
    };
    if let Some(raw_path) = obj.get("path").and_then(|v| v.as_str()) {
        let sub = substitute_vars(raw_path, var_values, extra_ctx)
            .trim()
            .to_string();
        if !sub.is_empty() {
            return join_path(eff_cwd, &sub);
        }
    }
    let name = obj
        .get("name")
        .and_then(|v| v.as_str())
        .map(|s| substitute_vars(s, var_values, extra_ctx).trim().to_string())
        .unwrap_or_default();
    let dir_raw = obj
        .get("dir")
        .and_then(|v| v.as_str())
        .map(|s| substitute_vars(s, var_values, extra_ctx).trim().to_string())
        .unwrap_or_default();
    let base_dir = if !dir_raw.is_empty() {
        join_path(eff_cwd, &dir_raw)
    } else {
        eff_cwd.to_string()
    };
    if name.is_empty() {
        base_dir
    } else {
        join_path(&base_dir, &name)
    }
}

// ---------------------------------------------------------------------------
// Safe AST Condition Evaluator (`when` & `judge.rule`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Op(String),
    LParen,
    RParen,
    LBrack,
    RBrack,
    Comma,
    Dot,
    Str(String),
    Num(f64),
    Bool(bool),
    Null,
    Undef,
    Ident(String),
}

fn tokenize_condition(src: &str) -> Option<Vec<Tok>> {
    let chars: Vec<char> = src.chars().collect();
    let mut tokens = Vec::new();
    let mut i = 0usize;

    while i < chars.len() {
        let ch = chars[i];
        if ch.is_whitespace() {
            i += 1;
            continue;
        }
        let two: String = chars.get(i..i + 2).map(|s| s.iter().collect()).unwrap_or_default();
        let three: String = chars.get(i..i + 3).map(|s| s.iter().collect()).unwrap_or_default();
        if three == "===" || three == "!==" {
            tokens.push(Tok::Op(three));
            i += 3;
            continue;
        }
        if matches!(two.as_str(), "&&" | "||" | "==" | "!=" | ">=" | "<=") {
            tokens.push(Tok::Op(two));
            i += 2;
            continue;
        }
        if matches!(ch, '!' | '>' | '<') {
            tokens.push(Tok::Op(ch.to_string()));
            i += 1;
            continue;
        }
        match ch {
            '(' => {
                tokens.push(Tok::LParen);
                i += 1;
                continue;
            }
            ')' => {
                tokens.push(Tok::RParen);
                i += 1;
                continue;
            }
            '[' => {
                tokens.push(Tok::LBrack);
                i += 1;
                continue;
            }
            ']' => {
                tokens.push(Tok::RBrack);
                i += 1;
                continue;
            }
            ',' => {
                tokens.push(Tok::Comma);
                i += 1;
                continue;
            }
            '.' => {
                tokens.push(Tok::Dot);
                i += 1;
                continue;
            }
            '\'' | '"' => {
                let quote = ch;
                i += 1;
                let mut val = String::new();
                let mut closed = false;
                while i < chars.len() {
                    if chars[i] == '\\' && i + 1 < chars.len() {
                        let nxt = chars[i + 1];
                        match nxt {
                            'n' => val.push('\n'),
                            't' => val.push('\t'),
                            'r' => val.push('\r'),
                            other => val.push(other),
                        }
                        i += 2;
                        continue;
                    }
                    if chars[i] == quote {
                        closed = true;
                        i += 1;
                        break;
                    }
                    val.push(chars[i]);
                    i += 1;
                }
                if !closed {
                    return None;
                }
                tokens.push(Tok::Str(val));
                continue;
            }
            _ => {}
        }

        let prev_allows_neg = tokens.is_empty()
            || matches!(
                tokens.last(),
                Some(Tok::Op(_)) | Some(Tok::LParen) | Some(Tok::LBrack) | Some(Tok::Comma)
            );
        if ch.is_ascii_digit()
            || (ch == '-'
                && prev_allows_neg
                && i + 1 < chars.len()
                && chars[i + 1].is_ascii_digit())
        {
            let start = i;
            if ch == '-' {
                i += 1;
            }
            let mut seen_dot = false;
            while i < chars.len() {
                if chars[i].is_ascii_digit() {
                    i += 1;
                } else if chars[i] == '.' && !seen_dot {
                    seen_dot = true;
                    i += 1;
                } else {
                    break;
                }
            }
            let num_s: String = chars[start..i].iter().collect();
            let n: f64 = num_s.parse().ok()?;
            tokens.push(Tok::Num(n));
            continue;
        }

        if ch.is_ascii_alphabetic() || ch == '_' || ch == '$' {
            let start = i;
            while i < chars.len()
                && (chars[i].is_ascii_alphanumeric()
                    || chars[i] == '_'
                    || chars[i] == '$'
                    || chars[i] == '-')
            {
                i += 1;
            }
            let word: String = chars[start..i].iter().collect();
            match word.as_str() {
                "true" => tokens.push(Tok::Bool(true)),
                "false" => tokens.push(Tok::Bool(false)),
                "null" => tokens.push(Tok::Null),
                "undefined" => tokens.push(Tok::Undef),
                "contains" | "in" => tokens.push(Tok::Op(word)),
                "and" => tokens.push(Tok::Op("&&".to_string())),
                "or" => tokens.push(Tok::Op("||".to_string())),
                "not" => tokens.push(Tok::Op("!".to_string())),
                _ => tokens.push(Tok::Ident(word)),
            }
            continue;
        }

        return None;
    }

    Some(tokens)
}

#[derive(Debug, Clone)]
enum EvalVal {
    Undefined,
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<EvalVal>),
    Obj(Map<String, Value>),
}

impl EvalVal {
    fn from_json(v: Value) -> Self {
        match v {
            Value::Null => EvalVal::Null,
            Value::Bool(b) => EvalVal::Bool(b),
            Value::Number(n) => EvalVal::Num(n.as_f64().unwrap_or(0.0)),
            Value::String(s) => EvalVal::Str(s),
            Value::Array(arr) => EvalVal::Arr(arr.into_iter().map(EvalVal::from_json).collect()),
            Value::Object(m) => EvalVal::Obj(m),
        }
    }

    fn is_truthy(&self) -> bool {
        match self {
            EvalVal::Undefined | EvalVal::Null => false,
            EvalVal::Bool(b) => *b,
            EvalVal::Num(n) => *n != 0.0 && !n.is_nan(),
            EvalVal::Str(s) => !s.is_empty(),
            EvalVal::Arr(_) | EvalVal::Obj(_) => true,
        }
    }

    fn as_key_string(&self) -> String {
        match self {
            EvalVal::Undefined => "undefined".to_string(),
            EvalVal::Null => "null".to_string(),
            EvalVal::Bool(b) => b.to_string(),
            EvalVal::Num(n) => {
                if n.fract() == 0.0 && n.abs() < 1e15 {
                    format!("{}", *n as i64)
                } else {
                    n.to_string()
                }
            }
            EvalVal::Str(s) => s.clone(),
            EvalVal::Obj(m) => {
                if let Some(raw) = m.get("_raw").and_then(|v| v.as_str()) {
                    raw.to_string()
                } else if let Some(txt) = m.get("text").and_then(|v| v.as_str()) {
                    txt.to_string()
                } else {
                    "[object Object]".to_string()
                }
            }
            EvalVal::Arr(a) => a
                .iter()
                .map(|x| x.as_key_string())
                .collect::<Vec<_>>()
                .join(","),
        }
    }

    fn to_js_number(&self) -> Option<f64> {
        match self {
            EvalVal::Num(n) => Some(*n),
            EvalVal::Bool(true) => Some(1.0),
            EvalVal::Bool(false) | EvalVal::Null => Some(0.0),
            EvalVal::Undefined => None,
            EvalVal::Str(s) => {
                let t = s.trim();
                if t.is_empty() {
                    Some(0.0)
                } else {
                    t.parse::<f64>().ok()
                }
            }
            EvalVal::Arr(_) | EvalVal::Obj(_) => None,
        }
    }
}

fn eval_strict_eq(a: &EvalVal, b: &EvalVal) -> bool {
    match (a, b) {
        (EvalVal::Undefined, EvalVal::Undefined) => true,
        (EvalVal::Null, EvalVal::Null) => true,
        (EvalVal::Bool(x), EvalVal::Bool(y)) => x == y,
        (EvalVal::Num(x), EvalVal::Num(y)) => x == y,
        (EvalVal::Str(x), EvalVal::Str(y)) => x == y,
        _ => false,
    }
}

fn eval_loose_eq(a: &EvalVal, b: &EvalVal) -> bool {
    match (a, b) {
        (EvalVal::Undefined | EvalVal::Null, EvalVal::Undefined | EvalVal::Null) => true,
        (EvalVal::Undefined | EvalVal::Null, _) | (_, EvalVal::Undefined | EvalVal::Null) => false,
        (EvalVal::Bool(_), _) => {
            let n = a.to_js_number().unwrap();
            eval_loose_eq(&EvalVal::Num(n), b)
        }
        (_, EvalVal::Bool(_)) => {
            let n = b.to_js_number().unwrap();
            eval_loose_eq(a, &EvalVal::Num(n))
        }
        (EvalVal::Num(x), EvalVal::Str(s)) => {
            if let Ok(y) = s.trim().parse::<f64>() {
                *x == y
            } else if s.trim().is_empty() {
                *x == 0.0
            } else {
                false
            }
        }
        (EvalVal::Str(s), EvalVal::Num(y)) => {
            if let Ok(x) = s.trim().parse::<f64>() {
                x == *y
            } else if s.trim().is_empty() {
                *y == 0.0
            } else {
                false
            }
        }
        _ => eval_strict_eq(a, b),
    }
}

fn eval_contains(left: &EvalVal, right: &EvalVal) -> bool {
    match left {
        EvalVal::Undefined | EvalVal::Null => false,
        EvalVal::Arr(arr) => arr
            .iter()
            .any(|item| eval_strict_eq(item, right) || eval_loose_eq(item, right)),
        EvalVal::Str(s) => s.contains(&right.as_key_string()),
        EvalVal::Obj(obj) => {
            let needle = right.as_key_string();
            if let Some(raw) = obj.get("_raw").and_then(|v| v.as_str()) {
                return raw.contains(&needle);
            }
            if let Some(txt) = obj.get("text").and_then(|v| v.as_str()) {
                return txt.contains(&needle);
            }
            obj.contains_key(&needle)
        }
        _ => false,
    }
}

fn eval_in(left: &EvalVal, right: &EvalVal) -> bool {
    match right {
        EvalVal::Undefined | EvalVal::Null => false,
        EvalVal::Arr(arr) => arr
            .iter()
            .any(|item| eval_strict_eq(item, left) || eval_loose_eq(item, left)),
        EvalVal::Str(s) => {
            let needle = match left {
                EvalVal::Undefined | EvalVal::Null => String::new(),
                other => other.as_key_string(),
            };
            s.contains(&needle)
        }
        EvalVal::Obj(obj) => obj.contains_key(&left.as_key_string()),
        _ => false,
    }
}

fn parse_ordered_num(v: &EvalVal) -> Option<f64> {
    match v {
        EvalVal::Num(n) if n.is_finite() => Some(*n),
        EvalVal::Str(s) if !s.trim().is_empty() => s.trim().parse::<f64>().ok().filter(|n| n.is_finite()),
        _ => None,
    }
}

fn compare_ordered(left: &EvalVal, op: &str, right: &EvalVal) -> bool {
    if matches!(left, EvalVal::Undefined | EvalVal::Null)
        || matches!(right, EvalVal::Undefined | EvalVal::Null)
    {
        return false;
    }
    if let (Some(ln), Some(rn)) = (parse_ordered_num(left), parse_ordered_num(right)) {
        return match op {
            ">" => ln > rn,
            "<" => ln < rn,
            ">=" => ln >= rn,
            "<=" => ln <= rn,
            _ => false,
        };
    }
    let ls = left.as_key_string();
    let rs = right.as_key_string();
    match op {
        ">" => ls > rs,
        "<" => ls < rs,
        ">=" => ls >= rs,
        "<=" => ls <= rs,
        _ => false,
    }
}

struct CondParser<'a> {
    tokens: &'a [Tok],
    pos: usize,
    ctx: &'a Value,
}

impl<'a> CondParser<'a> {
    fn peek(&self) -> Option<&Tok> {
        self.tokens.get(self.pos)
    }

    fn consume(&mut self) -> Option<&Tok> {
        let t = self.tokens.get(self.pos)?;
        self.pos += 1;
        Some(t)
    }

    fn parse_or(&mut self) -> Result<EvalVal, ()> {
        let mut left = self.parse_and()?;
        while matches!(self.peek(), Some(Tok::Op(op)) if op == "||") {
            self.consume();
            let right = self.parse_and()?;
            left = EvalVal::Bool(left.is_truthy() || right.is_truthy());
        }
        Ok(left)
    }

    fn parse_and(&mut self) -> Result<EvalVal, ()> {
        let mut left = self.parse_not()?;
        while matches!(self.peek(), Some(Tok::Op(op)) if op == "&&") {
            self.consume();
            let right = self.parse_not()?;
            left = EvalVal::Bool(left.is_truthy() && right.is_truthy());
        }
        Ok(left)
    }

    fn parse_not(&mut self) -> Result<EvalVal, ()> {
        if matches!(self.peek(), Some(Tok::Op(op)) if op == "!") {
            self.consume();
            let inner = self.parse_not()?;
            return Ok(EvalVal::Bool(!inner.is_truthy()));
        }
        self.parse_comparison()
    }

    fn parse_comparison(&mut self) -> Result<EvalVal, ()> {
        let left = self.parse_primary()?;
        if let Some(Tok::Op(op)) = self.peek().cloned() {
            if matches!(
                op.as_str(),
                "==" | "!=" | "===" | "!==" | ">" | "<" | ">=" | "<=" | "contains" | "in"
            ) {
                self.consume();
                let right = self.parse_primary()?;
                let res = match op.as_str() {
                    "==" => eval_loose_eq(&left, &right),
                    "!=" => !eval_loose_eq(&left, &right),
                    "===" => eval_strict_eq(&left, &right),
                    "!==" => !eval_strict_eq(&left, &right),
                    "contains" => eval_contains(&left, &right),
                    "in" => eval_in(&left, &right),
                    _ => compare_ordered(&left, &op, &right),
                };
                return Ok(EvalVal::Bool(res));
            }
        }
        Ok(left)
    }

    fn parse_primary(&mut self) -> Result<EvalVal, ()> {
        let t = self.peek().cloned().ok_or(())?;
        match t {
            Tok::LParen => {
                self.consume();
                let inner = self.parse_or()?;
                if !matches!(self.peek(), Some(Tok::RParen)) {
                    return Err(());
                }
                self.consume();
                Ok(inner)
            }
            Tok::LBrack => {
                self.consume();
                let mut arr = Vec::new();
                while !matches!(self.peek(), Some(Tok::RBrack)) {
                    arr.push(self.parse_or()?);
                    if matches!(self.peek(), Some(Tok::Comma)) {
                        self.consume();
                    } else {
                        break;
                    }
                }
                if !matches!(self.peek(), Some(Tok::RBrack)) {
                    return Err(());
                }
                self.consume();
                Ok(EvalVal::Arr(arr))
            }
            Tok::Str(s) => {
                self.consume();
                Ok(EvalVal::Str(s))
            }
            Tok::Num(n) => {
                self.consume();
                Ok(EvalVal::Num(n))
            }
            Tok::Bool(b) => {
                self.consume();
                Ok(EvalVal::Bool(b))
            }
            Tok::Null => {
                self.consume();
                Ok(EvalVal::Null)
            }
            Tok::Undef => {
                self.consume();
                Ok(EvalVal::Undefined)
            }
            Tok::Ident(first) => {
                self.consume();
                let mut segs = vec![first];
                loop {
                    match self.peek().cloned() {
                        Some(Tok::Dot) => {
                            self.consume();
                            let nxt = self.peek().cloned().ok_or(())?;
                            match nxt {
                                Tok::Ident(s) | Tok::Op(s) => {
                                    self.consume();
                                    segs.push(s);
                                }
                                Tok::Num(n) => {
                                    self.consume();
                                    segs.push(EvalVal::Num(n).as_key_string());
                                }
                                _ => return Err(()),
                            }
                        }
                        Some(Tok::LBrack) => {
                            self.consume();
                            let idx_val = self.parse_or()?;
                            if !matches!(self.peek(), Some(Tok::RBrack)) {
                                return Err(());
                            }
                            self.consume();
                            segs.push(idx_val.as_key_string());
                        }
                        _ => break,
                    }
                }
                let seg_refs: Vec<&str> = segs.iter().map(String::as_str).collect();
                let found = resolve_dotted_segments(self.ctx, &seg_refs).or_else(|| {
                    self.ctx
                        .get("vars")
                        .and_then(|v| resolve_dotted_segments(v, &seg_refs))
                });
                Ok(match found {
                    Some(v) => EvalVal::from_json(v),
                    None => EvalVal::Undefined,
                })
            }
            _ => Err(()),
        }
    }
}

pub fn evaluate_condition(expr: &str, ctx: &Value) -> Option<bool> {
    let trimmed = expr.trim();
    if trimmed.is_empty() {
        return Some(false);
    }
    let tokens = tokenize_condition(trimmed)?;
    if tokens.is_empty() {
        return Some(false);
    }
    let mut parser = CondParser {
        tokens: &tokens,
        pos: 0,
        ctx,
    };
    let val = parser.parse_or().ok()?;
    if parser.pos != tokens.len() {
        return None;
    }
    Some(val.is_truthy())
}

// ---------------------------------------------------------------------------
// Provider Resolution Helper
// ---------------------------------------------------------------------------

pub fn get_step_executor_provider(step: &Value) -> String {
    let raw = step
        .pointer("/executor/provider")
        .or_else(|| step.pointer("/executor/runtime"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if raw.is_empty()
        || matches!(
            raw.to_ascii_lowercase().as_str(),
            "default" | "inherit" | "auto" | "orchestrator" | "portable"
        )
    {
        String::new()
    } else {
        raw.to_string()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderResolution {
    pub requested: String,
    pub resolved_id: String,
    pub explicit: bool,
    pub matched: bool,
}

#[derive(Debug, Clone)]
pub struct ProviderCandidate {
    pub id: String,
    pub name: Option<String>,
    pub short_name: Option<String>,
}

pub fn resolve_step_provider_id(
    step_or_raw: &Value,
    fallback_provider: Option<&str>,
    candidates: &[ProviderCandidate],
) -> ProviderResolution {
    let explicit_raw = if let Some(s) = step_or_raw.as_str() {
        let t = s.trim();
        if t.is_empty()
            || matches!(
                t.to_ascii_lowercase().as_str(),
                "default" | "inherit" | "auto" | "orchestrator" | "portable"
            )
        {
            String::new()
        } else {
            t.to_string()
        }
    } else {
        get_step_executor_provider(step_or_raw)
    };

    let explicit = !explicit_raw.is_empty();
    let requested = if explicit {
        explicit_raw
    } else {
        fallback_provider.unwrap_or("").trim().to_string()
    };

    if requested.is_empty() {
        return ProviderResolution {
            requested: String::new(),
            resolved_id: String::new(),
            explicit,
            matched: false,
        };
    }

    let req_lower = requested.to_ascii_lowercase();
    let req_canon = canon_provider_key(&requested);

    // 1. Exact case-insensitive id match
    if let Some(c) = candidates
        .iter()
        .find(|c| c.id.to_ascii_lowercase() == req_lower)
    {
        return ProviderResolution {
            requested,
            resolved_id: c.id.clone(),
            explicit,
            matched: true,
        };
    }
    // 2. Match against [id, name, short_name]
    if let Some(c) = candidates.iter().find(|c| {
        [
            Some(c.id.as_str()),
            c.name.as_deref(),
            c.short_name.as_deref(),
        ]
        .into_iter()
        .flatten()
        .any(|v| v.trim().to_ascii_lowercase() == req_lower)
    }) {
        return ProviderResolution {
            requested,
            resolved_id: c.id.clone(),
            explicit,
            matched: true,
        };
    }
    // 3. Alias group match
    if !req_canon.is_empty() {
        if let Some(c) = candidates.iter().find(|c| {
            [
                Some(c.id.as_str()),
                c.name.as_deref(),
                c.short_name.as_deref(),
            ]
            .into_iter()
            .flatten()
            .any(|v| canon_provider_key(v) == req_canon)
        }) {
            return ProviderResolution {
                requested,
                resolved_id: c.id.clone(),
                explicit,
                matched: true,
            };
        }
    }

    ProviderResolution {
        resolved_id: requested.clone(),
        requested,
        explicit,
        matched: false,
    }
}

pub fn dedupe_strings<I: IntoIterator<Item = String>>(items: I) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in items {
        let t = item.trim().to_string();
        if !t.is_empty() && seen.insert(t.clone()) {
            out.push(t);
        }
    }
    out
}
