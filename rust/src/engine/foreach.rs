use crate::engine::expr::{
    build_effective_ctx, get_base_name, get_dir_name, join_path, normalize_heading_key,
    resolve_artifact_path, resolve_dotted_segments, slugify_id, strip_extension, substitute_vars,
    GitCommit,
};
use futures_util::stream::{FuturesUnordered, StreamExt};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForEachItem {
    pub id: String,
    pub label: String,
    pub raw: Value,
    pub depends_on: Vec<String>,
}

fn parse_dependency_list(raw_deps: Option<&Value>) -> Vec<String> {
    let Some(val) = raw_deps else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let push_s = |s: &str, target: &mut Vec<String>| {
        for part in s.split(|c: char| c == ',' || c.is_whitespace()) {
            let trimmed = part.trim();
            if !trimmed.is_empty()
                && !matches!(trimmed.to_ascii_lowercase().as_str(), "none" | "n/a" | "-")
            {
                target.push(trimmed.to_string());
            }
        }
    };

    if let Some(arr) = val.as_array() {
        for x in arr {
            if let Some(s) = x.as_str() {
                let t = s.trim();
                if !t.is_empty()
                    && !matches!(t.to_ascii_lowercase().as_str(), "none" | "n/a" | "-")
                {
                    out.push(t.to_string());
                }
            }
        }
    } else if let Some(s) = val.as_str() {
        push_s(s, &mut out);
    }
    out
}

fn extract_deps_from_text(text: &str, dep_field: Option<&str>) -> Vec<String> {
    if text.trim().is_empty() {
        return Vec::new();
    }
    let field_pattern = dep_field
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(|s| regex::escape(s).replace('_', r"[_ \s-]"))
        .unwrap_or_else(|| r"(?:depends[_ \s-]?on|dependencies)".to_string());
    let pat = format!(r"(?i)\b{field_pattern}\s*[:=]\s*([^\n)]+)");
    let Ok(re) = Regex::new(&pat) else {
        return Vec::new();
    };
    let Some(caps) = re.captures(text) else {
        return Vec::new();
    };
    parse_dependency_list(Some(&Value::String(caps.get(1).unwrap().as_str().to_string())))
}

fn clean_section_item(raw_title: &str, body_text: &str, idx: usize, dep_field: Option<&str>) -> ForEachItem {
    let mut id: Option<String> = None;
    let mut label = raw_title.trim().to_string();

    let bracket_re = Regex::new(r"^\[([A-Za-z0-9_.-]+)\]\s*(.+)$").unwrap();
    let colon_re = Regex::new(r"^(?:\*\*|__)?([A-Za-z0-9_.-]+)(?:\*\*|__)?\s*[:–—-]\s+(.+)$").unwrap();
    let bold_re = Regex::new(r"^\*\*([^*]+)\*\*$").unwrap();

    if let Some(caps) = bracket_re.captures(&label) {
        id = Some(caps.get(1).unwrap().as_str().to_string());
        label = caps.get(2).unwrap().as_str().trim().to_string();
    } else if let Some(caps) = colon_re.captures(&label) {
        let cand_id = caps.get(1).unwrap().as_str().to_string();
        let rest = caps.get(2).unwrap().as_str().trim().to_string();
        id = Some(cand_id.clone());
        label = format!("{cand_id}: {rest}");
    } else if let Some(caps) = bold_re.captures(&label) {
        label = caps.get(1).unwrap().as_str().trim().to_string();
    }

    let final_id = id.unwrap_or_else(|| slugify_id(&label, &format!("item-{}", idx + 1)));
    let deps = extract_deps_from_text(&format!("{raw_title}\n{body_text}"), dep_field);
    let raw = if !body_text.trim().is_empty() {
        Value::String(format!("{}\n{}", raw_title.trim(), body_text.trim()))
    } else {
        Value::String(raw_title.trim().to_string())
    };
    ForEachItem {
        id: final_id,
        label,
        raw,
        depends_on: deps,
    }
}

fn parse_markdown_for_each(
    raw_text: &str,
    item_key: Option<&str>,
    dep_field: Option<&str>,
) -> Vec<ForEachItem> {
    parse_markdown_for_each_impl(raw_text, item_key, dep_field, false)
}

