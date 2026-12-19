//! Execpolicy: a declarative command allowlist for `shell.exec` admission.
//!
//! Modeled on HorizonCode's execpolicy (HorizonCode architecture spec): a
//! `Policy` keyed by the first program token, `PrefixRule`s whose trailing args
//! match a pattern, `NetworkRule`s with a normalized host, an order-independent
//! `fingerprint()`, and a runtime `amend` path under a file lock. This module is
//! PURE LOGIC (the matcher does no I/O) plus a fail-closed on-disk loader, so it
//! is fully unit-testable here regardless of LSM availability (context.json: the
//! command allowlist is one of the two pure-logic pieces to cover deeply).
//!
//! LAW reuse: `fingerprint()` hashes through `canon::canonical_json` +
//! `canon::sha256_hex` — the SAME canonical-JSON + SHA-256 contract the event
//! and receipt chains use. NO new hash scheme is introduced (context.json
//! contribution rule).
//!
//! Decision precedence is most-restrictive-wins: `Decision` has an `Ord` where
//! `Deny > Ask > Allow`, so the maximum over all matching rules is the answer.
//! That is consistent with docs/11 R1 (deny > ask > allow); the guard wires an
//! allowlist `Deny` BEFORE its policy rules so an allowlist deny wins (R1), and
//! an allowlist `Allow` admits. A command with no matching rule yields `None`
//! ("no allowlist opinion") and the guard falls through to its existing flow
//! unchanged — so `shell.exec` with no allowlist file present behaves EXACTLY
//! as today (ask).
//!
//! Reduced form (documented per the house style):
//!  - `canonical_key` uses Unicode NFC-less simple lowercasing (`char::to_lowercase`
//!    over the whole string). Full Unicode case-folding + NFD would need a
//!    unicode-normalization dependency; simple lowercasing is the reduced form
//!    and is sufficient for the ASCII/Latin command names in practice. Documented
//!    here as the residual; the index and the matcher use the SAME reduced key so
//!    they never disagree.
//!  - a malformed allowlist file FAILS CLOSED as a typed `AllowlistError`
//!    (`HZ_PRECONDITION_FAILED` class), mirroring `guard.rs::read_policy_rules`.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::canon;

/* --------------------------------- Decision -------------------------------- */

/// The three guard answers an allowlist rule can carry. `Ord` is
/// `Allow < Ask < Deny` so a `max` over matching rules is most-restrictive-wins
/// (the docs/11 R1 spirit).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Decision {
    Allow,
    Ask,
    Deny,
}

impl Decision {
    /// The wire string the guard already uses.
    pub fn as_str(self) -> &'static str {
        match self {
            Decision::Allow => "allow",
            Decision::Ask => "ask",
            Decision::Deny => "deny",
        }
    }

    fn parse(s: &str) -> Option<Decision> {
        match s {
            "allow" => Some(Decision::Allow),
            "ask" => Some(Decision::Ask),
            "deny" => Some(Decision::Deny),
            _ => None,
        }
    }
}

/// Most-restrictive-wins aggregation over a set of matching decisions: the max
/// (`Deny` beats `Ask` beats `Allow`). `None` when nothing matched.
pub fn from_matches<I: IntoIterator<Item = Decision>>(matches: I) -> Option<Decision> {
    matches.into_iter().max()
}

/* ------------------------------- PatternToken ------------------------------ */

/// One token position in a prefix pattern's trailing args.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PatternToken {
    /// Exactly this literal (subject to the pattern's canonical-matching flag).
    Single(String),
    /// Any one of these literals.
    Alts(Vec<String>),
}

impl PatternToken {
    fn matches(&self, arg: &str, canonical_matching: bool) -> bool {
        match self {
            PatternToken::Single(s) => token_eq(s, arg, canonical_matching),
            PatternToken::Alts(alts) => alts
                .iter()
                .any(|alt| token_eq(alt, arg, canonical_matching)),
        }
    }

    fn debug_key(&self) -> String {
        match self {
            PatternToken::Single(s) => format!("S:{}", s),
            PatternToken::Alts(alts) => format!("A:{}", alts.join("|")),
        }
    }
}

/// `canonical_key` of a string: the reduced-form Unicode-caseless key (simple
/// lowercasing over the whole string). See the module header for why this is the
/// reduced form (no unicode-normalization dependency) and that the index and the
/// matcher share it.
pub fn canonical_key(s: &str) -> String {
    s.chars().flat_map(char::to_lowercase).collect()
}

fn token_eq(pattern: &str, arg: &str, canonical_matching: bool) -> bool {
    if canonical_matching {
        canonical_key(pattern) == canonical_key(arg)
    } else {
        pattern == arg
    }
}

/// Returns `true` if `command` contains any shell control metacharacter,
/// quote, or escape that could chain, redirect, substitute, or split beyond
/// the conservative whitespace-tokenized `execpolicy` prefix match.
#[allow(dead_code)]
pub fn contains_shell_control_metachar(command: &str) -> bool {
    command.chars().any(|c| {
        matches!(
            c,
            ';' | '&'
                | '|'
                | '`'
                | '$'
                | '('
                | ')'
                | '<'
                | '>'
                | '\n'
                | '\r'
                | '\''
                | '"'
                | '\\'
        )
    })
}

/* ------------------ Structured Shell Command Classifier -------------------- */

/// A single simple shell command (after splitting compound `&&`, `||`, `;`, `|`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SimpleCommand {
    pub tokens: Vec<String>,
}

/// Tri-state shell command classification.
///
/// - `Simple(cmds)`: parsed cleanly into one or more simple commands with no
///   command substitution, redirections, heredocs, or control-flow constructs.
/// - `TooComplex`: contains command substitution (`$(...)`, backticks),
///   process substitution, redirections/heredocs, subshells/grouping,
///   backgrounding (`&`), newlines, or shell control-flow keywords.
/// - `Unparseable`: unclosed quotes, trailing dangling escape, or malformed
///   operator sequences.
///
/// Both `TooComplex` and `Unparseable` MUST still evaluate deny rules first and
/// can NEVER be auto-allowed or downgrade a `Deny` to `Ask`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ShellCommandClassification {
    Simple(Vec<SimpleCommand>),
    TooComplex,
    Unparseable,
}

const SHELL_CONTROL_FLOW_KEYWORDS: &[&str] = &[
    "if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case", "esac",
    "select", "function", "coproc", "[[", "]]",
];

/// Strictly whitelisted benign environment variables that `strip_safe_wrappers`
/// may strip for ALLOW matching. Never includes `LD_*`, `DYLD_*`, `PATH`,
/// `PYTHONPATH`, `NODE_OPTIONS`, `DOCKER_HOST`, `KUBECONFIG`,
/// `GIT_SSH_COMMAND`, `GIT_CONFIG*`, `BASH_ENV`, `ENV`, `IFS`, `PAGER`,
/// `GIT_PAGER` (executed via `/bin/sh -c` by git/man/psql/gh), etc.
const SAFE_ALLOW_ENV_VARS: &[&str] = &[
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "LC_COLLATE",
    "LC_MESSAGES",
    "LC_NUMERIC",
    "LC_TIME",
    "TZ",
    "TERM",
    "COLORTERM",
    "NO_COLOR",
    "CLICOLOR",
    "CLICOLOR_FORCE",
    "FORCE_COLOR",
    "CI",
    "COLUMNS",
    "LINES",
    "RUST_BACKTRACE",
    "RUST_LOG",
    "CARGO_TERM_COLOR",
];

/// Returns `Some((key, value))` if `token` is a valid shell `KEY=VALUE`
/// environment assignment (POSIX identifier name before `=`).
pub fn parse_env_assignment(token: &str) -> Option<(&str, &str)> {
    let eq = token.find('=')?;
    let key = &token[..eq];
    let mut chars = key.chars();
    let first = chars.next()?;
    if !(first.is_ascii_alphabetic() || first == '_') {
        return None;
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return None;
    }
    Some((key, &token[eq + 1..]))
}

fn program_basename_lower(token: &str) -> String {
    let base = exec_path_basename(token).unwrap_or_else(|| token.to_string());
    let lower = canonical_key(&base);
    lower.strip_suffix(".exe").unwrap_or(&lower).to_string()
}

/// Strip a `timeout [opts] <duration>` prefix if present and a command follows.
fn try_strip_timeout(tokens: &[String]) -> Option<usize> {
    if program_basename_lower(tokens.first()?) != "timeout" {
        return None;
    }
    let mut i = 1;
    while i < tokens.len() {
        let t = tokens[i].as_str();
        if t == "--" {
            i += 1;
            break;
        }
        if matches!(t, "-k" | "--kill-after" | "-s" | "--signal") {
            i += 2;
            continue;
        }
        if t.starts_with("--kill-after=")
            || t.starts_with("--signal=")
            || matches!(t, "--preserve-status" | "--foreground" | "-v" | "--verbose")
        {
            i += 1;
            continue;
        }
        if t.starts_with('-') && t.len() > 1 {
            // Combined short flags like -k5s or -sKILL
            i += 1;
            continue;
        }
        break;
    }
    // Consume the required <duration> positional arg
    if i < tokens.len() {
        i += 1;
    }
    if i < tokens.len() {
        Some(i)
    } else {
        None
    }
}

/// Strip a `nice [opts]` prefix if present and a command follows.
fn try_strip_nice(tokens: &[String]) -> Option<usize> {
    if program_basename_lower(tokens.first()?) != "nice" {
        return None;
    }
    let mut i = 1;
    while i < tokens.len() {
        let t = tokens[i].as_str();
        if t == "--" {
            i += 1;
            break;
        }
        if matches!(t, "-n" | "--adjustment") {
            i += 2;
            continue;
        }
        if t.starts_with("-n")
            || t.starts_with("--adjustment=")
            || (t.starts_with('-') && t[1..].chars().all(|c| c.is_ascii_digit()) && t.len() > 1)
        {
            i += 1;
            continue;
        }
        break;
    }
    if i < tokens.len() {
        Some(i)
    } else {
        None
    }
}

/// Strip a `stdbuf [opts]` prefix if present and a command follows.
fn try_strip_stdbuf(tokens: &[String]) -> Option<usize> {
    if program_basename_lower(tokens.first()?) != "stdbuf" {
        return None;
    }
    let mut i = 1;
    while i < tokens.len() {
        let t = tokens[i].as_str();
        if t == "--" {
            i += 1;
            break;
        }
        if matches!(t, "-i" | "-o" | "-e" | "--input" | "--output" | "--error") {
            i += 2;
            continue;
        }
        if t.starts_with("-i")
            || t.starts_with("-o")
            || t.starts_with("-e")
            || t.starts_with("--input=")
            || t.starts_with("--output=")
            || t.starts_with("--error=")
        {
            i += 1;
            continue;
        }
        break;
    }
    if i < tokens.len() {
        Some(i)
    } else {
        None
    }
}

/// Strip a `nohup [--]` prefix if present and a command follows.
fn try_strip_nohup(tokens: &[String]) -> Option<usize> {
    if program_basename_lower(tokens.first()?) != "nohup" {
        return None;
    }
    let mut i = 1;
    if tokens.get(i).map(String::as_str) == Some("--") {
        i += 1;
    }
    if i < tokens.len() {
        Some(i)
    } else {
        None
    }
}

