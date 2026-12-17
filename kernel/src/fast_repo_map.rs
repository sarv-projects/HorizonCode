//! Native Rust workspace symbol & import indexer for `repo.map` JSON-RPC (Wave 27).
//!
//! Zero external crate dependencies, zero non-test `.unwrap()`. Walks the workspace
//! skipping build/VCS directories, extracts top-level symbol declarations and local
//! import edges across TS/JS/Rust/Python/Go, and ranks files by reference hub score.

use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::path::Path;

const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    ".hz",
    "dist",
    "build",
    "repo_take",
    ".next",
    "__pycache__",
];

const MAX_FILE_BYTES: u64 = 512 * 1024;
const DEFAULT_MAX_FILES: usize = 500;
const DEFAULT_MAX_SYMBOLS: usize = 4000;

fn is_code_ext(ext: &str) -> bool {
    matches!(
        ext,
        "ts" | "tsx" | "js" | "jsx" | "mts" | "cts" | "rs" | "py" | "go"
    )
}

fn extract_symbols_and_imports(content: &str, ext: &str) -> (Vec<Value>, Vec<String>) {
    let mut symbols = Vec::new();
    let mut imports = Vec::new();

    for (idx, raw) in content.lines().enumerate() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with("//") || line.starts_with('#') || line.starts_with('*') {
            continue;
        }
        let line_no = idx + 1;

        match ext {
            "ts" | "tsx" | "js" | "jsx" | "mts" | "cts" => {
                if line.starts_with("import ") {
                    if let Some(from_idx) = line.find(" from ") {
                        let rest = line[from_idx + 6..].trim().trim_end_matches(';');
                        let trimmed = rest.trim_matches(|c| c == '"' || c == '\'');
                        if !trimmed.is_empty() {
                            imports.push(trimmed.to_string());
                        }
                    }
                    continue;
                }
                let stripped = line
                    .strip_prefix("export default ")
                    .or_else(|| line.strip_prefix("export "))
                    .unwrap_or(line);
                let stripped = stripped.strip_prefix("async ").unwrap_or(stripped);
                for (kw, kind) in [
                    ("function ", "function"),
                    ("class ", "class"),
                    ("interface ", "interface"),
                    ("type ", "type"),
                    ("enum ", "enum"),
                    ("const ", "const"),
                ] {
                    if let Some(rest) = stripped.strip_prefix(kw) {
                        if kind == "const" && !line.starts_with("export ") {
                            break;
                        }
                        let name: String = rest
                            .chars()
                            .take_while(|c| c.is_alphanumeric() || *c == '_' || *c == '$')
                            .collect();
                        if !name.is_empty() {
                            symbols.push(json!({ "name": name, "kind": kind, "line": line_no }));
                        }
                        break;
                    }
                }
            }
            "rs" => {
                if let Some(rest) = line.strip_prefix("use crate::") {
                    let target = rest
                        .split(|c: char| c == ':' || c == ';' || c == '{' || c.is_whitespace())
                        .next()
                        .unwrap_or("");
                    if !target.is_empty() {
                        imports.push(target.to_string());
                    }
                    continue;
                }
                let stripped = line
                    .strip_prefix("pub(crate) ")
                    .or_else(|| line.strip_prefix("pub "))
                    .unwrap_or(line);
                let stripped = stripped.strip_prefix("async ").unwrap_or(stripped);
                for (kw, kind) in [
                    ("fn ", "function"),
                    ("struct ", "struct"),
                    ("enum ", "enum"),
                    ("trait ", "trait"),
                    ("mod ", "module"),
                ] {
                    if let Some(rest) = stripped.strip_prefix(kw) {
                        let name: String = rest
                            .chars()
                            .take_while(|c| c.is_alphanumeric() || *c == '_')
                            .collect();
                        if !name.is_empty() {
                            symbols.push(json!({ "name": name, "kind": kind, "line": line_no }));
                        }
                        break;
                    }
                }
            }
            "py" => {
                if let Some(rest) = line.strip_prefix("from ") {
                    if let Some(mod_name) = rest.split_whitespace().next() {
                        imports.push(mod_name.to_string());
                    }
                    continue;
                }
                for (kw, kind) in [("def ", "function"), ("async def ", "function"), ("class ", "class")] {
                    if let Some(rest) = line.strip_prefix(kw) {
                        let name: String = rest
                            .chars()
                            .take_while(|c| c.is_alphanumeric() || *c == '_')
                            .collect();
                        if !name.is_empty() {
                            symbols.push(json!({ "name": name, "kind": kind, "line": line_no }));
                        }
                        break;
                    }
                }
            }
            "go" => {
                for (kw, kind) in [("func ", "function"), ("type ", "type")] {
                    if let Some(rest) = line.strip_prefix(kw) {
                        let name: String = rest
                            .chars()
                            .take_while(|c| c.is_alphanumeric() || *c == '_')
                            .collect();
                        if !name.is_empty() {
                            symbols.push(json!({ "name": name, "kind": kind, "line": line_no }));
                        }
                        break;
                    }
                }
            }
            _ => {}
        }
    }

    (symbols, imports)
}

