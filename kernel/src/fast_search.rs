//! fast_search.rs — Native Rust hot-path offload for workspace glob & grep.
//!
//! Zero external crate dependencies: skips `.git`, `node_modules`, `target`,
//! `.hz`, `dist`, `build`, and binary files, with strict result & byte caps so
//! large workspaces stay sub-50ms without JS GC pressure.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

const SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    ".hz",
    ".hzcode",
    "dist",
    "build",
    ".next",
    ".turbo",
    "__pycache__",
];

const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024; // 2 MiB per file cap for grep
const DEFAULT_MAX_RESULTS: usize = 500;
const HARD_MAX_RESULTS: usize = 5_000;

fn glob_match(pattern: &str, text: &str) -> bool {
    // Supports `*`, `**`, and `?` over normalized forward-slash relative paths.
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (m, n) = (p.len(), t.len());
    let mut dp = vec![vec![false; n + 1]; m + 1];
    dp[0][0] = true;
    for i in 1..=m {
        if p[i - 1] == '*' {
            dp[i][0] = dp[i - 1][0];
        }
    }
    for i in 1..=m {
        for j in 1..=n {
            if p[i - 1] == '*' {
                let is_double = (i >= 2 && p[i - 2] == '*') || (i < m && p[i] == '*');
                if is_double {
                    dp[i][j] = dp[i - 1][j] || dp[i][j - 1];
                } else {
                    dp[i][j] = dp[i - 1][j] || (t[j - 1] != '/' && dp[i][j - 1]);
                }
            } else if p[i - 1] == '?' {
                dp[i][j] = t[j - 1] != '/' && dp[i - 1][j - 1];
            } else {
                dp[i][j] = p[i - 1] == t[j - 1] && dp[i - 1][j - 1];
            }
        }
    }
    dp[m][n]
}

fn walk_files(root: &Path, dir: &Path, max_files: usize, out: &mut Vec<(String, PathBuf)>) {
    if out.len() >= max_files {
        return;
    }
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return,
    };
    let mut paths: Vec<PathBuf> = entries.filter_map(|e| e.ok().map(|x| x.path())).collect();
    paths.sort();
    for p in paths {
        if out.len() >= max_files {
            break;
        }
        let name = match p.file_name().and_then(|s| s.to_str()) {
            Some(n) => n,
            None => continue,
        };
        let meta = match fs::symlink_metadata(&p) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        if meta.is_dir() {
            if SKIP_DIRS.contains(&name) {
                continue;
            }
            walk_files(root, &p, max_files, out);
        } else if meta.is_file() {
            if let Ok(rel) = p.strip_prefix(root) {
                let norm = rel.to_string_lossy().replace('\\', "/");
                out.push((norm, p));
            }
        }
    }
}

/// Fast native Rust `fs.glob` over `root` matching `pattern`.
pub fn run_glob(root: &Path, pattern: &str, max_results: Option<usize>) -> Result<Value, String> {
    if !root.is_dir() {
        return Err(format!("HZ_INVALID_PARAMS: root is not a directory: {}", root.display()));
    }
    let limit = max_results.unwrap_or(DEFAULT_MAX_RESULTS).clamp(1, HARD_MAX_RESULTS);
    let mut files = Vec::new();
    walk_files(root, root, HARD_MAX_RESULTS * 4, &mut files);
    let mut matches = Vec::new();
    let pat = pattern.trim().trim_start_matches("./");
    let effective_pat = if pat.is_empty() { "**/*" } else { pat };
    for (rel, _) in files {
        if glob_match(effective_pat, &rel) || (!effective_pat.contains('/') && glob_match(effective_pat, rel.rsplit('/').next().unwrap_or(&rel))) {
            matches.push(rel);
            if matches.len() >= limit {
                break;
            }
        }
    }
    Ok(json!({
        "matches": matches,
        "count": matches.len(),
        "truncated": matches.len() >= limit,
        "engine": "rust-kernel"
    }))
}

/// Fast native Rust `fs.grep` (literal/case-insensitive substring scan) over `root`.
pub fn run_grep(
    root: &Path,
    query: &str,
    file_glob: Option<&str>,
    case_sensitive: bool,
    max_results: Option<usize>,
) -> Result<Value, String> {
    if query.is_empty() {
        return Err("HZ_INVALID_PARAMS: grep query must not be empty".into());
    }
    if !root.is_dir() {
        return Err(format!("HZ_INVALID_PARAMS: root is not a directory: {}", root.display()));
    }
    let limit = max_results.unwrap_or(DEFAULT_MAX_RESULTS).clamp(1, HARD_MAX_RESULTS);
    let needle = if case_sensitive { query.to_string() } else { query.to_lowercase() };

    let mut files = Vec::new();
    walk_files(root, root, HARD_MAX_RESULTS * 4, &mut files);

    let mut hits = Vec::new();
    let mut files_scanned = 0usize;
    for (rel, full) in files {
        if let Some(g) = file_glob {
            let g = g.trim().trim_start_matches("./");
            if !g.is_empty() && !glob_match(g, &rel) && !glob_match(g, rel.rsplit('/').next().unwrap_or(&rel)) {
                continue;
            }
        }
        let meta = match fs::metadata(&full) {
            Ok(m) => m,
            Err(_) => continue,
        };
        if meta.len() > MAX_FILE_BYTES {
            continue;
        }
        let bytes = match fs::read(&full) {
            Ok(b) => b,
            Err(_) => continue,
        };
        // Skip binary files (NUL byte in first 4 KiB)
        if bytes.iter().take(4096).any(|&b| b == 0) {
            continue;
        }
        let text = match std::str::from_utf8(&bytes) {
            Ok(s) => s,
            Err(_) => continue,
        };
        files_scanned += 1;
        for (idx, line) in text.lines().enumerate() {
            let matched = if case_sensitive {
                line.contains(&needle)
            } else {
                line.to_lowercase().contains(&needle)
            };
            if matched {
                let preview: String = line.chars().take(240).collect();
                hits.push(json!({
                    "path": rel,
                    "line": idx + 1,
                    "text": preview
                }));
                if hits.len() >= limit {
                    return Ok(json!({
                        "matches": hits,
                        "count": hits.len(),
                        "filesScanned": files_scanned,
                        "truncated": true,
                        "engine": "rust-kernel"
                    }));
                }
            }
        }
    }
    Ok(json!({
        "matches": hits,
        "count": hits.len(),
        "filesScanned": files_scanned,
        "truncated": false,
        "engine": "rust-kernel"
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn glob_and_grep_work_on_temp_dir() {
        let tmp = std::env::temp_dir().join(format!("hz-fast-search-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join("src")).unwrap();
        fs::create_dir_all(tmp.join("node_modules/pkg")).unwrap();
        fs::write(tmp.join("src/a.ts"), "export function helloWorld() { return 42; }\n").unwrap();
        fs::write(tmp.join("node_modules/pkg/b.ts"), "helloWorld ignored\n").unwrap();

        let g = run_glob(&tmp, "**/*.ts", None).unwrap();
        assert_eq!(g["count"], 1);
        assert_eq!(g["matches"][0], "src/a.ts");

        let s = run_grep(&tmp, "helloworld", Some("*.ts"), false, None).unwrap();
        assert_eq!(s["count"], 1);
        assert_eq!(s["matches"][0]["path"], "src/a.ts");
        assert_eq!(s["matches"][0]["line"], 1);

        let _ = fs::remove_dir_all(&tmp);
    }
}