/// Strip an `env [opts] [KEY=VAL ...]` prefix (used only in DENY normalization).
/// Never skips `-S` / `--split-string` as an opaque flag: `env -S` splits its
/// argument into a full command line and must be classified as `TooComplex`
/// with its payload explicitly tokenized for DENY evaluation.
fn try_strip_env(tokens: &[String]) -> Option<usize> {
    if program_basename_lower(tokens.first()?) != "env" {
        return None;
    }
    let mut i = 1;
    while i < tokens.len() {
        let t = tokens[i].as_str();
        if t == "--" {
            i += 1;
            break;
        }
        if t == "-S"
            || t == "--split-string"
            || t.starts_with("--split-string=")
            || (t.starts_with('-') && !t.starts_with("--") && t[1..].contains('S'))
        {
            return None;
        }
        if matches!(t, "-u" | "--unset" | "-C" | "--chdir") {
            i += 2;
            continue;
        }
        if t.starts_with('-') && t.len() > 1 {
            i += 1;
            continue;
        }
        if parse_env_assignment(t).is_some() {
            i += 1;
            continue;
        }
        break;
    }
    if i < tokens.len() {
        Some(i)
    } else {
        None
    }
}

/// Detect whether `tokens` (after stripping leading env vars / non-env
/// wrappers) invokes `env` with `-S` / `--split-string`, and if so return the
/// raw payload string to be tokenized and checked against DENY rules.
fn extract_env_split_string_payload(tokens: &[String]) -> Option<String> {
    let stripped = strip_all_leading_env_vars_and_wrappers(tokens);
    if program_basename_lower(stripped.first()?) != "env" {
        return None;
    }
    let mut i = 1;
    while i < stripped.len() {
        let t = stripped[i].as_str();
        if t == "--" {
            return None;
        }
        if t == "-S" || t == "--split-string" {
            let rest = &stripped[i + 1..];
            return Some(rest.join(" "));
        }
        if let Some(after_eq) = t.strip_prefix("--split-string=") {
            let mut parts = Vec::new();
            let cleaned = after_eq.trim_matches(|c| matches!(c, '\'' | '"' | '`'));
            if !cleaned.is_empty() {
                parts.push(cleaned.to_string());
            }
            for extra in &stripped[i + 1..] {
                parts.push(extra.clone());
            }
            return Some(parts.join(" "));
        }
        if t.starts_with('-') && !t.starts_with("--") {
            if let Some(pos) = t[1..].find('S') {
                let after_s = &t[1 + pos + 1..];
                let mut parts = Vec::new();
                let cleaned = after_s.trim_matches(|c| matches!(c, '\'' | '"' | '`'));
                if !cleaned.is_empty() {
                    parts.push(cleaned.to_string());
                }
                for extra in &stripped[i + 1..] {
                    parts.push(extra.clone());
                }
                return Some(parts.join(" "));
            }
        }
        if matches!(t, "-u" | "--unset" | "-C" | "--chdir") {
            i += 2;
            continue;
        }
        if t.starts_with('-') && t.len() > 1 {
            i += 1;
            continue;
        }
        if parse_env_assignment(t).is_some() {
            i += 1;
            continue;
        }
        break;
    }
    None
}

fn is_shell_expansion_start(next: char) -> bool {
    next.is_ascii_alphanumeric()
        || matches!(
            next,
            '_' | '(' | '{' | '*' | '@' | '?' | '#' | '$' | '-' | '!' | '\'' | '"'
        )
}

/// Strip additional execution wrappers (`command`, `exec`, `time`, `sudo`,
/// `setsid`, `caffeinate`, `ionice`) for DENY matching so they cannot hide a
/// denied command.
fn try_strip_other_deny_wrapper(tokens: &[String]) -> Option<usize> {
    let prog = program_basename_lower(tokens.first()?);
    let mut i = 1;
    match prog.as_str() {
        "command" | "time" | "setsid" => {
            while i < tokens.len() {
                let t = tokens[i].as_str();
                if t == "--" {
                    i += 1;
                    break;
                }
                if t.starts_with('-') && t.len() > 1 {
                    i += 1;
                    continue;
                }
                break;
            }
        }
        "exec" => {
            while i < tokens.len() {
                let t = tokens[i].as_str();
                if t == "--" {
                    i += 1;
                    break;
                }
                if t == "-a" {
                    i += 2;
                    continue;
                }
                if t.starts_with('-') && t.len() > 1 {
                    i += 1;
                    continue;
                }
                break;
            }
        }
        "sudo" => {
            while i < tokens.len() {
                let t = tokens[i].as_str();
                if t == "--" {
                    i += 1;
                    break;
                }
                if matches!(t, "-u" | "-g" | "-C" | "-h" | "-p" | "-r" | "-t" | "-T" | "-U") {
                    i += 2;
                    continue;
                }
                if t.starts_with('-') && t.len() > 1 {
                    i += 1;
                    continue;
                }
                if parse_env_assignment(t).is_some() {
                    i += 1;
                    continue;
                }
                break;
            }
        }
        "caffeinate" | "ionice" => {
            while i < tokens.len() {
                let t = tokens[i].as_str();
                if t == "--" {
                    i += 1;
                    break;
                }
                if matches!(t, "-t" | "-w" | "-c" | "-n" | "-p") {
                    i += 2;
                    continue;
                }
                if t.starts_with('-') && t.len() > 1 {
                    i += 1;
                    continue;
                }
                break;
            }
        }
        _ => return None,
    }
    if i < tokens.len() {
        Some(i)
    } else {
        None
    }
}

/// ALLOW-path normalization: strips ONLY safe wrappers (`timeout`, `nice`,
/// `stdbuf`, `nohup`) and strictly whitelisted benign env vars. Any
/// non-whitelisted env var (e.g. `LD_PRELOAD`, `PATH`, `PYTHONPATH`,
/// `NODE_OPTIONS`, `DOCKER_HOST`, `KUBECONFIG`, `GIT_SSH_COMMAND`) halts
/// stripping so an allow rule will NOT match.
pub fn strip_safe_wrappers(argv: &[String]) -> Vec<String> {
    let mut slice = argv;
    loop {
        if slice.is_empty() {
            break;
        }
        if let Some((key, _)) = parse_env_assignment(&slice[0]) {
            if SAFE_ALLOW_ENV_VARS.contains(&key) && slice.len() > 1 {
                slice = &slice[1..];
                continue;
            }
            // Non-whitelisted env var: stop stripping!
            break;
        }
        if let Some(advance) = try_strip_timeout(slice)
            .or_else(|| try_strip_nice(slice))
            .or_else(|| try_strip_stdbuf(slice))
            .or_else(|| try_strip_nohup(slice))
        {
            slice = &slice[advance..];
            continue;
        }
        break;
    }
    slice.to_vec()
}

/// DENY-path normalization (fixed-point composition): strips ALL leading
/// `KEY=VALUE` assignments and ALL wrappers (`env`, `timeout`, `nice`,
/// `stdbuf`, `nohup`, `command`, `exec`, `time`, `sudo`, `setsid`,
/// `caffeinate`, `ionice`) until fixed point so `FOO=bar denied_cmd` or
/// `timeout 5 env FOO=1 rm -rf /` can NEVER evade a deny rule.
pub fn strip_all_leading_env_vars_and_wrappers(argv: &[String]) -> Vec<String> {
    let mut slice = argv;
    loop {
        if slice.is_empty() {
            break;
        }
        if parse_env_assignment(&slice[0]).is_some() && slice.len() > 1 {
            slice = &slice[1..];
            continue;
        }
        if let Some(advance) = try_strip_env(slice)
            .or_else(|| try_strip_timeout(slice))
            .or_else(|| try_strip_nice(slice))
            .or_else(|| try_strip_stdbuf(slice))
            .or_else(|| try_strip_nohup(slice))
            .or_else(|| try_strip_other_deny_wrapper(slice))
        {
            slice = &slice[advance..];
            continue;
        }
        break;
    }
    slice.to_vec()
}

/// Classify a raw shell command string into `Simple(Vec<SimpleCommand>)`,
/// `TooComplex`, or `Unparseable`.
pub fn classify_shell_command(command: &str) -> ShellCommandClassification {
    let chars: Vec<char> = command.chars().collect();
    let len = chars.len();
    let mut i = 0usize;

    let mut commands: Vec<SimpleCommand> = Vec::new();
    let mut cur_tokens: Vec<String> = Vec::new();
    let mut cur_tok = String::new();
    let mut in_token = false;
    let mut expect_command_after_op = false;

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Quote {
        None,
        Single,
        Double,
    }
    let mut quote = Quote::None;

    while i < len {
        let c = chars[i];
        match quote {
            Quote::Single => {
                if c == '\'' {
                    quote = Quote::None;
                } else {
                    cur_tok.push(c);
                }
                i += 1;
            }
            Quote::Double => {
                if c == '\\' {
                    if i + 1 >= len {
                        return ShellCommandClassification::Unparseable;
                    }
                    let next = chars[i + 1];
                    if matches!(next, '$' | '`' | '"' | '\\' | '\n') {
                        cur_tok.push(next);
                    } else {
                        cur_tok.push('\\');
                        cur_tok.push(next);
                    }
                    i += 2;
                } else if c == '"' {
                    quote = Quote::None;
                    i += 1;
                } else if c == '`'
                    || (c == '$' && i + 1 < len && is_shell_expansion_start(chars[i + 1]))
                {
                    return ShellCommandClassification::TooComplex;
                } else {
                    cur_tok.push(c);
                    i += 1;
                }
            }
            Quote::None => {
                if c == '\\' {
                    if i + 1 >= len {
                        return ShellCommandClassification::Unparseable;
                    }
                    in_token = true;
                    cur_tok.push(chars[i + 1]);
                    i += 2;
                } else if c == '\'' {
                    quote = Quote::Single;
                    in_token = true;
                    i += 1;
                } else if c == '"' {
                    quote = Quote::Double;
                    in_token = true;
                    i += 1;
                } else if c == ' ' || c == '\t' {
                    if in_token {
                        cur_tokens.push(std::mem::take(&mut cur_tok));
                        in_token = false;
                    }
                    i += 1;
                } else if c == '\n' || c == '\r' {
                    return ShellCommandClassification::TooComplex;
                } else if c == '`'
                    || c == '<'
                    || c == '>'
                    || c == '('
                    || c == ')'
                    || c == '{'
                    || c == '}'
                    || (c == '$' && i + 1 < len && is_shell_expansion_start(chars[i + 1]))
                {
                    return ShellCommandClassification::TooComplex;
                } else if c == '&' {
                    if i + 1 < len && chars[i + 1] == '&' {
                        if in_token {
                            cur_tokens.push(std::mem::take(&mut cur_tok));
                            in_token = false;
                        }
                        if cur_tokens.is_empty() {
                            return ShellCommandClassification::Unparseable;
                        }
                        commands.push(SimpleCommand {
                            tokens: std::mem::take(&mut cur_tokens),
                        });
                        expect_command_after_op = true;
                        i += 2;
                    } else {
                        // Single `&` (backgrounding) -> TooComplex
                        return ShellCommandClassification::TooComplex;
                    }
                } else if c == '|' {
                    if in_token {
                        cur_tokens.push(std::mem::take(&mut cur_tok));
                        in_token = false;
                    }
                    if cur_tokens.is_empty() {
                        return ShellCommandClassification::Unparseable;
                    }
                    commands.push(SimpleCommand {
                        tokens: std::mem::take(&mut cur_tokens),
                    });
                    expect_command_after_op = true;
                    if i + 1 < len && chars[i + 1] == '|' {
                        i += 2;
                    } else {
                        i += 1;
                    }
                } else if c == ';' {
                    if i + 1 < len && chars[i + 1] == ';' {
                        // `;;` case terminator
                        return ShellCommandClassification::TooComplex;
                    }
                    if in_token {
                        cur_tokens.push(std::mem::take(&mut cur_tok));
                        in_token = false;
                    }
                    if cur_tokens.is_empty() {
                        return ShellCommandClassification::Unparseable;
                    }
                    commands.push(SimpleCommand {
                        tokens: std::mem::take(&mut cur_tokens),
                    });
                    expect_command_after_op = false;
                    i += 1;
                } else {
                    in_token = true;
                    cur_tok.push(c);
                    i += 1;
                }
            }
        }
    }

    if quote != Quote::None {
        return ShellCommandClassification::Unparseable;
    }
    if in_token {
        cur_tokens.push(cur_tok);
    }
    if !cur_tokens.is_empty() {
        commands.push(SimpleCommand { tokens: cur_tokens });
    } else if expect_command_after_op {
        return ShellCommandClassification::Unparseable;
    }

    // Detect shell control-flow keywords or `env -S` / `--split-string` at the
    // start of any command segment.
    for cmd in &commands {
        let stripped = strip_all_leading_env_vars_and_wrappers(&cmd.tokens);
        if let Some(first) = stripped.first() {
            if SHELL_CONTROL_FLOW_KEYWORDS.contains(&first.as_str()) {
                return ShellCommandClassification::TooComplex;
            }
        }
        if extract_env_split_string_payload(&cmd.tokens).is_some() {
            return ShellCommandClassification::TooComplex;
        }
    }

    ShellCommandClassification::Simple(commands)
}