fn walk_code_files(root: &Path, dir: &Path, out: &mut Vec<String>, max_files: usize) {
    if out.len() >= max_files {
        return;
    }
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return,
    };
    let mut paths: Vec<_> = entries.flatten().map(|e| e.path()).collect();
    paths.sort();

    for path in paths {
        if out.len() >= max_files {
            return;
        }
        let meta = match fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            let name = path.file_name().and_then(|s| s.to_str()).unwrap_or("");
            if SKIP_DIRS.contains(&name) {
                continue;
            }
            walk_code_files(root, &path, out, max_files);
        } else if meta.is_file() && meta.len() <= MAX_FILE_BYTES {
            let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("");
            if is_code_ext(ext) {
                if let Ok(rel) = path.strip_prefix(root) {
                    out.push(rel.to_string_lossy().replace('\\', "/"));
                }
            }
        }
    }
}

pub fn run_repo_map(
    root: &Path,
    max_files: Option<usize>,
    max_symbols: Option<usize>,
) -> Result<Value, String> {
    if !root.exists() || !root.is_dir() {
        return Err(format!("HZ_INVALID_PARAMS: repo.map root does not exist: {}", root.display()));
    }
    let file_cap = max_files.unwrap_or(DEFAULT_MAX_FILES).min(2000);
    let sym_cap = max_symbols.unwrap_or(DEFAULT_MAX_SYMBOLS).min(10_000);

    let mut rel_files = Vec::new();
    walk_code_files(root, root, &mut rel_files, file_cap);

    let mut in_degree: HashMap<String, usize> = HashMap::new();
    let mut entries: Vec<(String, Vec<Value>, Vec<String>)> = Vec::new();
    let mut total_symbols = 0usize;

    for rel in &rel_files {
        if total_symbols >= sym_cap {
            break;
        }
        let full = root.join(rel);
        let bytes = match fs::read(&full) {
            Ok(b) => b,
            Err(_) => continue,
        };
        if bytes.iter().take(1024).any(|&b| b == 0) {
            continue;
        }
        let content = String::from_utf8_lossy(&bytes);
        let ext = full.extension().and_then(|s| s.to_str()).unwrap_or("");
        let (mut syms, imps) = extract_symbols_and_imports(&content, ext);
        let remaining = sym_cap.saturating_sub(total_symbols);
        if syms.len() > remaining {
            syms.truncate(remaining);
        }
        total_symbols += syms.len();
        for imp in &imps {
            if let Some(key) = normalize_import_key(&rel, imp) {
                *in_degree.entry(key).or_insert(0) += 1;
            }
        }
        entries.push((rel.clone(), syms, imps));
    }

    let mut ranked: Vec<Value> = entries
        .into_iter()
        .map(|(path, symbols, imports)| {
            let full_key = normalize_file_key(&path);
            let mut deg = *in_degree.get(&full_key).unwrap_or(&0);
            if let Some(dir_key) = full_key.strip_suffix("/index") {
                deg += *in_degree.get(dir_key).unwrap_or(&0);
            }
            if let Some(parent_stem) = parent_stem_key(&full_key) {
                if parent_stem != full_key {
                    deg += *in_degree.get(&parent_stem).unwrap_or(&0);
                }
            }
            let rank = deg + symbols.len();
            json!({
                "path": path,
                "rank": rank,
                "symbols": symbols,
                "imports": imports,
            })
        })
        .collect();

    ranked.sort_by(|a, b| {
        let ra = a.get("rank").and_then(Value::as_u64).unwrap_or(0);
        let rb = b.get("rank").and_then(Value::as_u64).unwrap_or(0);
        rb.cmp(&ra)
    });

    Ok(json!({
        "engine": "rust-kernel",
        "fileCount": ranked.len(),
        "symbolCount": total_symbols,
        "files": ranked,
    }))
}