fn parse_markdown_for_each_impl(
    raw_text: &str,
    item_key: Option<&str>,
    dep_field: Option<&str>,
    strict_item_key: bool,
) -> Vec<ForEachItem> {
    let all_lines: Vec<String> = raw_text
        .replace("\r\n", "\n")
        .split('\n')
        .map(String::from)
        .collect();
    let mut lines: Vec<String> = all_lines.clone();
    let mut section_level = 0usize;

    let heading_re = Regex::new(r"^(#{1,6})\s+(.+?)\s*$").unwrap();

    if let Some(ik) = item_key.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let target_norm = normalize_heading_key(ik);
        let mut found_idx: Option<usize> = None;
        let mut found_level = 0usize;
        for (i, line) in all_lines.iter().enumerate() {
            if let Some(caps) = heading_re.captures(line) {
                let h_level = caps.get(1).unwrap().as_str().len();
                let h_norm = normalize_heading_key(caps.get(2).unwrap().as_str());
                if h_norm == target_norm || h_norm.contains(&target_norm) {
                    found_idx = Some(i);
                    found_level = h_level;
                    break;
                }
            }
        }
        if let Some(fi) = found_idx {
            section_level = found_level;
            let mut end_idx = all_lines.len();
            for (j, line) in all_lines.iter().enumerate().skip(fi + 1) {
                if let Some(caps) = heading_re.captures(line) {
                    if caps.get(1).unwrap().as_str().len() <= found_level {
                        end_idx = j;
                        break;
                    }
                }
            }
            lines = all_lines[fi + 1..end_idx].to_vec();
        } else if strict_item_key {
            return Vec::new();
        }
    }

    // Strategy 1: Sub-headings at shallowest depth > section_level
    let mut min_sub_level: Option<usize> = None;
    for line in &lines {
        if let Some(caps) = heading_re.captures(line) {
            let lvl = caps.get(1).unwrap().as_str().len();
            if lvl > section_level && min_sub_level.map(|m| lvl < m).unwrap_or(true) {
                min_sub_level = Some(lvl);
            }
        }
    }

    if let Some(sub_lvl) = min_sub_level {
        let mut sub_sections: Vec<(String, Vec<String>)> = Vec::new();
        let mut cur_title: Option<String> = None;
        let mut cur_body: Vec<String> = Vec::new();

        for line in &lines {
            if let Some(caps) = heading_re.captures(line) {
                let lvl = caps.get(1).unwrap().as_str().len();
                if lvl == sub_lvl {
                    if let Some(t) = cur_title.take() {
                        sub_sections.push((t, std::mem::take(&mut cur_body)));
                    }
                    cur_title = Some(caps.get(2).unwrap().as_str().trim().to_string());
                    continue;
                } else if lvl < sub_lvl {
                    if let Some(t) = cur_title.take() {
                        sub_sections.push((t, std::mem::take(&mut cur_body)));
                    }
                    continue;
                }
            }
            if cur_title.is_some() {
                cur_body.push(line.clone());
            }
        }
        if let Some(t) = cur_title {
            sub_sections.push((t, cur_body));
        }
        if !sub_sections.is_empty() {
            return sub_sections
                .into_iter()
                .enumerate()
                .map(|(i, (t, b))| clean_section_item(&t, &b.join("\n"), i, dep_field))
                .collect();
        }
    }

    // Strategy 2: Top-level bullets / numbered list items
    let bullet_re = Regex::new(r"^(\s*)(?:[-*+]|\d+[.)])\s+(.+)$").unwrap();
    let mut bullet_items: Vec<(String, Vec<String>)> = Vec::new();
    let mut cur_bullet: Option<(String, Vec<String>)> = None;
    for line in &lines {
        if let Some(caps) = bullet_re.captures(line) {
            let indent = caps.get(1).unwrap().as_str().len();
            let text = caps.get(2).unwrap().as_str().trim().to_string();
            if indent < 2 {
                if let Some(b) = cur_bullet.take() {
                    bullet_items.push(b);
                }
                cur_bullet = Some((text, Vec::new()));
                continue;
            }
        }
        if let Some((_, ref mut body)) = cur_bullet {
            if !line.trim().is_empty() {
                body.push(line.trim().to_string());
            }
        }
    }
    if let Some(b) = cur_bullet {
        bullet_items.push(b);
    }
    if !bullet_items.is_empty() {
        return bullet_items
            .into_iter()
            .enumerate()
            .map(|(i, (t, b))| clean_section_item(&t, &b.join("\n"), i, dep_field))
            .collect();
    }

    // Strategy 3: fallback non-empty non-heading non-hr lines (skipped in strict mode when no
    // structured sub-headings or list bullets were found, so prose like "None." doesn't count as 1 item)
    if strict_item_key {
        return Vec::new();
    }
    let hr_re = Regex::new(r"^[-=]{3,}$").unwrap();
    lines
        .into_iter()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty() && !l.starts_with('#') && !hr_re.is_match(l))
        .enumerate()
        .map(|(i, l)| clean_section_item(&l, "", i, dep_field))
        .collect()
}