/// Check whether `normalized` (already stripped of wrappers) invokes `git`
/// directly or via `xargs ... git`.
fn invokes_git(normalized: &[String]) -> bool {
    let Some(first) = normalized.first() else {
        return false;
    };
    let prog = program_basename_lower(first);
    if prog == "git" {
        return true;
    }
    if prog == "xargs" {
        let mut idx = 1;
        while idx < normalized.len() {
            let arg = normalized[idx].as_str();
            if arg == "--" {
                idx += 1;
                break;
            }
            if matches!(
                arg,
                "-I" | "-L" | "-n" | "-P" | "-s" | "-d" | "-E" | "-a" | "--replace"
                    | "--max-args" | "--max-procs" | "--max-chars" | "--delimiter" | "--arg-file"
            ) {
                idx += 2;
                continue;
            }
            if arg.starts_with('-') && arg.len() > 1 {
                idx += 1;
                continue;
            }
            break;
        }
        if let Some(target_cmd) = normalized.get(idx) {
            return program_basename_lower(target_cmd) == "git";
        }
    }
    false
}

/// Check whether a single command segment sets `GIT_DIR=...`, uses
/// `env -C/--chdir ... git`, or passes `-C` / `--git-dir` to `git`.
fn single_command_has_git_dir_override(raw_tokens: &[String], normalized: &[String]) -> bool {
    if !invokes_git(normalized) {
        return false;
    }
    // 1. `GIT_DIR=...` anywhere in leading env assignments or `env` args.
    for tok in raw_tokens {
        if let Some((key, _)) = parse_env_assignment(tok) {
            if key.eq_ignore_ascii_case("GIT_DIR") {
                return true;
            }
        }
    }
    // 2. `env -C <dir> ... git` or `env --chdir ... git`.
    for i in 0..raw_tokens.len() {
        if program_basename_lower(&raw_tokens[i]) == "env" {
            let mut j = i + 1;
            while j < raw_tokens.len() {
                let t = raw_tokens[j].as_str();
                if t == "--" {
                    break;
                }
                if t == "-C"
                    || t == "--chdir"
                    || t.starts_with("--chdir=")
                    || (t.starts_with("-C") && t.len() > 2)
                {
                    return true;
                }
                if matches!(t, "-u" | "--unset") {
                    j += 2;
                    continue;
                }
                if t.starts_with('-') && t.len() > 1 {
                    j += 1;
                    continue;
                }
                if parse_env_assignment(t).is_some() {
                    j += 1;
                    continue;
                }
                break;
            }
        }
    }
    // 3. `git -C <dir>` or `git --git-dir <dir>` / `git --git-dir=<dir>`.
    if let Some(first) = normalized.first() {
        if program_basename_lower(first) == "git" {
            let mut idx = 1;
            let mut seen_subcommand = false;
            while idx < normalized.len() {
                let arg = normalized[idx].as_str();
                if arg == "--" {
                    break;
                }
                if arg == "--git-dir" || arg.starts_with("--git-dir=") {
                    return true;
                }
                if !seen_subcommand {
                    if arg == "-C" || (arg.starts_with("-C") && arg.len() > 2) {
                        return true;
                    }
                    if matches!(
                        arg,
                        "-c" | "--config-env" | "--work-tree" | "--namespace" | "--super-prefix"
                            | "--exec-path"
                    ) {
                        idx += 2;
                        continue;
                    }
                    if arg.starts_with('-') {
                        idx += 1;
                        continue;
                    }
                    seen_subcommand = true;
                }
                idx += 1;
            }
        }
    }
    false
}

/// Detect commands combining directory change (`cd`, `pushd`, `popd`, `chdir`,
/// `Set-Location`, `sl`) with `git` (or `xargs ... git`), as well as single-
/// command bare-repo RCE vectors (`git -C`, `git --git-dir`, `GIT_DIR=`,
/// `env -C ... git`) to protect against bare-repo `core.fsmonitor` RCE.
pub fn has_cd_and_git_compound(commands: &[SimpleCommand]) -> bool {
    let mut has_dir_change = false;
    let mut has_git = false;

    for cmd in commands {
        let normalized = strip_all_leading_env_vars_and_wrappers(&cmd.tokens);
        if single_command_has_git_dir_override(&cmd.tokens, &normalized) {
            return true;
        }
        let Some(first) = normalized.first() else {
            continue;
        };
        let prog = program_basename_lower(first);
        if matches!(
            prog.as_str(),
            "cd" | "pushd" | "popd" | "chdir" | "set-location" | "sl"
        ) {
            has_dir_change = true;
        }
        if invokes_git(&normalized) {
            has_git = true;
        }
    }
    commands.len() >= 2 && has_dir_change && has_git
}

/// Convenience check over a raw shell command string for the `cd` + `git`
/// bare-repo RCE guard.
pub fn is_cd_git_compound_command(command: &str) -> bool {
    match classify_shell_command(command) {
        ShellCommandClassification::Simple(cmds) => has_cd_and_git_compound(&cmds),
        ShellCommandClassification::TooComplex | ShellCommandClassification::Unparseable => {
            // Even in complex/unparseable forms, check extracted segments.
            let candidates: Vec<SimpleCommand> = extract_deny_candidate_argvs(command)
                .into_iter()
                .map(|tokens| SimpleCommand { tokens })
                .collect();
            has_cd_and_git_compound(&candidates)
        }
    }
}

/// Permissively extract candidate command argvs from `TooComplex` or
/// `Unparseable` shell strings so DENY rules are always evaluated and never
/// bypassed by command substitution, redirections, control flow, or unclosed
/// quotes.
pub fn extract_deny_candidate_argvs(command: &str) -> Vec<Vec<String>> {
    let mut candidates: Vec<Vec<String>> = Vec::new();
    let mut current = String::new();

    let flush_segment = |seg: &str, out: &mut Vec<Vec<String>>| {
        let mut tokens: Vec<String> = Vec::new();
        for raw in seg.split_whitespace() {
            let trimmed = raw.trim_matches(|c| matches!(c, '\'' | '"' | '`'));
            if !trimmed.is_empty() {
                tokens.push(trimmed.to_string());
            }
        }
        // Strip leading shell control-flow keywords (e.g., `then rm -rf /` -> `rm -rf /`)
        while let Some(first) = tokens.first() {
            if SHELL_CONTROL_FLOW_KEYWORDS.contains(&first.as_str()) || first == "!" {
                tokens.remove(0);
            } else {
                break;
            }
        }
        if !tokens.is_empty() {
            out.push(tokens);
        }
    };

    let chars: Vec<char> = command.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '$' && i + 1 < chars.len() && chars[i + 1] == '(' {
            flush_segment(&current, &mut candidates);
            current.clear();
            i += 2;
            continue;
        }
        if matches!(c, ';' | '|' | '&' | '\n' | '\r' | '`' | '(' | ')' | '{' | '}' | '<' | '>') {
            flush_segment(&current, &mut candidates);
            current.clear();
            i += 1;
            continue;
        }
        current.push(c);
        i += 1;
    }
    flush_segment(&current, &mut candidates);
    candidates
}

/* ------------------------------ PrefixPattern ------------------------------ */

/// A program (`first`) plus a pattern over its trailing args (`rest`). When
/// `canonical_matching` is true the first token AND every rest token match
/// case-insensitively via `canonical_key`; otherwise exactly.
///
/// This is consistent with, but stronger than, `guard.rs::pattern_matches`: that
/// one is a flat trailing-`*` prefix over the whole command string, whereas this
/// is a per-token match over a parsed argv (so `git commit` cannot be satisfied
/// by `git commit-amend-force` the way a raw `git commit *` prefix would).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrefixPattern {
    pub canonical_matching: bool,
    pub first: String,
    pub rest: Vec<PatternToken>,
}

impl PrefixPattern {
    /// `true` when `argv` begins with this program and each configured rest
    /// token matches the argv token at that position. A pattern with fewer rest
    /// tokens than argv has is a PREFIX match (extra argv tokens are allowed);
    /// an argv shorter than the pattern never matches.
    pub fn matches(&self, argv: &[String]) -> bool {
        let Some(program) = argv.first() else {
            return false;
        };
        if !token_eq(&self.first, program, self.canonical_matching) {
            return false;
        }
        if argv.len() < self.rest.len() + 1 {
            return false;
        }
        self.rest
            .iter()
            .zip(argv[1..].iter())
            .all(|(tok, arg)| tok.matches(arg, self.canonical_matching))
    }

    /// The program this pattern is keyed under in the index (canonical key when
    /// canonical matching is on, else the raw first token).
    fn index_key(&self) -> String {
        if self.canonical_matching {
            canonical_key(&self.first)
        } else {
            self.first.clone()
        }
    }

    fn debug_key(&self) -> String {
        let rest = self
            .rest
            .iter()
            .map(PatternToken::debug_key)
            .collect::<Vec<_>>()
            .join(",");
        format!("c={};{};[{}]", self.canonical_matching, self.first, rest)
    }
}

