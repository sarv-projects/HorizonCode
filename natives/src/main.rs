//! hz-natives — Unprivileged native Rust accelerator for HorizonCode.
//!
//! Deliberately isolated from `hz-kernel` so C/FFI parsers (tree-sitter) and
//! search engines (grep-searcher / ignore) never enter the trust kernel TCB.
//!
//! Commands (all emit single-line JSON on stdout):
//!   hz-natives version
//!   hz-natives grep --root <dir> --pattern <regex> [--glob <glob>] [--max <N>]
//!   hz-natives ast-outline --file <path>
//!   hz-natives ast-symbols --root <dir> [--query <q>] [--max <N>]

use grep_regex::RegexMatcherBuilder;
use grep_searcher::sinks::UTF8;
use grep_searcher::{BinaryDetection, SearcherBuilder};
use ignore::overrides::OverrideBuilder;
use ignore::WalkBuilder;
use serde::Serialize;
use serde_json::json;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tree_sitter::{Language, Node, Parser};

const SKIP_DIRS: &[&str] = &[
    ".git",
    ".jj",
    "node_modules",
    "target",
    ".hz",
    ".hzcode",
    "dist",
    "build",
    "repo_take",
    ".next",
    ".turbo",
    "__pycache__",
];

#[derive(Serialize)]
struct GrepMatch {
    file: String,
    line: u64,
    text: String,
}

#[derive(Serialize)]
struct AstSymbol {
    file: String,
    name: String,
    kind: String,
    line: usize,
    end_line: usize,
    signature: String,
}

fn language_for_ext(ext: &str) -> Option<(Language, &'static str)> {
    match ext {
        "rs" => Some((tree_sitter_rust::LANGUAGE.into(), "rust")),
        "ts" | "mts" | "cts" => Some((tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(), "typescript")),
        "tsx" => Some((tree_sitter_typescript::LANGUAGE_TSX.into(), "tsx")),
        "js" | "jsx" | "mjs" | "cjs" => Some((tree_sitter_javascript::LANGUAGE.into(), "javascript")),
        "py" => Some((tree_sitter_python::LANGUAGE.into(), "python")),
        "go" => Some((tree_sitter_go::LANGUAGE.into(), "go")),
        _ => None,
    }
}