fn strip_code_ext(s: &str) -> &str {
    for ext in [
        ".tsx", ".ts", ".jsx", ".js", ".mjs", ".cjs", ".mts", ".cts", ".rs", ".py", ".go",
    ] {
        if let Some(stripped) = s.strip_suffix(ext) {
            return stripped;
        }
    }
    s
}

fn normalize_file_key(rel: &str) -> String {
    let norm = rel.replace('\\', "/");
    let trimmed = norm.trim_start_matches("./").trim_start_matches('/');
    strip_code_ext(trimmed).to_string()
}

fn parent_stem_key(normalized_key: &str) -> Option<String> {
    let mut parts = normalized_key.rsplit('/');
    let stem = parts.next()?;
    let parent = parts.next()?;
    if stem.is_empty() || parent.is_empty() {
        return None;
    }
    Some(format!("{parent}/{stem}"))
}

fn normalize_import_key(importer_rel: &str, imp: &str) -> Option<String> {
    let raw = imp.trim().replace('\\', "/");
    if raw.is_empty() {
        return None;
    }
    if raw.starts_with("./") || raw.starts_with("../") {
        let importer_norm = importer_rel.replace('\\', "/");
        let mut stack: Vec<&str> = importer_norm
            .rsplit_once('/')
            .map(|(dir, _)| dir.split('/').filter(|s| !s.is_empty()).collect())
            .unwrap_or_default();
        for seg in raw.split('/') {
            match seg {
                "" | "." => {}
                ".." => {
                    stack.pop();
                }
                other => stack.push(other),
            }
        }
        let joined = stack.join("/");
        let key = strip_code_ext(&joined).to_string();
        return (!key.is_empty()).then_some(key);
    }
    let cleaned = raw
        .trim_start_matches("@/")
        .trim_start_matches("~/")
        .replace("::", "/");
    let stripped = strip_code_ext(cleaned.trim_matches('/'));
    if stripped.is_empty() {
        return None;
    }
    if let Some(ps) = parent_stem_key(stripped) {
        Some(ps)
    } else {
        Some(stripped.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fast_repo_map_extracts_symbols_and_imports() {
        let tmp = std::env::temp_dir().join(format!("hz_repo_map_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).expect("create temp dir");
        fs::write(
            tmp.join("math.ts"),
            "export function add(a: number, b: number) { return a + b; }\nexport interface Pair { a: number; b: number }\n",
        )
        .expect("write math.ts");
        fs::write(
            tmp.join("app.ts"),
            "import { add } from './math';\nexport class Runner { run() { return add(1, 2); } }\n",
        )
        .expect("write app.ts");

        let res = run_repo_map(&tmp, Some(20), Some(100)).expect("run_repo_map");
        assert_eq!(res.get("engine").and_then(Value::as_str), Some("rust-kernel"));
        assert_eq!(res.get("fileCount").and_then(Value::as_u64), Some(2));
        assert!(res.get("symbolCount").and_then(Value::as_u64).unwrap_or(0) >= 3);

        let _ = fs::remove_dir_all(&tmp);
    }
}