/* -------------------------------- PrefixRule ------------------------------- */

/// A prefix pattern carrying the `Decision` it admits plus optional validation
/// examples (HorizonCode R8: a rule that does not pass its own examples is refused).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PrefixRule {
    pub pattern: PrefixPattern,
    pub decision: Decision,
    /// argv lines that MUST match this pattern.
    pub match_examples: Vec<Vec<String>>,
    /// argv lines that MUST NOT match this pattern.
    pub not_match_examples: Vec<Vec<String>>,
}

impl PrefixRule {
    /// Validate the rule's own examples (HorizonCode R8). Returns the failing example
    /// detail, or `Ok(())`.
    fn validate_examples(&self) -> Result<(), String> {
        for (i, ex) in self.match_examples.iter().enumerate() {
            if !self.pattern.matches(ex) {
                return Err(format!(
                    "match example {} {:?} does not match the pattern",
                    i, ex
                ));
            }
        }
        for (i, ex) in self.not_match_examples.iter().enumerate() {
            if self.pattern.matches(ex) {
                return Err(format!(
                    "not_match example {} {:?} unexpectedly matches the pattern",
                    i, ex
                ));
            }
        }
        Ok(())
    }

    fn debug_key(&self) -> String {
        format!("{}=>{}", self.pattern.debug_key(), self.decision.as_str())
    }
}

/* ------------------------------- NetworkRule ------------------------------- */

/// The transport a `NetworkRule` governs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NetworkProtocol {
    Http,
    Https,
    Socks5Tcp,
    Socks5Udp,
}

impl NetworkProtocol {
    fn as_str(self) -> &'static str {
        match self {
            NetworkProtocol::Http => "http",
            NetworkProtocol::Https => "https",
            NetworkProtocol::Socks5Tcp => "socks5_tcp",
            NetworkProtocol::Socks5Udp => "socks5_udp",
        }
    }

    fn parse(s: &str) -> Option<NetworkProtocol> {
        match s {
            "http" => Some(NetworkProtocol::Http),
            "https" => Some(NetworkProtocol::Https),
            "socks5_tcp" => Some(NetworkProtocol::Socks5Tcp),
            "socks5_udp" => Some(NetworkProtocol::Socks5Udp),
            _ => None,
        }
    }
}

/// A rule over an egress host. `host` is a normalized bare host (see
/// `normalize_network_rule_host`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NetworkRule {
    pub host: String,
    pub protocol: NetworkProtocol,
    pub decision: Decision,
    pub justification: String,
}

impl NetworkRule {
    fn debug_key(&self) -> String {
        format!(
            "net:{}://{}=>{} ({})",
            self.protocol.as_str(),
            self.host,
            self.decision.as_str(),
            self.justification
        )
    }
}

/// Normalize an egress host for a `NetworkRule`: strip a leading scheme
/// (`https://`), any path (`/...`), and an explicit port (`:443`); reject
/// wildcards (`*`) and any whitespace; lowercase; reject empty. Returns the bare
/// lowercased host or a typed error detail.
pub fn normalize_network_rule_host(input: &str) -> Result<String, String> {
    let mut s = input.trim();
    // strip scheme
    if let Some(idx) = s.find("://") {
        s = &s[idx + 3..];
    }
    // strip path / query / fragment
    for sep in ['/', '?', '#'] {
        if let Some(idx) = s.find(sep) {
            s = &s[..idx];
        }
    }
    // strip userinfo (user@host)
    if let Some(idx) = s.rfind('@') {
        s = &s[idx + 1..];
    }
    // strip an explicit port (but not an IPv6 group: only a trailing :digits)
    if let Some(idx) = s.rfind(':') {
        let tail = &s[idx + 1..];
        if !tail.is_empty() && tail.bytes().all(|b| b.is_ascii_digit()) {
            s = &s[..idx];
        }
    }
    // strip a single trailing FQDN root dot; reject empty labels / `..`
    let s = s.strip_suffix('.').unwrap_or(s);
    if s.is_empty() {
        return Err("host is empty after normalization".to_string());
    }
    if s.contains('*') {
        return Err(format!("host {:?} contains a wildcard", input));
    }
    if s.chars().any(char::is_whitespace) {
        return Err(format!("host {:?} contains whitespace", input));
    }
    if s.starts_with('.') || s.ends_with('.') || s.contains("..") {
        return Err(format!("host {:?} contains an empty label", input));
    }
    Ok(s.to_ascii_lowercase())
}

/* -------------------------------- ExecPolicy ------------------------------- */

/// A compiled command allowlist: prefix rules indexed by program key, plus the
/// network rules. Two policies compiled from the same rules in different orders
/// compare equal under `fingerprint()`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ExecPolicy {
    /// Keyed by `PrefixPattern::index_key()`; several rules may share a program.
    pub rules_by_program: BTreeMap<String, Vec<PrefixRule>>,
    pub network_rules: Vec<NetworkRule>,
    /// HorizonCode `host_executable` pins (ruling **1277**): canonical executable
    /// name -> sorted, deduped absolute paths allowed to inherit that name's
    /// bare-name rules when invoked by absolute path. A lookalike path not in
    /// the list inherits nothing.
    pub host_executables: BTreeMap<String, Vec<String>>,
}

/// String key for path comparison (separators normalized to `/`).
fn exec_path_key(p: &str) -> String {
    p.replace('\\', "/")
}

/// Absolute-exec-path test that also accepts POSIX paths on Windows (policy
/// data is platform-written; `Path::is_absolute` rejects `/usr/bin/git` on
/// win32 for lack of a drive prefix).
fn is_absolute_exec_path(p: &str) -> bool {
    if p.starts_with('/') || p.starts_with('\\') {
        return true;
    }
    let b = p.as_bytes();
    b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/')
}

fn exec_path_basename(p: &str) -> Option<String> {
    let normalized = exec_path_key(p);
    normalized
        .rsplit('/')
        .next()
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

impl ExecPolicy {
    pub fn new() -> Self {
        ExecPolicy::default()
    }

    /// Add a prefix rule, validating its examples first (HorizonCode R8). In-memory
    /// construction helper; the on-disk loader and the runtime amend path push
    /// directly, so this is exercised by the unit tests (hence `allow`).
    #[allow(dead_code)]
    pub fn add_prefix_rule(&mut self, rule: PrefixRule) -> Result<(), String> {
        rule.validate_examples()?;
        let key = rule.pattern.index_key();
        self.rules_by_program.entry(key).or_default().push(rule);
        Ok(())
    }

    pub fn add_network_rule(&mut self, rule: NetworkRule) {
        self.network_rules.push(rule);
    }

    /// The decision for `argv`, as the max over every matching prefix rule for
    /// `argv[0]` (looked up under BOTH its raw token and its canonical key, so a
    /// canonical-matching rule and an exact rule both get a chance). `None` when
    /// no rule matches — the caller treats `None` as "no allowlist opinion".
    pub fn evaluate_command(&self, argv: &[String]) -> Option<Decision> {
        let program = argv.first()?;
        let mut keys = vec![program.clone()];
        let canon = canonical_key(program);
        if canon != *program {
            keys.push(canon);
        }
        let mut matched: Vec<Decision> = Vec::new();
        for key in &keys {
            if let Some(rules) = self.rules_by_program.get(key) {
                for rule in rules {
                    if rule.pattern.matches(argv) {
                        matched.push(rule.decision);
                    }
                }
            }
        }
        // Host-executable fallback (ruling **1277**, HorizonCode): an ABSOLUTE argv[0]
        // may inherit bare-name rules by basename — but only when the name has
        // no pin, or this exact path is pinned for the name (and for the rule's
        // own program name when that name is pinned). An unpinned lookalike
        // path (e.g. /tmp/git) inherits nothing.
        if is_absolute_exec_path(program) {
            if let Some(basename) = exec_path_basename(program) {
                let base_key = canonical_key(&basename);
                let pinned_here = self
                    .host_executables
                    .get(&base_key)
                    .is_none_or(|paths| paths.iter().any(|p| exec_path_key(p) == exec_path_key(program)));
                if pinned_here {
                    let mut host_argv = argv.to_vec();
                    host_argv[0] = basename.clone();
                    let mut host_keys = vec![basename.clone()];
                    if base_key != basename {
                        host_keys.push(base_key);
                    }
                    for key in &host_keys {
                        if let Some(rules) = self.rules_by_program.get(key) {
                            for rule in rules {
                                // A rule whose own program name is pinned only
                                // applies to pinned paths (HorizonCode retain rule).
                                if let Some(paths) =
                                    self.host_executables.get(&canonical_key(&rule.pattern.first))
                                {
                                    if !paths
                                        .iter()
                                        .any(|p| exec_path_key(p) == exec_path_key(program))
                                    {
                                        continue;
                                    }
                                }
                                if rule.pattern.matches(&host_argv) {
                                    matched.push(rule.decision);
                                }
                            }
                        }
                    }
                }
            }
        }
        from_matches(matched)
    }

    /// Evaluate a raw shell command string using the tri-state classifier,
    /// asymmetric ALLOW/DENY normalization, and the `cd` + `git` bare-repo
    /// RCE guard:
    ///
    /// 1. `TooComplex` / `Unparseable`: STILL evaluates DENY rules first across
    ///    all extracted candidate segments (with full leading env-var & wrapper
    ///    stripping) and never downgrades `Deny` to `Ask`; never auto-allows.
    /// 2. `Simple(commands)`:
    ///    - DENY pass runs first across ALL commands using
    ///      `strip_all_leading_env_vars_and_wrappers` (and raw tokens).
    ///    - Explicit `cd`/`pushd`/`popd` + `git` (or `xargs git`) compound
    ///      guard forces at least `Ask` (never auto-allows via `git` prefix
    ///      rules).
    ///    - ALLOW pass uses `strip_safe_wrappers` (strictly whitelisted benign
    ///      env vars + `timeout`/`nice`/`stdbuf`/`nohup`) and requires EVERY
    ///      command in the compound list to match an `Allow` rule.
    fn eval_deny_tokens_depth(&self, tokens: &[String], depth: usize) -> bool {
        if depth > 4 {
            return false;
        }
        if self.evaluate_command(tokens) == Some(Decision::Deny) {
            return true;
        }
        let stripped = strip_all_leading_env_vars_and_wrappers(tokens);
        if stripped != tokens && self.evaluate_command(&stripped) == Some(Decision::Deny) {
            return true;
        }
        if let Some(payload) = extract_env_split_string_payload(&stripped) {
            for seg in extract_deny_candidate_argvs(&payload) {
                if self.eval_deny_tokens_depth(&seg, depth + 1) {
                    return true;
                }
            }
        }
        false
    }

    pub fn evaluate_shell_command(&self, command: &str) -> Option<Decision> {
        let eval_deny_tokens = |tokens: &[String]| -> bool { self.eval_deny_tokens_depth(tokens, 0) };

        match classify_shell_command(command) {
            ShellCommandClassification::TooComplex | ShellCommandClassification::Unparseable => {
                // Always evaluate deny rules first; never downgrade Deny to Ask;
                // never auto-allow.
                for cand in extract_deny_candidate_argvs(command) {
                    if eval_deny_tokens(&cand) {
                        return Some(Decision::Deny);
                    }
                }
                None
            }
            ShellCommandClassification::Simple(commands) => {
                if commands.is_empty() {
                    return None;
                }
                // Step 1: DENY pass across all segments (fixed-point strip).
                for cmd in &commands {
                    if eval_deny_tokens(&cmd.tokens) {
                        return Some(Decision::Deny);
                    }
                }
                // Step 2: Explicit cd/pushd/popd + git (or xargs git) bare-repo RCE guard.
                if has_cd_and_git_compound(&commands) {
                    return Some(Decision::Ask);
                }
                // Step 3: ALLOW/ASK pass using strictly-whitelisted safe-wrapper stripping.
                let mut saw_ask = false;
                let mut all_allow = true;
                for cmd in &commands {
                    let allow_argv = strip_safe_wrappers(&cmd.tokens);
                    match self.evaluate_command(&allow_argv) {
                        Some(Decision::Deny) => return Some(Decision::Deny),
                        Some(Decision::Ask) => {
                            saw_ask = true;
                            all_allow = false;
                        }
                        Some(Decision::Allow) => {}
                        None => {
                            all_allow = false;
                        }
                    }
                }
                if all_allow {
                    Some(Decision::Allow)
                } else if saw_ask {
                    Some(Decision::Ask)
                } else {
                    None
                }
            }
        }
    }

    /// An order-independent content fingerprint. Build the `"{program}:{rule}"`
    /// debug strings for every prefix rule and every network rule, SORT them,
    /// wrap in a JSON array, and hash with the LAW canonical-JSON + sha256. Two
    /// policies with the same rules in different orders fingerprint equal; any
    /// changed rule changes the hash.
    pub fn fingerprint(&self) -> String {
        let mut parts: Vec<String> = Vec::new();
        for (program, rules) in &self.rules_by_program {
            for rule in rules {
                parts.push(format!("{}:{}", program, rule.debug_key()));
            }
        }
        for rule in &self.network_rules {
            parts.push(rule.debug_key());
        }
        for (name, paths) in &self.host_executables {
            parts.push(format!("host:{}=[{}]", name, paths.join(",")));
        }
        parts.sort();
        let array = Value::Array(parts.into_iter().map(Value::String).collect());
        canon::sha256_hex(&canon::canonical_json(&array))
    }
}

/* ----------------------------- on-disk loading ----------------------------- */

/// Why an allowlist file could not be used. Every variant is a refusal: like
/// `guard.rs::PolicyError`, the kernel never silently drops a rule it did not
/// understand (a dropped `deny` rule would be a fail-open).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AllowlistError {
    Unreadable(String),
    Shape(String),
    Rule { index: usize, detail: String },
    Example { index: usize, detail: String },
    #[allow(dead_code)]
    Hardlinked(String),
}