fn norm_rel(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

fn should_skip_dir(name: &str) -> bool {
    SKIP_DIRS.contains(&name)
}

fn cmd_grep(args: &[String]) -> Result<serde_json::Value, String> {
    let mut root = PathBuf::from(".");
    let mut pattern = String::new();
    let mut glob_filter: Option<String> = None;
    let mut max_results: usize = 200;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--root" => {
                i += 1;
                if i < args.len() {
                    root = PathBuf::from(&args[i]);
                }
            }
            "--pattern" => {
                i += 1;
                if i < args.len() {
                    pattern = args[i].clone();
                }
            }
            "--glob" => {
                i += 1;
                if i < args.len() {
                    glob_filter = Some(args[i].clone());
                }
            }
            "--max" => {
                i += 1;
                if i < args.len() {
                    max_results = args[i].parse().unwrap_or(200).clamp(1, 5000);
                }
            }
            _ => {}
        }
        i += 1;
    }

    if pattern.is_empty() {
        return Err("missing --pattern".to_string());
    }

    let matcher = RegexMatcherBuilder::new()
        .line_terminator(Some(b'\n'))
        .build(&pattern)
        .map_err(|e| format!("invalid regex: {e}"))?;

    let mut overrides = OverrideBuilder::new(&root);
    for dir in SKIP_DIRS {
        let _ = overrides.add(&format!("!**/{dir}/**"));
    }
    if let Some(ref g) = glob_filter {
        overrides.add(g).map_err(|e| format!("invalid glob: {e}"))?;
    }
    let compiled_overrides = overrides.build().map_err(|e| format!("overrides: {e}"))?;

    let matches: Arc<Mutex<Vec<GrepMatch>>> = Arc::new(Mutex::new(Vec::new()));
    let truncated = Arc::new(Mutex::new(false));
    let root_canon = root.clone();

    let walker = WalkBuilder::new(&root)
        .hidden(false)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .overrides(compiled_overrides)
        .filter_entry(|entry| {
            if entry.depth() == 0 {
                return true;
            }
            if entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false) {
                if let Some(name) = entry.file_name().to_str() {
                    return !should_skip_dir(name);
                }
            }
            true
        })
        .build_parallel();

    walker.run(|| {
        let matcher = matcher.clone();
        let matches = Arc::clone(&matches);
        let truncated = Arc::clone(&truncated);
        let root_canon = root_canon.clone();
        let mut searcher = SearcherBuilder::new()
            .binary_detection(BinaryDetection::quit(b'\x00'))
            .line_number(true)
            .build();

        Box::new(move |entry_res| {
            if let Ok(guard) = matches.lock() {
                if guard.len() >= max_results {
                    if let Ok(mut t) = truncated.lock() {
                        *t = true;
                    }
                    return ignore::WalkState::Quit;
                }
            }
            let entry = match entry_res {
                Ok(e) => e,
                Err(_) => return ignore::WalkState::Continue,
            };
            if !entry.file_type().map(|ft| ft.is_file()).unwrap_or(false) {
                return ignore::WalkState::Continue;
            }
            let path = entry.path();
            let rel = norm_rel(&root_canon, path);
            let mut local: Vec<GrepMatch> = Vec::new();
            let mut local_truncated = false;
            let _ = searcher.search_path(
                &matcher,
                path,
                UTF8(|lnum, line| {
                    if local.len() >= max_results {
                        local_truncated = true;
                        return Ok(false);
                    }
                    let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
                    let capped: String = if trimmed.chars().count() > 4096 {
                        trimmed.chars().take(4096).collect()
                    } else {
                        trimmed.to_string()
                    };
                    local.push(GrepMatch {
                        file: rel.clone(),
                        line: lnum,
                        text: capped,
                    });
                    Ok(true)
                }),
            );
            if local_truncated {
                if let Ok(mut t) = truncated.lock() {
                    *t = true;
                }
            }
            if !local.is_empty() {
                if let Ok(mut guard) = matches.lock() {
                    for m in local {
                        if guard.len() >= max_results {
                            if let Ok(mut t) = truncated.lock() {
                                *t = true;
                            }
                            return ignore::WalkState::Quit;
                        }
                        guard.push(m);
                    }
                }
            }
            ignore::WalkState::Continue
        })
    });

    let mut final_matches = matches.lock().map(|g| g.len()).unwrap_or(0);
    let mut out = Vec::with_capacity(final_matches);
    if let Ok(mut guard) = matches.lock() {
        guard.sort_by(|a, b| a.file.cmp(&b.file).then(a.line.cmp(&b.line)));
        out.append(&mut *guard);
        final_matches = out.len();
    }
    let is_trunc = truncated.lock().map(|t| *t).unwrap_or(false);

    Ok(json!({
        "ok": true,
        "engine": "hz-natives:grep-searcher",
        "count": final_matches,
        "truncated": is_trunc,
        "matches": out,
    }))
}

fn extract_node_name(node: Node, src: &[u8]) -> Option<String> {
    if node.kind() == "impl_item" {
        if let Some(ty) = node.child_by_field_name("type") {
            if let Ok(txt) = ty.utf8_text(src) {
                let first = txt
                    .split(|c: char| !c.is_alphanumeric() && c != '_' && c != '$')
                    .find(|s| !s.is_empty());
                if let Some(id) = first {
                    return Some(id.to_string());
                }
            }
        }
    }
    for field in ["name", "declarator"] {
        if let Some(child) = node.child_by_field_name(field) {
            if let Ok(txt) = child.utf8_text(src) {
                let first = txt
                    .split(|c: char| !c.is_alphanumeric() && c != '_' && c != '$')
                    .find(|s| !s.is_empty());
                if let Some(id) = first {
                    return Some(id.to_string());
                }
            }
        }
    }
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        if matches!(
            child.kind(),
            "identifier" | "type_identifier" | "property_identifier" | "field_identifier"
        ) {
            if let Ok(txt) = child.utf8_text(src) {
                if !txt.is_empty() {
                    return Some(txt.to_string());
                }
            }
        }
    }
    None
}