/// Extract structured items from raw JSON or Markdown artifact text.
/// Used both by `for_each` fan-out and by post-step output contract verification (`minItems` / `maxItems`).
pub fn extract_items_from_content(
    raw_text: &str,
    item_key: Option<&str>,
    dep_field: Option<&str>,
    strict_item_key: bool,
) -> Vec<ForEachItem> {
    let trimmed = raw_text.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if trimmed.starts_with('[') || trimmed.starts_with('{') {
        match serde_json::from_str::<Value>(trimmed) {
            Ok(parsed) => {
                return extract_from_json_value_impl(parsed, item_key, dep_field, strict_item_key);
            }
            Err(_) => {
                // Corrupt JSON should never silently fall back to Markdown line splitting.
                return Vec::new();
            }
        }
    }
    parse_markdown_for_each_impl(raw_text, item_key, dep_field, strict_item_key)
}

pub fn normalize_json_for_each_array(
    arr: &[Value],
    dep_field: Option<&str>,
) -> Vec<ForEachItem> {
    arr.iter()
        .enumerate()
        .map(|(idx, entry)| {
            if !entry.is_object() {
                let s = match entry {
                    Value::String(s) => s.trim().to_string(),
                    other => other.to_string(),
                };
                return ForEachItem {
                    id: slugify_id(&s, &format!("item-{}", idx + 1)),
                    label: s,
                    raw: entry.clone(),
                    depends_on: Vec::new(),
                };
            }
            let obj = entry.as_object().unwrap();
            let str_pick = |keys: &[&str]| -> Option<String> {
                for &k in keys {
                    if let Some(v) = obj.get(k) {
                        if let Some(s) = v.as_str() {
                            if !s.trim().is_empty() {
                                return Some(s.trim().to_string());
                            }
                        } else if !v.is_null() {
                            return Some(v.to_string());
                        }
                    }
                }
                None
            };
            let id = str_pick(&["id", "key", "slug", "name", "title"])
                .unwrap_or_else(|| format!("item-{}", idx + 1));
            let label = str_pick(&["label", "title", "name", "description", "id"])
                .unwrap_or_else(|| format!("item-{}", idx + 1));
            let raw_deps = dep_field
                .filter(|s| !s.is_empty())
                .and_then(|df| obj.get(df))
                .or_else(|| obj.get("depends_on"))
                .or_else(|| obj.get("dependsOn"));
            ForEachItem {
                id,
                label,
                raw: entry.clone(),
                depends_on: parse_dependency_list(raw_deps),
            }
        })
        .collect()
}