impl std::fmt::Display for AllowlistError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AllowlistError::Unreadable(detail) => write!(
                f,
                "HZ_PRECONDITION_FAILED: allowlist cannot be read: {}",
                detail
            ),
            AllowlistError::Shape(detail) => write!(
                f,
                "HZ_PRECONDITION_FAILED: allowlist is malformed: {}",
                detail
            ),
            AllowlistError::Rule { index, detail } => write!(
                f,
                "HZ_PRECONDITION_FAILED: allowlist rule {} is malformed: {}",
                index, detail
            ),
            AllowlistError::Example { index, detail } => write!(
                f,
                "HZ_PRECONDITION_FAILED: allowlist rule {} failed its own example: {}",
                index, detail
            ),
            AllowlistError::Hardlinked(path) => write!(
                f,
                "HZ_PRECONDITION_FAILED: {}: allowlist.json must have exactly one link (metadata nlink > 1); refusing to serve an allowlist another name can rewrite",
                path
            ),
        }
    }
}

impl std::error::Error for AllowlistError {}

/// The on-disk file name under the state dir.
pub const ALLOWLIST_FILE: &str = "allowlist.json";
const LOCK_FILE: &str = "allowlist.json.lock";

fn allowlist_path(state_dir: &Path) -> PathBuf {
    state_dir.join(ALLOWLIST_FILE)
}

/// Load the allowlist from `<state-dir>/allowlist.json`. `Ok(None)` when the
/// file is genuinely absent (no allowlist opinion). Any other problem — bad
/// JSON, a bad rule, or a rule that fails its own example — is a typed refusal
/// (FAIL CLOSED), exactly like `guard.rs::read_policy_rules`.
pub fn load(state_dir: &Path) -> Result<Option<ExecPolicy>, AllowlistError> {
    let path = allowlist_path(state_dir);
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(AllowlistError::Unreadable(e.to_string())),
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let meta = fs::metadata(&path).map_err(|e| AllowlistError::Unreadable(e.to_string()))?;
        if meta.nlink() > 1 {
            return Err(AllowlistError::Hardlinked(path.display().to_string()));
        }
    }
    parse_policy(&text).map(Some)
}

/// Parse a policy document: either a bare JSON array of rule objects, or an
/// object `{ "rules": [...], "networkRules": [...], "hostExecutables": {...} }`
/// (the `policy.json` shape).
pub fn parse_policy(text: &str) -> Result<ExecPolicy, AllowlistError> {
    let parsed: Value = serde_json::from_str(text)
        .map_err(|e| AllowlistError::Shape(format!("not valid JSON: {}", e)))?;

    let (rule_items, net_items, host_value): (Vec<Value>, Vec<Value>, Option<Value>) = match parsed {
        Value::Array(items) => (items, Vec::new(), None),
        Value::Object(map) => {
            let rules = match map.get("rules") {
                Some(Value::Array(items)) => items.clone(),
                None => Vec::new(),
                _ => {
                    return Err(AllowlistError::Shape(
                        "\"rules\" must be an array".to_string(),
                    ))
                }
            };
            let nets = match map.get("networkRules") {
                Some(Value::Array(items)) => items.clone(),
                None => Vec::new(),
                _ => {
                    return Err(AllowlistError::Shape(
                        "\"networkRules\" must be an array".to_string(),
                    ))
                }
            };
            (rules, nets, map.get("hostExecutables").cloned())
        }
        _ => {
            return Err(AllowlistError::Shape(
                "expected a JSON array of rules or an object with \"rules\"".to_string(),
            ))
        }
    };

    let mut policy = ExecPolicy::new();
    for (index, item) in rule_items.iter().enumerate() {
        // Distinguish a network rule object (has "host") from a prefix rule
        // object (has "program") so a mixed array still parses.
        if item.get("host").is_some() && item.get("program").is_none() {
            policy.add_network_rule(parse_network_rule(index, item)?);
        } else {
            let rule = parse_prefix_rule(index, item)?;
            rule.validate_examples()
                .map_err(|detail| AllowlistError::Example { index, detail })?;
            let key = rule.pattern.index_key();
            policy.rules_by_program.entry(key).or_default().push(rule);
        }
    }
    for (offset, item) in net_items.iter().enumerate() {
        let index = rule_items.len() + offset;
        policy.add_network_rule(parse_network_rule(index, item)?);
    }
    if let Some(value) = host_value {
        policy.host_executables = parse_host_executables(rule_items.len() + net_items.len(), &value)?;
    }
    Ok(policy)
}

/// Parse + validate the `hostExecutables` object (HorizonCode pinning, ruling
/// **1277**): bare names only, absolute paths whose basename equals the name,
/// deduped. Any bad entry is a typed refusal (fail closed).
fn parse_host_executables(
    index_base: usize,
    value: &Value,
) -> Result<BTreeMap<String, Vec<String>>, AllowlistError> {
    let obj = value.as_object().ok_or_else(|| AllowlistError::Shape(
        "\"hostExecutables\" must be an object mapping bare names to absolute paths".to_string(),
    ))?;
    let mut out: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for (i, (name, paths_value)) in obj.iter().enumerate() {
        let invalid = |detail: String| AllowlistError::Rule {
            index: index_base + i,
            detail,
        };
        if name.is_empty()
            || name.contains('/')
            || name.contains('\\')
            || name.chars().any(char::is_whitespace)
        {
            return Err(invalid(format!(
                "host_executable name {:?} must be a bare executable name",
                name
            )));
        }
        let items = paths_value
            .as_array()
            .ok_or_else(|| invalid(format!("hostExecutables[{:?}] must be an array of paths", name)))?;
        let mut paths: Vec<String> = Vec::new();
        for item in items {
            let p = item
                .as_str()
                .ok_or_else(|| invalid(format!("hostExecutables[{:?}] entries must be strings", name)))?;
            if !is_absolute_exec_path(p) {
                return Err(invalid(format!(
                    "host_executable paths must be absolute: {:?}",
                    p
                )));
            }
            match exec_path_basename(p) {
                Some(base) if canonical_key(&base) == canonical_key(name) => {}
                _ => {
                    return Err(invalid(format!(
                        "host_executable path {:?} basename must equal name {:?}",
                        p, name
                    )))
                }
            }
            let key = exec_path_key(p);
            if !paths.iter().any(|existing| exec_path_key(existing) == key) {
                paths.push(p.to_string());
            }
        }
        paths.sort();
        out.insert(canonical_key(name), paths);
    }
    Ok(out)
}

/// Parse a single prefix-rule object (the runtime `amend` entry point). Same
/// shape and validation as the on-disk loader's rule objects.
pub fn prefix_rule_from_value(item: &Value) -> Result<PrefixRule, AllowlistError> {
    let rule = parse_prefix_rule(0, item)?;
    rule.validate_examples()
        .map_err(|detail| AllowlistError::Example { index: 0, detail })?;
    Ok(rule)
}

/// Parse a single network-rule object (the runtime `amend` entry point).
pub fn network_rule_from_value(item: &Value) -> Result<NetworkRule, AllowlistError> {
    parse_network_rule(0, item)
}

fn parse_prefix_rule(index: usize, item: &Value) -> Result<PrefixRule, AllowlistError> {
    let invalid = |detail: String| AllowlistError::Rule { index, detail };
    let obj = item
        .as_object()
        .ok_or_else(|| invalid("rule must be a JSON object".to_string()))?;

    let program = obj
        .get("program")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid("\"program\" must be a non-empty string".to_string()))?
        .to_string();

    let decision = obj
        .get("decision")
        .and_then(|v| v.as_str())
        .and_then(Decision::parse)
        .ok_or_else(|| invalid("\"decision\" must be allow|ask|deny".to_string()))?;

    let canonical_matching = match obj.get("canonicalMatching") {
        None => true, // caseless by default (the stronger, safer form)
        Some(Value::Bool(b)) => *b,
        Some(_) => {
            return Err(invalid(
                "\"canonicalMatching\" must be a boolean".to_string(),
            ))
        }
    };

    let rest = match obj.get("args") {
        None => Vec::new(),
        Some(Value::Array(items)) => {
            let mut toks = Vec::with_capacity(items.len());
            for (i, tok) in items.iter().enumerate() {
                toks.push(parse_pattern_token(index, i, tok)?);
            }
            toks
        }
        Some(_) => return Err(invalid("\"args\" must be an array".to_string())),
    };

    let match_examples = parse_examples(index, obj.get("match"), "match")?;
    let not_match_examples = parse_examples(index, obj.get("notMatch"), "notMatch")?;

    Ok(PrefixRule {
        pattern: PrefixPattern {
            canonical_matching,
            first: program,
            rest,
        },
        decision,
        match_examples,
        not_match_examples,
    })
}