fn symbol_kind_for_node(kind: &str) -> Option<&'static str> {
    match kind {
        "function_item" | "function_declaration" | "function_definition" | "generator_function_declaration" => Some("function"),
        "method_definition" | "method_declaration" => Some("method"),
        "struct_item" => Some("struct"),
        "enum_item" | "enum_declaration" => Some("enum"),
        "trait_item" => Some("trait"),
        "impl_item" => Some("impl"),
        "mod_item" => Some("module"),
        "class_declaration" | "class_definition" => Some("class"),
        "interface_declaration" => Some("interface"),
        "type_alias_declaration" | "type_item" | "type_spec" => Some("type"),
        _ => None,
    }
}

const MAX_AST_FILE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_AST_RECURSION_DEPTH: usize = 256;

fn collect_ast_symbols(
    node: Node,
    src: &[u8],
    file: &str,
    depth: usize,
    out: &mut Vec<AstSymbol>,
) {
    if depth > MAX_AST_RECURSION_DEPTH {
        return;
    }
    if let Some(sym_kind) = symbol_kind_for_node(node.kind()) {
        if let Some(name) = extract_node_name(node, src) {
            let line = node.start_position().row + 1;
            let end_line = node.end_position().row + 1;
            let raw_text = node.utf8_text(src).unwrap_or("");
            let sig = raw_text
                .lines()
                .next()
                .unwrap_or("")
                .trim()
                .chars()
                .take(160)
                .collect::<String>();
            out.push(AstSymbol {
                file: file.to_string(),
                name,
                kind: sym_kind.to_string(),
                line,
                end_line,
                signature: sig,
            });
        }
    }
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        collect_ast_symbols(child, src, file, depth + 1, out);
    }
}

fn parse_file_symbols(path: &Path, display_name: &str) -> Result<(String, Vec<AstSymbol>), String> {
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
    let (lang, lang_name) = language_for_ext(ext)
        .ok_or_else(|| format!("unsupported tree-sitter extension: .{ext}"))?;
    let meta = fs::metadata(path).map_err(|e| format!("stat {}: {e}", path.display()))?;
    if meta.len() > MAX_AST_FILE_BYTES {
        return Err(format!(
            "file {} exceeds {} byte AST size cap ({} bytes)",
            path.display(),
            MAX_AST_FILE_BYTES,
            meta.len()
        ));
    }
    let source = fs::read_to_string(path).map_err(|e| format!("read {}: {e}", path.display()))?;
    let mut parser = Parser::new();
    parser
        .set_language(&lang)
        .map_err(|e| format!("set_language {lang_name}: {e}"))?;
    let tree = parser
        .parse(&source, None)
        .ok_or_else(|| "tree-sitter parse returned None".to_string())?;
    let mut out = Vec::new();
    collect_ast_symbols(tree.root_node(), source.as_bytes(), display_name, 0, &mut out);
    Ok((lang_name.to_string(), out))
}