pub fn parse_for_each_items<F, L, C>(
    step: &Value,
    doc: Option<&Value>,
    cwd: &str,
    var_values: &Map<String, Value>,
    read_file: &F,
    list_matches: Option<&L>,
    list_commits: Option<&C>,
    extra_ctx: Option<&Value>,
) -> Vec<ForEachItem>
where
    F: Fn(&str) -> Option<String>,
    L: Fn(&str, &str) -> Vec<String>,
    C: Fn(Option<&str>) -> Vec<GitCommit>,
{
    let Some(raw_items) = step.pointer("/execution/items").and_then(|v| v.as_str()) else {
        return Vec::new();
    };
    let eff_ctx = build_effective_ctx(doc, var_values, extra_ctx);
    let items_expr = substitute_vars(raw_items, var_values, Some(&eff_ctx))
        .trim()
        .to_string();
    if items_expr.is_empty() {
        return Vec::new();
    }

    let eff_cwd = if cwd.trim().is_empty() { "." } else { cwd.trim() };
    let item_key = step.pointer("/execution/item_key").and_then(|v| v.as_str());
    let dep_field = step
        .pointer("/execution/dependency_field")
        .and_then(|v| v.as_str());

    // Source A: Git commits (`steps.<id>.commits`, `commits`, `git.commits`)
    let commits_re = Regex::new(r"^steps\.([a-zA-Z0-9_-]+)\.commits$").unwrap();
    let commits_caps = commits_re.captures(&items_expr);
    if commits_caps.is_some() || items_expr == "commits" || items_expr == "git.commits" {
        let prod_id = commits_caps.as_ref().map(|c| c.get(1).unwrap().as_str());
        let mut commits: Vec<Value> = if let Some(pid) = prod_id {
            eff_ctx
                .pointer(&format!("/steps/{pid}/commits"))
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default()
        } else {
            eff_ctx
                .get("commits")
                .or_else(|| eff_ctx.pointer("/git/commits"))
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default()
        };

        if commits.is_empty() {
            if let Some(lc) = list_commits {
                commits = lc(prod_id)
                    .into_iter()
                    .map(|c| json!({ "sha": c.sha, "subject": c.subject }))
                    .collect();
            }
        }

        let sha_subj_re = Regex::new(r"^([a-f0-9]{6,40})[ \t]+(.*)$").unwrap();
        let hex_re = Regex::new(r"^[a-f0-9]+$").unwrap();
        return commits
            .into_iter()
            .enumerate()
            .map(|(idx, c)| {
                let (sha, subject) = if let Some(s) = c.as_str() {
                    let t = s.trim();
                    if let Some(caps) = sha_subj_re.captures(t) {
                        (
                            caps.get(1).unwrap().as_str().to_string(),
                            caps.get(2).unwrap().as_str().trim().to_string(),
                        )
                    } else {
                        (t.to_string(), String::new())
                    }
                } else if let Some(obj) = c.as_object() {
                    let sha = obj
                        .get("sha")
                        .or_else(|| obj.get("hash"))
                        .or_else(|| obj.get("commit"))
                        .or_else(|| obj.get("id"))
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string())
                        .unwrap_or_else(|| format!("commit-{}", idx + 1));
                    let subj = obj
                        .get("subject")
                        .or_else(|| obj.get("message"))
                        .or_else(|| obj.get("title"))
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .split('\n')
                        .next()
                        .unwrap_or("")
                        .trim()
                        .to_string();
                    (sha, subj)
                } else {
                    (format!("commit-{}", idx + 1), String::new())
                };
                let short_sha = if sha.len() > 7 && hex_re.is_match(&sha) {
                    sha[..7].to_string()
                } else {
                    sha.clone()
                };
                let label = if !subject.is_empty() {
                    format!("{short_sha} {subject}")
                } else {
                    short_sha.clone()
                };
                ForEachItem {
                    id: short_sha,
                    label,
                    raw: json!({ "sha": sha, "subject": subject }),
                    depends_on: Vec::new(),
                }
            })
            .collect();
    }

    // Source B: Artifact or in-memory context
    let step_out_re = Regex::new(r"^steps\.([a-zA-Z0-9_-]+)\.outputs\.(.+)$").unwrap();
    let out_re = Regex::new(r"^outputs\.(.+)$").unwrap();

    let mut resolved_path = if let Some(caps) = step_out_re.captures(&items_expr) {
        let up_id = caps.get(1).unwrap().as_str();
        let target_name = caps.get(2).unwrap().as_str();
        let up_step = doc
            .and_then(|d| d.get("steps"))
            .and_then(|s| s.as_array())
            .and_then(|arr| arr.iter().find(|s| s.get("id").and_then(|v| v.as_str()) == Some(up_id)));
        let found_out = up_step
            .and_then(|s| s.get("outputs"))
            .and_then(|o| o.as_array())
            .and_then(|arr| {
                arr.iter().find(|o| {
                    let oname = o.get("name").and_then(|v| v.as_str()).unwrap_or("");
                    oname == target_name
                        || substitute_vars(oname, var_values, Some(&eff_ctx)) == target_name
                        || strip_extension(oname) == strip_extension(target_name)
                })
            })
            .cloned()
            .unwrap_or_else(|| json!({ "name": target_name }));
        resolve_artifact_path(&found_out, eff_cwd, var_values, Some(&eff_ctx))
    } else if let Some(caps) = out_re.captures(&items_expr) {
        let target_name = caps.get(1).unwrap().as_str();
        let found_inp = step
            .get("inputs")
            .and_then(|i| i.as_array())
            .and_then(|arr| {
                arr.iter().find(|i| {
                    let iname = i.get("name").and_then(|v| v.as_str()).unwrap_or("");
                    iname == target_name
                        || substitute_vars(iname, var_values, Some(&eff_ctx)) == target_name
                        || strip_extension(iname) == strip_extension(target_name)
                })
            })
            .cloned()
            .unwrap_or_else(|| json!({ "name": target_name }));
        resolve_artifact_path(&found_inp, eff_cwd, var_values, Some(&eff_ctx))
    } else {
        resolve_artifact_path(&json!(items_expr), eff_cwd, var_values, Some(&eff_ctx))
    };

    if resolved_path.contains('*') {
        if let Some(lm) = list_matches {
            let dir = get_dir_name(&resolved_path);
            let base = get_base_name(&resolved_path);
            let matches = lm(dir, base);
            if let Some(m) = matches.first() {
                resolved_path = if m.contains('/') {
                    m.clone()
                } else {
                    join_path(dir, m)
                };
            }
        }
    }

    let disk_content = read_file(&resolved_path);
    let mut mem_val: Option<Value> = None;
    if disk_content.is_none() {
        let segs: Vec<&str> = items_expr.split('.').filter(|s| !s.is_empty()).collect();
        if !segs.is_empty() {
            mem_val = resolve_dotted_segments(&eff_ctx, &segs);
        }
    }

    if let Some(raw_text) = disk_content {
        let trimmed = raw_text.trim();
        if trimmed.is_empty() {
            return Vec::new();
        }
        if trimmed.starts_with('[') || trimmed.starts_with('{') {
            if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
                return extract_from_json_value(parsed, item_key, dep_field);
            }
        }
        return parse_markdown_for_each(&raw_text, item_key, dep_field);
    }

    match mem_val {
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return Vec::new();
            }
            if trimmed.starts_with('[') || trimmed.starts_with('{') {
                if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
                    return extract_from_json_value(parsed, item_key, dep_field);
                }
            }
            parse_markdown_for_each(&s, item_key, dep_field)
        }
        Some(v) if v.is_array() || v.is_object() => {
            extract_from_json_value(v, item_key, dep_field)
        }
        _ => Vec::new(),
    }
}