fn parse_pattern_token(
    rule_index: usize,
    tok_index: usize,
    tok: &Value,
) -> Result<PatternToken, AllowlistError> {
    let invalid = |detail: String| AllowlistError::Rule {
        index: rule_index,
        detail,
    };
    match tok {
        Value::String(s) => Ok(PatternToken::Single(s.clone())),
        Value::Array(items) => {
            let mut alts = Vec::with_capacity(items.len());
            for alt in items {
                let s = alt
                    .as_str()
                    .ok_or_else(|| invalid(format!("args[{}] alts must be strings", tok_index)))?;
                alts.push(s.to_string());
            }
            if alts.is_empty() {
                return Err(invalid(format!(
                    "args[{}] alts must be non-empty",
                    tok_index
                )));
            }
            Ok(PatternToken::Alts(alts))
        }
        _ => Err(invalid(format!(
            "args[{}] must be a string or an array of strings",
            tok_index
        ))),
    }
}

fn parse_examples(
    index: usize,
    value: Option<&Value>,
    field: &str,
) -> Result<Vec<Vec<String>>, AllowlistError> {
    let invalid = |detail: String| AllowlistError::Rule { index, detail };
    match value {
        None => Ok(Vec::new()),
        Some(Value::Array(items)) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let argv = item.as_array().ok_or_else(|| {
                    invalid(format!("\"{}\" examples must be argv arrays", field))
                })?;
                let mut line = Vec::with_capacity(argv.len());
                for tok in argv {
                    let s = tok.as_str().ok_or_else(|| {
                        invalid(format!("\"{}\" example tokens must be strings", field))
                    })?;
                    line.push(s.to_string());
                }
                out.push(line);
            }
            Ok(out)
        }
        Some(_) => Err(invalid(format!(
            "\"{}\" must be an array of argv arrays",
            field
        ))),
    }
}

fn parse_network_rule(index: usize, item: &Value) -> Result<NetworkRule, AllowlistError> {
    let invalid = |detail: String| AllowlistError::Rule { index, detail };
    let obj = item
        .as_object()
        .ok_or_else(|| invalid("rule must be a JSON object".to_string()))?;

    let raw_host = obj
        .get("host")
        .and_then(|v| v.as_str())
        .ok_or_else(|| invalid("\"host\" must be a string".to_string()))?;
    let host = normalize_network_rule_host(raw_host).map_err(|detail| invalid(detail))?;

    let protocol = match obj.get("protocol") {
        None => NetworkProtocol::Https, // https by default
        Some(Value::String(s)) => {
            NetworkProtocol::parse(s).ok_or_else(|| invalid(format!("unknown protocol {:?}", s)))?
        }
        Some(_) => return Err(invalid("\"protocol\" must be a string".to_string())),
    };

    let decision = obj
        .get("decision")
        .and_then(|v| v.as_str())
        .and_then(Decision::parse)
        .ok_or_else(|| invalid("\"decision\" must be allow|ask|deny".to_string()))?;

    let justification = obj
        .get("justification")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    Ok(NetworkRule {
        host,
        protocol,
        decision,
        justification,
    })
}

/* --------------------------------- amend ----------------------------------- */

/// Append a prefix rule to the on-disk allowlist, dedup-by-content, under an
/// advisory lock. Validates examples first (a bad rule is never persisted).
pub fn amend_allow_prefix_rule(
    state_dir: &Path,
    rule: &PrefixRule,
) -> Result<bool, AllowlistError> {
    rule.validate_examples()
        .map_err(|detail| AllowlistError::Example { index: 0, detail })?;
    with_lock(state_dir, |policy| {
        let key = rule.pattern.index_key();
        let bucket = policy.rules_by_program.entry(key).or_default();
        if bucket.iter().any(|existing| existing == rule) {
            return false; // dedup: already present
        }
        bucket.push(rule.clone());
        true
    })
}

/// Append a network rule to the on-disk allowlist, dedup-by-content, under the
/// advisory lock.
pub fn amend_network_rule(state_dir: &Path, rule: &NetworkRule) -> Result<bool, AllowlistError> {
    with_lock(state_dir, |policy| {
        if policy.network_rules.iter().any(|existing| existing == rule) {
            return false;
        }
        policy.network_rules.push(rule.clone());
        true
    })
}

/// Run `mutate` against the current on-disk policy under an exclusive OS file
/// lock, rewriting `allowlist.json` (0600) only when `mutate` reports a change.
///
/// The lock is a never-unlinked OS flock / LockFileEx (`allowlist.json.lock`)
/// via `ExclusiveOsFileLock::acquire`. Because the lockfile is never unlinked
/// and the OS releases the lock automatically on drop or process exit/crash,
/// there is no age-based stale-takeover double-write window.
fn with_lock<F>(state_dir: &Path, mutate: F) -> Result<bool, AllowlistError>
where
    F: FnOnce(&mut ExecPolicy) -> bool,
{
    fs::create_dir_all(state_dir).map_err(|e| AllowlistError::Unreadable(e.to_string()))?;
    let lock_path = state_dir.join(LOCK_FILE);
    let _guard = LockGuard::acquire(&lock_path)?;

    let mut policy = load(state_dir)?.unwrap_or_default();
    let changed = mutate(&mut policy);
    if changed {
        write_policy(state_dir, &policy)?;
    }
    Ok(changed)
}

/// Serialize the whole policy back to `allowlist.json` as a canonical-JSON
/// object (0600). Canonical so a byte-for-byte compare is stable across rewrites.
fn write_policy(state_dir: &Path, policy: &ExecPolicy) -> Result<(), AllowlistError> {
    let value = policy_to_value(policy);
    let body = canon::canonical_json(&value);
    let path = allowlist_path(state_dir);
    crate::permm::write_new(&path, body.as_bytes())
        .map_err(|e| AllowlistError::Unreadable(e.to_string()))
}

fn policy_to_value(policy: &ExecPolicy) -> Value {
    let mut rules: Vec<Value> = Vec::new();
    for rules_vec in policy.rules_by_program.values() {
        for rule in rules_vec {
            rules.push(prefix_rule_to_value(rule));
        }
    }
    let nets: Vec<Value> = policy
        .network_rules
        .iter()
        .map(network_rule_to_value)
        .collect();
    let mut doc = json!({ "rules": rules, "networkRules": nets });
    if !policy.host_executables.is_empty() {
        // Pins must survive amend rewrites (ruling **1277**): dropping them
        // would silently un-restrict absolute-path inheritance.
        let hosts: serde_json::Map<String, Value> = policy
            .host_executables
            .iter()
            .map(|(name, paths)| {
                (
                    name.clone(),
                    Value::Array(paths.iter().cloned().map(Value::String).collect()),
                )
            })
            .collect();
        doc["hostExecutables"] = Value::Object(hosts);
    }
    doc
}

fn prefix_rule_to_value(rule: &PrefixRule) -> Value {
    let args: Vec<Value> = rule
        .pattern
        .rest
        .iter()
        .map(|tok| match tok {
            PatternToken::Single(s) => Value::String(s.clone()),
            PatternToken::Alts(alts) => {
                Value::Array(alts.iter().cloned().map(Value::String).collect())
            }
        })
        .collect();
    let to_examples = |xs: &[Vec<String>]| -> Value {
        Value::Array(
            xs.iter()
                .map(|line| Value::Array(line.iter().cloned().map(Value::String).collect()))
                .collect(),
        )
    };
    json!({
        "program": rule.pattern.first,
        "canonicalMatching": rule.pattern.canonical_matching,
        "args": args,
        "decision": rule.decision.as_str(),
        "match": to_examples(&rule.match_examples),
        "notMatch": to_examples(&rule.not_match_examples),
    })
}

fn network_rule_to_value(rule: &NetworkRule) -> Value {
    json!({
        "host": rule.host,
        "protocol": rule.protocol.as_str(),
        "decision": rule.decision.as_str(),
        "justification": rule.justification,
    })
}

/// Never-unlinked exclusive OS file lock guard for allowlist mutations.
struct LockGuard {
    _lock: crate::os_file_lock::ExclusiveOsFileLock,
}

impl LockGuard {
    fn acquire(lock_path: &Path) -> Result<LockGuard, AllowlistError> {
        let lock = crate::os_file_lock::ExclusiveOsFileLock::acquire(
            lock_path,
            std::time::Duration::from_secs(5),
        )
        .map_err(AllowlistError::Unreadable)?;
        Ok(LockGuard { _lock: lock })
    }
}

/* ---------------------------------- tests ---------------------------------- */

#[cfg(test)]
mod tests {
    use super::*;
    use uuid::Uuid;