fn cmd_ast_outline(args: &[String]) -> Result<serde_json::Value, String> {
    let mut file = PathBuf::new();
    let mut root: Option<PathBuf> = None;
    let mut i = 0;
    while i < args.len() {
        if args[i] == "--file" && i + 1 < args.len() {
            file = PathBuf::from(&args[i + 1]);
            i += 1;
        } else if args[i] == "--root" && i + 1 < args.len() {
            root = Some(PathBuf::from(&args[i + 1]));
            i += 1;
        }
        i += 1;
    }
    if file.as_os_str().is_empty() {
        return Err("missing --file".to_string());
    }
    if let Some(root_dir) = root {
        let root_canon = fs::canonicalize(&root_dir)
            .map_err(|e| format!("invalid --root: {e}"))?;
        let file_canon = fs::canonicalize(&file)
            .map_err(|e| format!("invalid --file: {e}"))?;
        if !file_canon.starts_with(&root_canon) {
            return Err("--file escapes --root boundary".to_string());
        }
        file = file_canon;
    }
    let display = file.to_string_lossy().replace('\\', "/");
    let (lang, symbols) = parse_file_symbols(&file, &display)?;
    Ok(json!({
        "ok": true,
        "engine": "hz-natives:tree-sitter",
        "language": lang,
        "file": display,
        "count": symbols.len(),
        "symbols": symbols,
    }))
}

fn cmd_ast_symbols(args: &[String]) -> Result<serde_json::Value, String> {
    let mut root = PathBuf::from(".");
    let mut query: Option<String> = None;
    let mut max_results: usize = 200;

    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--root" if i + 1 < args.len() => {
                root = PathBuf::from(&args[i + 1]);
                i += 1;
            }
            "--query" if i + 1 < args.len() => {
                query = Some(args[i + 1].to_lowercase());
                i += 1;
            }
            "--max" if i + 1 < args.len() => {
                max_results = args[i + 1].parse().unwrap_or(200).clamp(1, 5000);
                i += 1;
            }
            _ => {}
        }
        i += 1;
    }

    let walker = WalkBuilder::new(&root)
        .hidden(false)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .filter_entry(|entry| {
            if entry.depth() == 0 {
                return true;
            }
            if entry.file_type().map(|ft| ft.is_dir()).unwrap_or(false) {
                if let Some(name) = entry.file_name().to_str() {
                    return !should_skip_dir(name);
                }
            }
            true
        })
        .build();

    let mut all: Vec<AstSymbol> = Vec::new();
    let mut files_parsed: usize = 0;
    let mut truncated = false;

    for entry in walker.flatten() {
        if truncated {
            break;
        }
        if !entry.file_type().map(|ft| ft.is_file()).unwrap_or(false) {
            continue;
        }
        let path = entry.path();
        let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
        if language_for_ext(ext).is_none() {
            continue;
        }
        let rel = norm_rel(&root, path);
        if let Ok((_lang, syms)) = parse_file_symbols(path, &rel) {
            files_parsed += 1;
            for sym in syms {
                if let Some(ref q) = query {
                    if !sym.name.to_lowercase().contains(q) {
                        continue;
                    }
                }
                if all.len() >= max_results {
                    truncated = true;
                    break;
                }
                all.push(sym);
            }
        }
    }

    Ok(json!({
        "ok": true,
        "engine": "hz-natives:tree-sitter",
        "filesParsed": files_parsed,
        "count": all.len(),
        "truncated": truncated,
        "symbols": all,
    }))
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let sub = args.first().map(|s| s.as_str()).unwrap_or("version");
    let res = match sub {
        "version" => Ok(json!({
            "ok": true,
            "name": "hz-natives",
            "version": env!("CARGO_PKG_VERSION"),
            "engines": ["grep-searcher", "ignore", "tree-sitter"],
            "languages": ["rust", "typescript", "tsx", "javascript", "python", "go"],
        })),
        "grep" => cmd_grep(&args[1..]),
        "ast-outline" => cmd_ast_outline(&args[1..]),
        "ast-symbols" => cmd_ast_symbols(&args[1..]),
        other => Err(format!("unknown subcommand: {other}")),
    };

    match res {
        Ok(val) => {
            println!("{}", val);
        }
        Err(err) => {
            println!("{}", json!({ "ok": false, "error": err }));
            std::process::exit(1);
        }
    }
}