fn extract_from_json_value(
    parsed: Value,
    item_key: Option<&str>,
    dep_field: Option<&str>,
) -> Vec<ForEachItem> {
    extract_from_json_value_impl(parsed, item_key, dep_field, false)
}

fn extract_from_json_value_impl(
    parsed: Value,
    item_key: Option<&str>,
    dep_field: Option<&str>,
    strict_item_key: bool,
) -> Vec<ForEachItem> {
    if let Some(arr) = parsed.as_array() {
        return normalize_json_for_each_array(arr, dep_field);
    }
    if let Some(obj) = parsed.as_object() {
        if let Some(ik) = item_key.map(|s| s.trim()).filter(|s| !s.is_empty()) {
            let segs: Vec<&str> = ik.split('.').filter(|s| !s.is_empty()).collect();
            if let Some(sub) = resolve_dotted_segments(&parsed, &segs) {
                if let Some(arr) = sub.as_array() {
                    return normalize_json_for_each_array(arr, dep_field);
                }
            }
            if strict_item_key {
                return Vec::new();
            }
        }
        for val in obj.values() {
            if let Some(arr) = val.as_array() {
                return normalize_json_for_each_array(arr, dep_field);
            }
        }
    }
    Vec::new()
}

// ---------------------------------------------------------------------------
// Dependency-Aware Bounded Concurrency Runner
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct ItemRunOutput {
    pub ok: bool,
    pub value: Value,
}

#[derive(Debug, Clone)]
pub struct ConcurrencyItemResult {
    pub id: String,
    pub ok: bool,
    pub skipped: bool,
    pub aborted: bool,
    pub reason: Option<String>,
    pub value: Value,
}

#[derive(Debug, Clone)]
pub struct ConcurrencyBatchResult {
    pub results: Vec<ConcurrencyItemResult>,
    pub all_passed: bool,
    pub failed_items: Vec<ConcurrencyItemResult>,
}