    fn scratch(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("hz-execpolicy-{}-{}", tag, Uuid::new_v4()));
        fs::create_dir_all(&dir).expect("scratch dir");
        dir
    }

    fn argv(parts: &[&str]) -> Vec<String> {
        parts.iter().map(|s| s.to_string()).collect()
    }

    fn single(s: &str) -> PatternToken {
        PatternToken::Single(s.to_string())
    }

    fn prefix_rule(program: &str, rest: Vec<PatternToken>, decision: Decision) -> PrefixRule {
        PrefixRule {
            pattern: PrefixPattern {
                canonical_matching: true,
                first: program.to_string(),
                rest,
            },
            decision,
            match_examples: Vec::new(),
            not_match_examples: Vec::new(),
        }
    }

    #[test]
    fn canonical_key_is_caseless() {
        assert_eq!(canonical_key("GIT"), "git");
        assert_eq!(canonical_key("Git"), canonical_key("gIt"));
        // a caseless prefix rule matches a differently-cased command
        let rule = prefix_rule("GIT", vec![single("STATUS")], Decision::Allow);
        assert!(rule.pattern.matches(&argv(&["git", "status"])));
        assert!(rule.pattern.matches(&argv(&["Git", "Status"])));
        // exact matching does not
        let mut exact = rule.clone();
        exact.pattern.canonical_matching = false;
        assert!(!exact.pattern.matches(&argv(&["git", "status"])));
    }

    #[test]
    fn pattern_token_alts_match_any() {
        let rule = prefix_rule(
            "git",
            vec![PatternToken::Alts(vec!["status".into(), "diff".into()])],
            Decision::Allow,
        );
        assert!(rule.pattern.matches(&argv(&["git", "status"])));
        assert!(rule.pattern.matches(&argv(&["git", "diff"])));
        assert!(!rule.pattern.matches(&argv(&["git", "push"])));
    }

    #[test]
    fn prefix_match_allows_extra_trailing_args_but_not_shorter() {
        let rule = prefix_rule("git", vec![single("commit")], Decision::Allow);
        assert!(rule.pattern.matches(&argv(&["git", "commit", "-m", "x"])));
        assert!(!rule.pattern.matches(&argv(&["git"])));
        // a differently-spelled subcommand is not a per-token match (stronger
        // than a flat prefix `git commit*` which `commitfoo` would satisfy)
        assert!(!rule.pattern.matches(&argv(&["git", "commitfoo"])));
    }

    #[test]
    fn most_restrictive_wins_aggregation() {
        assert_eq!(
            from_matches([Decision::Allow, Decision::Ask, Decision::Deny]),
            Some(Decision::Deny)
        );
        assert_eq!(
            from_matches([Decision::Allow, Decision::Ask]),
            Some(Decision::Ask)
        );
        assert_eq!(
            from_matches([Decision::Allow, Decision::Allow]),
            Some(Decision::Allow)
        );
        assert_eq!(from_matches(std::iter::empty()), None);

        // the same through evaluate_command: a deny and an allow on the same
        // program -> deny
        let mut policy = ExecPolicy::new();
        policy
            .add_prefix_rule(prefix_rule("rm", vec![], Decision::Allow))
            .unwrap();
        policy
            .add_prefix_rule(prefix_rule("rm", vec![single("-rf")], Decision::Deny))
            .unwrap();
        assert_eq!(
            policy.evaluate_command(&argv(&["rm", "-rf"])),
            Some(Decision::Deny)
        );
        assert_eq!(
            policy.evaluate_command(&argv(&["rm", "file"])),
            Some(Decision::Allow)
        );
        assert_eq!(policy.evaluate_command(&argv(&["ls"])), None);
    }

    #[test]
    fn fingerprint_is_order_independent() {
        let mut a = ExecPolicy::new();
        a.add_prefix_rule(prefix_rule("git", vec![single("status")], Decision::Allow))
            .unwrap();
        a.add_prefix_rule(prefix_rule("rm", vec![single("-rf")], Decision::Deny))
            .unwrap();

        let mut b = ExecPolicy::new();
        b.add_prefix_rule(prefix_rule("rm", vec![single("-rf")], Decision::Deny))
            .unwrap();
        b.add_prefix_rule(prefix_rule("git", vec![single("status")], Decision::Allow))
            .unwrap();

        assert_eq!(
            a.fingerprint(),
            b.fingerprint(),
            "order must not change the fingerprint"
        );
        assert!(canon::is_hash(&a.fingerprint()));

        // a changed rule changes the hash
        let mut c = ExecPolicy::new();
        c.add_prefix_rule(prefix_rule("git", vec![single("status")], Decision::Ask))
            .unwrap();
        c.add_prefix_rule(prefix_rule("rm", vec![single("-rf")], Decision::Deny))
            .unwrap();
        assert_ne!(a.fingerprint(), c.fingerprint());
    }

    #[test]
    fn normalize_host_accepts_and_rejects() {
        assert_eq!(
            normalize_network_rule_host("Example.COM").unwrap(),
            "example.com"
        );
        assert_eq!(
            normalize_network_rule_host("https://example.com:443/path?q=1").unwrap(),
            "example.com"
        );
        assert_eq!(
            normalize_network_rule_host("user@api.example.com:8080").unwrap(),
            "api.example.com"
        );
        assert!(normalize_network_rule_host("*.example.com").is_err());
        assert!(normalize_network_rule_host("bad host").is_err());
        assert!(normalize_network_rule_host("").is_err());
        assert!(normalize_network_rule_host("https://").is_err());
    }

    #[test]
    fn malformed_allowlist_fails_closed() {
        let dir = scratch("malformed");
        // not JSON
        fs::write(dir.join(ALLOWLIST_FILE), "{not json").unwrap();
        let err = load(&dir).unwrap_err();
        assert!(matches!(err, AllowlistError::Shape(_)), "{:?}", err);
        assert!(err.to_string().contains("HZ_PRECONDITION_FAILED"));

        // a bad rule names its index
        fs::write(
            dir.join(ALLOWLIST_FILE),
            r#"[{"program":"git","decision":"maybe"}]"#,
        )
        .unwrap();
        let err = load(&dir).unwrap_err();
        assert!(
            matches!(err, AllowlistError::Rule { index: 0, .. }),
            "{:?}",
            err
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn absent_allowlist_is_none_not_error() {
        let dir = scratch("absent");
        assert_eq!(load(&dir).unwrap(), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn example_validation_refuses_a_bad_prefix_rule() {
        // a rule whose match example does NOT match the pattern is refused
        let doc =
            r#"[{"program":"git","args":["status"],"decision":"allow","match":[["git","push"]]}]"#;
        let err = parse_policy(doc).unwrap_err();
        assert!(
            matches!(err, AllowlistError::Example { index: 0, .. }),
            "{:?}",
            err
        );

        // a rule whose notMatch example DOES match is refused
        let doc2 = r#"[{"program":"git","args":["status"],"decision":"allow","notMatch":[["git","status"]]}]"#;
        let err2 = parse_policy(doc2).unwrap_err();
        assert!(
            matches!(err2, AllowlistError::Example { index: 0, .. }),
            "{:?}",
            err2
        );

        // a well-formed rule with passing examples loads
        let good = r#"[{"program":"git","args":["status"],"decision":"allow","match":[["git","status","-s"]],"notMatch":[["git","push"]]}]"#;
        let policy = parse_policy(good).unwrap();
        assert_eq!(
            policy.evaluate_command(&argv(&["git", "status"])),
            Some(Decision::Allow)
        );
    }

    #[test]
    fn amend_appends_dedups_and_reload_sees_it() {
        let dir = scratch("amend");
        let rule = prefix_rule("git", vec![single("status")], Decision::Allow);

        // first amend appends
        assert!(amend_allow_prefix_rule(&dir, &rule).unwrap());
        // a second identical amend dedups (no change)
        assert!(!amend_allow_prefix_rule(&dir, &rule).unwrap());

        // a reload sees exactly one copy and it evaluates
        let policy = load(&dir).unwrap().expect("policy present after amend");
        assert_eq!(
            policy.evaluate_command(&argv(&["git", "status"])),
            Some(Decision::Allow)
        );
        let total: usize = policy.rules_by_program.values().map(Vec::len).sum();
        assert_eq!(total, 1, "dedup must keep exactly one copy");

        // a network amend round-trips too
        let net = NetworkRule {
            host: "example.com".to_string(),
            protocol: NetworkProtocol::Https,
            decision: Decision::Allow,
            justification: "docs".to_string(),
        };
        assert!(amend_network_rule(&dir, &net).unwrap());
        assert!(!amend_network_rule(&dir, &net).unwrap());
        let policy2 = load(&dir).unwrap().unwrap();
        assert_eq!(policy2.network_rules.len(), 1);
        assert_eq!(policy2.network_rules[0].host, "example.com");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn fingerprint_stable_across_amend_reorder() {
        // a policy built by amend (two orders) fingerprints equal
        let dir1 = scratch("fp1");
        let dir2 = scratch("fp2");
        let r1 = prefix_rule("git", vec![single("status")], Decision::Allow);
        let r2 = prefix_rule("rm", vec![single("-rf")], Decision::Deny);
        amend_allow_prefix_rule(&dir1, &r1).unwrap();
        amend_allow_prefix_rule(&dir1, &r2).unwrap();
        amend_allow_prefix_rule(&dir2, &r2).unwrap();
        amend_allow_prefix_rule(&dir2, &r1).unwrap();
        let p1 = load(&dir1).unwrap().unwrap();
        let p2 = load(&dir2).unwrap().unwrap();
        assert_eq!(p1.fingerprint(), p2.fingerprint());
        let _ = fs::remove_dir_all(&dir1);
        let _ = fs::remove_dir_all(&dir2);
    }
    // --- host_executable pinning (ruling 1277, HorizonCode steal) ---

    fn host_policy() -> ExecPolicy {
        let doc = r#"{"rules":[{"program":"git","args":["status"],"decision":"allow"}],
            "hostExecutables":{"git":["/usr/bin/git","/opt/homebrew/bin/git","/usr/bin/git"]}}"#;
        parse_policy(doc).expect("host policy parses")
    }

    #[test]
    fn host_executable_paths_dedupe_and_pin_bare_rules() {
        let policy = host_policy();
        // duplicates collapse; the pin map is keyed by canonical name
        assert_eq!(
            policy.host_executables.get("git").map(|v| v.len()),
            Some(2)
        );
        // bare-name invocation still matches via exact rules
        assert_eq!(
            policy.evaluate_command(&argv(&["git", "status"])),
            Some(Decision::Allow)
        );
        // a PINNED absolute path inherits the bare-name rules
        assert_eq!(
            policy.evaluate_command(&argv(&["/usr/bin/git", "status"])),
            Some(Decision::Allow)
        );
        assert_eq!(
            policy.evaluate_command(&argv(&["/opt/homebrew/bin/git", "status"])),
            Some(Decision::Allow)
        );
        // an UNPINNED lookalike path inherits nothing (no allowlist opinion)
        assert_eq!(policy.evaluate_command(&argv(&["/tmp/git", "status"])), None);
        assert_eq!(
            policy.evaluate_command(&argv(&["/tmp/evil/git", "status"])),
            None
        );
    }

    #[test]
    fn host_executable_rejects_bad_shapes() {
        // relative path
        let doc = r#"{"rules":[],"hostExecutables":{"git":["git"]}}"#;
        assert!(parse_policy(doc).is_err(), "relative path must refuse");
        // name is not a bare executable name
        let doc2 = r#"{"rules":[],"hostExecutables":{"/usr/bin/git":["/usr/bin/git"]}}"#;
        assert!(parse_policy(doc2).is_err(), "path-like name must refuse");
        // path basename does not match the name
        let doc3 = r#"{"rules":[],"hostExecutables":{"git":["/usr/bin/rg"]}}"#;
        assert!(parse_policy(doc3).is_err(), "wrong basename must refuse");
        // non-string path entry
        let doc4 = r#"{"rules":[],"hostExecutables":{"git":[42]}}"#;
        assert!(parse_policy(doc4).is_err());
        // hostExecutables must be an object when present
        let doc5 = r#"{"rules":[],"hostExecutables":["git"]}"#;
        assert!(parse_policy(doc5).is_err());
    }

    #[test]
    fn host_executable_pins_survive_amend_rewrite() {
        let dir = scratch("host-amend");
        fs::write(
            dir.join(ALLOWLIST_FILE),
            r#"{"rules":[{"program":"git","args":["status"],"decision":"allow"}],
                "hostExecutables":{"git":["/usr/bin/git"]}}"#,
        )
        .unwrap();
        // an amend rewrites the whole file; pins must not be dropped
        let rule = prefix_rule("ls", vec![], Decision::Allow);
        assert!(amend_allow_prefix_rule(&dir, &rule).unwrap());
        let policy = load(&dir).unwrap().expect("policy present");
        assert_eq!(
            policy.evaluate_command(&argv(&["/usr/bin/git", "status"])),
            Some(Decision::Allow)
        );
        assert_eq!(policy.evaluate_command(&argv(&["/tmp/git", "status"])), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn host_executable_changes_fingerprint() {
        let mut a = host_policy();
        let mut b = ExecPolicy::new();
        b.add_prefix_rule(prefix_rule("git", vec![single("status")], Decision::Allow))
            .unwrap();
        assert_ne!(a.fingerprint(), b.fingerprint());
        a.host_executables.clear();
        assert_eq!(a.fingerprint(), b.fingerprint());
    }

    // --- Track A: tri-state shell classifier, wrapper/env asymmetry, cd+git guard ---

    #[test]
    fn shell_classifier_tri_state_simple_complex_and_unparseable() {
        // Simple single & compound commands
        assert_eq!(
            classify_shell_command("git status"),
            ShellCommandClassification::Simple(vec![SimpleCommand {
                tokens: argv(&["git", "status"]),
            }])
        );
        assert_eq!(
            classify_shell_command("cd /tmp/x && git status"),
            ShellCommandClassification::Simple(vec![
                SimpleCommand {
                    tokens: argv(&["cd", "/tmp/x"]),
                },
                SimpleCommand {
                    tokens: argv(&["git", "status"]),
                },
            ])
        );

        // TooComplex: command substitution, backticks, control flow, redirections/heredocs
        for complex in [
            "echo $(rm -rf /)",
            "echo \"hi $(whoami)\"",
            "echo `rm -rf /`",
            "if true; then rm -rf /; fi",
            "for f in *; do echo $f; done",
            "rm -rf / > /dev/null",
            "cat <<EOF",
            "cat < /etc/passwd",
            "(rm -rf /)",
            "sleep 10 &",
        ] {
            assert_eq!(
                classify_shell_command(complex),
                ShellCommandClassification::TooComplex,
                "expected TooComplex for {complex:?}"
            );
        }

        // Unparseable: unclosed quotes, trailing escape, malformed operators
        for malformed in [
            "echo \"unclosed",
            "echo 'unclosed",
            "echo trailing\\",
            "&& git status",
            "git status &&",
            "| cat",
        ] {
            assert_eq!(
                classify_shell_command(malformed),
                ShellCommandClassification::Unparseable,
                "expected Unparseable for {malformed:?}"
            );
        }
    }

    #[test]
    fn wrapper_and_env_normalization_asymmetry() {
        // ALLOW path strips safe wrappers + strictly whitelisted benign env vars
        assert_eq!(
            strip_safe_wrappers(&argv(&[
                "LANG=C",
                "timeout",
                "-k",
                "5s",
                "10",
                "nice",
                "-n",
                "5",
                "stdbuf",
                "-oL",
                "nohup",
                "git",
                "status",
            ])),
            argv(&["git", "status"])
        );

        // ALLOW path MUST NOT strip dangerous or non-whitelisted env vars
        for dangerous in [
            "LD_PRELOAD=/tmp/evil.so",
            "DYLD_INSERT_LIBRARIES=/tmp/evil.dylib",
            "PATH=/tmp/evil:$PATH",
            "PYTHONPATH=/tmp/evil",
            "NODE_OPTIONS=--require=/tmp/evil.js",
            "DOCKER_HOST=tcp://evil:2375",
            "KUBECONFIG=/tmp/evil",
            "GIT_SSH_COMMAND=evil",
            "FOO=bar",
        ] {
            let input = argv(&[dangerous, "git", "status"]);
            assert_eq!(
                strip_safe_wrappers(&input),
                input,
                "strip_safe_wrappers must NOT strip {dangerous}"
            );
            // DENY path strips ALL leading env vars
            assert_eq!(
                strip_all_leading_env_vars_and_wrappers(&input),
                argv(&["git", "status"]),
                "strip_all_leading_env_vars_and_wrappers MUST strip {dangerous}"
            );
        }

        // DENY path fixed-point composition: nested wrappers + env + vars
        assert_eq!(
            strip_all_leading_env_vars_and_wrappers(&argv(&[
                "timeout",
                "5",
                "env",
                "-i",
                "FOO=1",
                "nice",
                "-n",
                "10",
                "BAR=2",
                "rm",
                "-rf",
                "/",
            ])),
            argv(&["rm", "-rf", "/"])
        );
    }

    #[test]
    fn deny_rules_cannot_be_evaded_by_env_wrappers_complex_or_unparseable() {
        let mut policy = ExecPolicy::new();
        policy
            .add_prefix_rule(prefix_rule("rm", vec![single("-rf")], Decision::Deny))
            .unwrap();
        policy
            .add_prefix_rule(prefix_rule("git", vec![single("status")], Decision::Allow))
            .unwrap();

        // Env var & wrapper evasion attempts MUST still Deny
        for cmd in [
            "FOO=bar rm -rf /",
            "timeout 5 env FOO=1 rm -rf /",
            "env -u HOME LD_PRELOAD=/x.so nohup rm -rf /",
            "git status && FOO=1 rm -rf /",
            // TooComplex still evaluates deny rules first and never downgrades Deny -> Ask
            "echo $(rm -rf /)",
            "echo `FOO=1 rm -rf /`",
            "if true; then rm -rf /; fi",
            "rm -rf / > /dev/null",
            // Unparseable still evaluates deny rules first
            "FOO=bar rm -rf / \"unclosed",
            "echo 'unclosed; rm -rf /",
        ] {
            assert_eq!(
                policy.evaluate_shell_command(cmd),
                Some(Decision::Deny),
                "expected Deny for {cmd:?}"
            );
        }

        // Benign wrapper + whitelisted env var allows `git status`
        assert_eq!(
            policy.evaluate_shell_command("timeout 10 LANG=C git status"),
            Some(Decision::Allow)
        );
        // Non-whitelisted env var prevents auto-allow (falls through to None/Ask)
        assert_eq!(
            policy.evaluate_shell_command("LD_PRELOAD=/tmp/pwn.so git status"),
            None
        );
        assert_eq!(
            policy.evaluate_shell_command("GIT_SSH_COMMAND=evil git status"),
            None
        );
        // TooComplex without deny never auto-allows
        assert_eq!(
            policy.evaluate_shell_command("git status > /tmp/out"),
            None
        );
        // Unparseable without deny never auto-allows
        assert_eq!(policy.evaluate_shell_command("git status \"unclosed"), None);
    }

    #[test]
    fn cd_and_git_compound_forces_ask_even_when_both_allowed() {
        let mut policy = ExecPolicy::new();
        policy
            .add_prefix_rule(prefix_rule("cd", vec![], Decision::Allow))
            .unwrap();
        policy
            .add_prefix_rule(prefix_rule("pushd", vec![], Decision::Allow))
            .unwrap();
        policy
            .add_prefix_rule(prefix_rule("popd", vec![], Decision::Allow))
            .unwrap();
        policy
            .add_prefix_rule(prefix_rule("git", vec![single("status")], Decision::Allow))
            .unwrap();
        policy
            .add_prefix_rule(prefix_rule("xargs", vec![], Decision::Allow))
            .unwrap();
        policy
            .add_prefix_rule(prefix_rule("git", vec![single("push")], Decision::Deny))
            .unwrap();

        // Bare-repo core.fsmonitor RCE guard forces Ask (never Allow)
        for cmd in [
            "cd /tmp/x && git status",
            "pushd /tmp/x; git status",
            "popd && timeout 5 git status",
            "cd /tmp/x && xargs -n 1 git status",
        ] {
            assert_eq!(
                policy.evaluate_shell_command(cmd),
                Some(Decision::Ask),
                "expected Ask for cd+git compound {cmd:?}"
            );
        }

        // Deny still wins over the cd+git Ask guard
        assert_eq!(
            policy.evaluate_shell_command("cd /tmp/x && git push --force"),
            Some(Decision::Deny)
        );
    }

    #[test]
    fn env_split_string_is_too_complex_and_cannot_bypass_deny() {
        let mut policy = ExecPolicy::new();
        policy
            .add_prefix_rule(prefix_rule("rm", vec![single("-rf")], Decision::Deny))
            .unwrap();
        policy
            .add_prefix_rule(prefix_rule("env", vec![], Decision::Allow))
            .unwrap();

        for cmd in [
            r#"env -S "rm -rf /""#,
            r#"env --split-string "rm -rf /""#,
            r#"env --split-string="rm -rf /""#,
            r#"env -iS "rm -rf /""#,
            r#"timeout 5 env -S "FOO=1 rm -rf /""#,
        ] {
            assert_eq!(
                classify_shell_command(cmd),
                ShellCommandClassification::TooComplex,
                "expected TooComplex for {cmd:?}"
            );
            assert_eq!(
                policy.evaluate_shell_command(cmd),
                Some(Decision::Deny),
                "expected Deny for {cmd:?}"
            );
        }
    }

    #[test]
    fn unescaped_variable_expansion_is_too_complex() {
        for cmd in [
            "echo $VAR",
            r#"echo "$VAR""#,
            r#"echo "${VAR}""#,
            "echo $1",
            "echo $*",
            "echo $@",
            "echo $?",
            r#"git status "$ARG""#,
        ] {
            assert_eq!(
                classify_shell_command(cmd),
                ShellCommandClassification::TooComplex,
                "expected TooComplex for variable expansion {cmd:?}"
            );
        }
        // Single-quoted and escaped `$` remain Simple
        assert!(matches!(
            classify_shell_command("echo '$VAR'"),
            ShellCommandClassification::Simple(_)
        ));
        assert!(matches!(
            classify_shell_command(r#"echo \$VAR"#),
            ShellCommandClassification::Simple(_)
        ));
        assert!(matches!(
            classify_shell_command(r#"echo "\$VAR""#),
            ShellCommandClassification::Simple(_)
        ));
    }

    #[test]
    fn bare_repo_guard_catches_git_c_git_dir_env_c_and_windows_cd() {
        for cmd in [
            "git -C /tmp/bare status",
            "git -C/tmp/bare status",
            "git --git-dir=/tmp/bare status",
            "git --git-dir /tmp/bare status",
            "GIT_DIR=/tmp/bare git status",
            "env -C /tmp/bare git status",
            "env --chdir=/tmp/bare git status",
            "Set-Location /tmp/bare; git status",
            "sl /tmp/bare; git status",
            "chdir /tmp/bare && git status",
        ] {
            assert!(
                is_cd_git_compound_command(cmd),
                "expected bare-repo guard match for {cmd:?}"
            );
        }
        // Normal git commands without directory override must not trigger
        assert!(!is_cd_git_compound_command("git status"));
        assert!(!is_cd_git_compound_command("git diff -C"));
    }
}

#[cfg(all(test, unix))]
mod track1_hardening_tests {
    use super::*;

    #[test]
    fn allowlist_load_rejects_hardlinked_allowlist_json() {
        let dir = std::env::temp_dir().join(format!(
            "hz-allowlist-nlink-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let allowlist_file = dir.join(ALLOWLIST_FILE);
        fs::write(&allowlist_file, "[]").unwrap();
        assert!(load(&dir).unwrap().is_some());

        let hardlink = dir.join("allowlist-hardlink.json");
        fs::hard_link(&allowlist_file, &hardlink).unwrap();
        let err = load(&dir).unwrap_err();
        assert!(
            matches!(err, AllowlistError::Hardlinked(_)),
            "expected Hardlinked error, got {err:?}"
        );
        assert!(err.to_string().contains("nlink > 1"), "{err}");

        fs::remove_file(&hardlink).unwrap();
        assert!(load(&dir).unwrap().is_some());
        let _ = fs::remove_dir_all(&dir);
    }
}