pub async fn run_with_concurrency_and_deps<F>(
    items: Vec<ForEachItem>,
    max_concurrency: usize,
    is_aborted: Arc<AtomicBool>,
    run_item: F,
) -> ConcurrencyBatchResult
where
    F: Fn(ForEachItem, usize, usize) -> Pin<Box<dyn Future<Output = ItemRunOutput> + Send>>
        + Send
        + Sync,
{
    let total = items.len();
    if total == 0 {
        return ConcurrencyBatchResult {
            results: Vec::new(),
            all_passed: true,
            failed_items: Vec::new(),
        };
    }

    let limit = max_concurrency.max(1);
    let known_ids: HashSet<String> = items.iter().map(|it| it.id.clone()).collect();
    let mut statuses: Vec<&'static str> = vec!["pending"; total]; // pending | running | passed | failed
    let mut results: Vec<Option<ConcurrencyItemResult>> = vec![None; total];
    let mut by_id_status: HashMap<String, &'static str> = HashMap::new();
    for it in &items {
        by_id_status.insert(it.id.clone(), "pending");
    }

    let mut futs: FuturesUnordered<Pin<Box<dyn Future<Output = (usize, ItemRunOutput)> + Send>>> =
        FuturesUnordered::new();

    loop {
        // 1. Propagate dependency failures to pending items (fixed point)
        loop {
            let mut progressed = false;
            for idx in 0..total {
                if statuses[idx] != "pending" {
                    continue;
                }
                let failed_dep = items[idx]
                    .depends_on
                    .iter()
                    .find(|dep| {
                        known_ids.contains(*dep)
                            && by_id_status.get(*dep).copied() == Some("failed")
                    })
                    .cloned();
                if let Some(dep_id) = failed_dep {
                    statuses[idx] = "failed";
                    by_id_status.insert(items[idx].id.clone(), "failed");
                    results[idx] = Some(ConcurrencyItemResult {
                        id: items[idx].id.clone(),
                        ok: false,
                        skipped: true,
                        aborted: false,
                        reason: Some(format!("Dependency failed: {dep_id}")),
                        value: Value::Null,
                    });
                    progressed = true;
                }
            }
            if !progressed {
                break;
            }
        }

        // 2. Schedule ready pending items up to concurrency limit
        if !is_aborted.load(Ordering::SeqCst) {
            for idx in 0..total {
                if futs.len() >= limit {
                    break;
                }
                if statuses[idx] != "pending" {
                    continue;
                }
                let deps_met = items[idx].depends_on.iter().all(|dep| {
                    !known_ids.contains(dep)
                        || by_id_status.get(dep).copied() == Some("passed")
                });
                if !deps_met {
                    continue;
                }
                statuses[idx] = "running";
                by_id_status.insert(items[idx].id.clone(), "running");
                let item = items[idx].clone();
                let fut = run_item(item, idx, total);
                futs.push(Box::pin(async move { (idx, fut.await) }));
            }
        }

        // 3. Exit if nothing in flight
        if futs.is_empty() {
            break;
        }

        // 4. Wait for next item completion
        if let Some((idx, res)) = futs.next().await {
            let outcome_failed = !res.ok
                || matches!(
                    res.value.get("outcome").and_then(|v| v.as_str()),
                    Some("failed" | "fail" | "abort" | "error")
                );
            if outcome_failed {
                statuses[idx] = "failed";
                by_id_status.insert(items[idx].id.clone(), "failed");
                let reason = res
                    .value
                    .get("reason")
                    .or_else(|| res.value.get("error"))
                    .and_then(|v| v.as_str())
                    .map(String::from);
                results[idx] = Some(ConcurrencyItemResult {
                    id: items[idx].id.clone(),
                    ok: false,
                    skipped: false,
                    aborted: false,
                    reason,
                    value: res.value,
                });
            } else {
                statuses[idx] = "passed";
                by_id_status.insert(items[idx].id.clone(), "passed");
                results[idx] = Some(ConcurrencyItemResult {
                    id: items[idx].id.clone(),
                    ok: true,
                    skipped: false,
                    aborted: false,
                    reason: None,
                    value: res.value,
                });
            }
        }
    }

    // Any remaining pending items hit abort or cycle
    let aborted = is_aborted.load(Ordering::SeqCst);
    for idx in 0..total {
        if statuses[idx] == "pending" {
            statuses[idx] = "failed";
            results[idx] = Some(ConcurrencyItemResult {
                id: items[idx].id.clone(),
                ok: false,
                skipped: true,
                aborted,
                reason: Some(if aborted {
                    "Aborted".to_string()
                } else {
                    "Cyclic or unsatisfied dependency".to_string()
                }),
                value: Value::Null,
            });
        }
    }

    let final_results: Vec<ConcurrencyItemResult> = results
        .into_iter()
        .enumerate()
        .map(|(i, r)| {
            r.unwrap_or(ConcurrencyItemResult {
                id: items[i].id.clone(),
                ok: false,
                skipped: true,
                aborted,
                reason: Some("Not executed".to_string()),
                value: Value::Null,
            })
        })
        .collect();

    let failed_items: Vec<ConcurrencyItemResult> = final_results
        .iter()
        .filter(|r| !r.ok)
        .cloned()
        .collect();
    let all_passed = failed_items.is_empty() && !aborted;

    ConcurrencyBatchResult {
        results: final_results,
        all_passed,
        failed_items,
    }
}
