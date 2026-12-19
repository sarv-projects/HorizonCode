//! Observe evidence flags — TS `effect-evidence.ts` / **257** mirror for kernel reconcile + execute.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use crate::receipt_postimage::observe_file_postimage;

/// Sentinel digest for directory-only postimage rows (metadata observe, no byte archive).
pub const DIRECTORY_POSTIMAGE_DIGEST: &str =
    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShellFsMutateShape {
    Rm,
    Rmdir,
    Touch,
    Mkdir,
    /// `mkdir -p path`: report the resultant postimage of each path component.
    MkdirParents,
    Cp,
    Mv,
    /// `truncate [-s N] file`: a content write with an observable postimage.
    Truncate,
    /// `install [-m MODE] SRC DST`: a copy-like write whose destination is observed.
    Install,
    /// `ln TARGET LINK` (hard link) — observe link path metadata.
    Ln,
    /// `ln -s TARGET LINK` — observe symlink path + link text (do not follow).
    LnSymbolic,
    /// `chmod MODE path…` — octal mode only (no `-R` / symbolic modes).
    Chmod,
    /// `tee path` — create/truncate dest and write stdin (empty stdin OK); observe dest.
    Tee,
    /// `tee -a path` — create/append dest; observe dest.
    TeeAppend,
    /// `sponge path` — absorb stdin then create/truncate dest (no stdout echo); observe dest.
    Sponge,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedShellFsMutate {
    pub shape: ShellFsMutateShape,
    /// Destination or sole path (delete/touch/mkdir/cp/mv dest).
    pub raw_path: String,
    /// Source path for two-path `cp` / `mv` only.
    pub raw_path_from: Option<String>,
    /// Extra sibling targets for multi-arg `rm`/`touch`/`mkdir`/`rmdir` (ruling 997; cap 16).
    pub raw_paths_extra: Vec<String>,
}

/// All mutate targets for a reduced argv (primary + extras).
pub fn parsed_shell_fs_all_raw_paths(parsed: &ParsedShellFsMutate) -> Vec<&str> {
    let mut out = Vec::with_capacity(1 + parsed.raw_paths_extra.len());
    out.push(parsed.raw_path.as_str());
    for p in &parsed.raw_paths_extra {
        out.push(p.as_str());
    }
    out
}

const REDUCED_SHELL_FS_MAX_PATHS: usize = 16;

fn collect_reduced_multi_paths(args: &[String]) -> Option<Vec<String>> {
    if args.is_empty() || args.len() > REDUCED_SHELL_FS_MAX_PATHS {
        return None;
    }
    let mut paths = Vec::with_capacity(args.len());
    for a in args {
        if a.starts_with('-') || a.is_empty() {
            return None;
        }
        paths.push(a.clone());
    }
    Some(paths)
}

fn program_basename(argv0: &str) -> &str {
    Path::new(argv0)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(argv0)
}

/// Reduced honesty classes for shell.exec side-effects beyond streamEvidence (P0-2 **706**).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShellSideEffectClass {
    /// Reduced rm/touch/mkdir/cp/mv argv — FS postimages observed.
    ReducedFs,
    /// stdout/stderr streamEvidence only; no predicted FS mutate.
    StreamOnly,
    /// Network-capable program — FS/net landing not independently observed.
    LikelyNet,
    /// Mutating / compound FS-capable argv outside reduced shapes.
    ArbitraryFs,
    /// Empty or unclassified argv.
    Unknown,
}

pub fn shell_side_effect_class_label(c: ShellSideEffectClass) -> &'static str {
    match c {
        ShellSideEffectClass::ReducedFs => "reduced_fs",
        ShellSideEffectClass::StreamOnly => "stream_only",
        ShellSideEffectClass::LikelyNet => "likely_net",
        ShellSideEffectClass::ArbitraryFs => "arbitrary_fs",
        ShellSideEffectClass::Unknown => "unknown",
    }
}

const LIKELY_NET_PROGRAMS: &[&str] = &[
    "curl",
    "wget",
    "nc",
    "ncat",
    "netcat",
    "ssh",
    "scp",
    "sftp",
    "ftp",
    "telnet",
    "dig",
    "nslookup",
    "host",
    "ping",
    "traceroute",
    "tracepath",
    "aria2c",
    "http",
    "https",
    // Ruling **1263**: local net-config / firewall tools (still never shell-net enforced).
    "ip",
    "ifconfig",
    "route",
    "iptables",
    "ip6tables",
    "nft",
    "tc",
    "nmcli",
    "resolvectl",
    "networkctl",
];

/// Classify argv for postimage/history honesty — never claims shell-net enforced.
pub fn classify_shell_argv_side_effect(argv: &[String]) -> ShellSideEffectClass {
    if argv.is_empty() {
        return ShellSideEffectClass::Unknown;
    }
    // A basename does not authenticate an executable. Path-qualified names
    // may point at an arbitrary lookalike, so never grant a reduced/read-only
    // classification without a trusted resolver/identity check.
    if argv[0].contains('/') || argv[0].contains('\\') {
        return ShellSideEffectClass::Unknown;
    }
    if parse_reduced_shell_fs_mutate_argv(argv).is_some() {
        return ShellSideEffectClass::ReducedFs;
    }
    let base = program_basename(&argv[0]);
    let lower = base.to_ascii_lowercase();
    if LIKELY_NET_PROGRAMS.iter().any(|p| *p == lower.as_str()) {
        return ShellSideEffectClass::LikelyNet;
    }
    // Common FS mutators / shells outside reduced shapes → arbitrary FS residual.
    match lower.as_str() {
        // Path-form `tee`/`tee -a`/`tee -i` parse as ReducedFs first
        // (**1232**/**1235**/**1247**); unknown tee flags stay ArbitraryFs.
        "rm" | "cp" | "mv" | "mkdir" | "touch" | "chmod" | "chown" | "ln" | "install" | "tar"
        | "unzip" | "gzip" | "dd" | "truncate" | "tee" | "bash" | "sh" | "zsh" | "python"
        | "python3" | "node" | "perl" | "ruby"
        // Build/test runners, VCS and admin tools can write files even when
        // invoked with apparently harmless flags. Classify them as arbitrary FS
        // so streamEvidence never masquerades as a complete shell observation.
        | "git" | "make" | "cmake" | "npm" | "npx" | "pnpm" | "yarn" | "bun" | "cargo"
        | "rustc" | "go" | "pip" | "pip3" | "uv" | "poetry" | "pytest" | "jest" | "vitest"
        | "gradle" | "mvn" | "dotnet" | "docker" | "kubectl" | "terraform" | "ansible"
        | "sudo" | "su" | "env" | "xargs" | "find" | "sed" | "awk" | "patch" | "rsync"
        | "gpg" | "ssh-keygen"
        // Ruling **1258**: process killers are unobserved mutators (not stream-only).
        | "kill" | "pkill" | "killall" | "skill" | "killpg"
        // Ruling **1260**: process wrappers can exec arbitrary mutators — ArbitraryFs.
        | "nice" | "nohup" | "time" | "timeout" | "stdbuf" | "ionice" | "chrt" | "taskset"
        // Ruling **1265**: mount/block mutators are unobserved FS/kernel effects.
        | "mount" | "umount" | "unmount" | "losetup" | "swapon" | "swapoff" | "mkfs"
        | "mkswap" | "fsck" | "e2fsck" | "tune2fs" => ShellSideEffectClass::ArbitraryFs,
        "echo" | "printf" | "true" | "false" | "cat" | "head" | "tail" | "wc" | "ls" | "pwd" | "sleep" => {
            ShellSideEffectClass::StreamOnly
        }
        // Ruling **1242**: read-only digest printers (stdout only; may read named files).
        "sha256sum" | "sha1sum" | "md5sum" | "cksum" | "sum" => ShellSideEffectClass::StreamOnly,
        // Ruling **1243**: read-only identity / path / metadata inspectors (stdout only).
        "uname" | "hostname" | "whoami" | "id" | "groups" | "arch" | "nproc" | "getconf"
        | "dirname" | "basename" | "realpath" | "readlink" | "which" | "whereis" | "stat"
        | "file" | "od" | "hexdump" => ShellSideEffectClass::StreamOnly,
        // Ruling **1244**: clock printers (stdout only; no FS/net mutate).
        "date" | "cal" => ShellSideEffectClass::StreamOnly,
        // Ruling **1245**: read-only system/status printers (stdout only).
        "df" | "du" | "free" | "uptime" | "vmstat" | "iostat" | "lscpu" | "lsblk" | "printenv"
        | "locale" | "ulimit" => ShellSideEffectClass::StreamOnly,
        // Ruling **1248**: stream-only text filters / sequence printers (stdout only).
        "tr" | "cut" | "rev" | "seq" | "yes" | "fold" | "fmt" | "expand" | "unexpand" | "nl"
        | "paste" | "comm" | "join" | "cmp" | "strings" => ShellSideEffectClass::StreamOnly,
        // Ruling **1251**: stream-only search/diff/uniq printers (stdout only).
        "grep" | "egrep" | "fgrep" | "rg" | "uniq" | "diff" | "sdiff" | "look" | "column" => {
            ShellSideEffectClass::StreamOnly
        }
        // Ruling **1255**: stream-only structured query / markup printers.
        "jq" | "yq" | "xmllint" => ShellSideEffectClass::StreamOnly,
        // HTML tidy to stdout is stream-only; `-m`/`--modify` rewrites files.
        "tidy"
            if !argv
                .iter()
                .any(|a| a == "-m" || a == "--modify" || a.starts_with("--modify=")) =>
        {
            ShellSideEffectClass::StreamOnly
        }
        "tidy" => ShellSideEffectClass::ArbitraryFs,
        // Ruling **1256**: stream-only calculators / numeric formatters (stdout only).
        "bc" | "dc" | "factor" | "units" | "numfmt" | "expr" => ShellSideEffectClass::StreamOnly,
        // Ruling **1264**: sysctl read is stream-only; `-w`/`--write`/`key=value` mutate.
        "sysctl"
            if !argv.iter().any(|a| {
                a == "-w"
                    || a == "--write"
                    || a.starts_with("--write=")
                    || (a.contains('=') && !a.starts_with('-'))
            }) =>
        {
            ShellSideEffectClass::StreamOnly
        }
        "sysctl" => ShellSideEffectClass::ArbitraryFs,
        // Ruling **1257**: stream-only process/socket inspectors (stdout only; no FS mutate).
        "ps" | "pgrep" | "pidof" | "pstree" | "top" | "htop" | "lsof" | "ss" | "jobs" => {
            ShellSideEffectClass::StreamOnly
        }
        // `xxd` hex-dump to stdout is stream-only; `-r`/`-revert` can write a file.
        // (GNU `-o` is offset, not output — do not treat it as a write flag.)
        "xxd"
            if !argv
                .iter()
                .any(|a| a == "-r" || a == "-revert" || a.starts_with("--revert")) =>
        {
            ShellSideEffectClass::StreamOnly
        }
        "xxd" => ShellSideEffectClass::ArbitraryFs,
        // `base64` encode/decode to stdout is stream-only; `-o`/`--output` write FS.
        "base64" if !argv.iter().any(|a| {
            a == "-o" || a == "--output" || a.starts_with("--output=") || a.starts_with("-o=")
        }) =>
        {
            ShellSideEffectClass::StreamOnly
        }
        "base64" => ShellSideEffectClass::ArbitraryFs,
        // `sort` to stdout is stream-only; `-o`/`--output` write FS.
        "sort" if !argv.iter().any(|a| {
            a == "-o"
                || a == "--output"
                || a.starts_with("--output=")
                || a.starts_with("-o=")
        }) =>
        {
            ShellSideEffectClass::StreamOnly
        }
        "sort" => ShellSideEffectClass::ArbitraryFs,
        _ => ShellSideEffectClass::Unknown,
    }
}

/// Parse `tee` argv into reduced Tee / TeeAppend shapes.
/// Admits `-a`/`--append`, `-i`/`--ignore-interrupts`, combined short flags
/// (`-ai`/`-ia`), and any flag order before path operands. Unknown flags refuse.
fn parse_reduced_tee_argv(argv: &[String]) -> Option<ParsedShellFsMutate> {
    let mut append = false;
    let mut i = 1usize;
    while i < argv.len() {
        let a = argv[i].as_str();
        if a == "--" {
            i += 1;
            break;
        }
        if a == "-a" || a == "--append" {
            append = true;
            i += 1;
            continue;
        }
        if a == "-i" || a == "--ignore-interrupts" {
            // In-kernel tee has no child process; ignore-interrupts is a no-op.
            i += 1;
            continue;
        }
        if a.starts_with("--") {
            return None;
        }
        if a.starts_with('-') && a.len() > 1 {
            let mut saw_unknown = false;
            for c in a.chars().skip(1) {
                match c {
                    'a' => append = true,
                    'i' => {}
                    _ => {
                        saw_unknown = true;
                        break;
                    }
                }
            }
            if saw_unknown {
                return None;
            }
            i += 1;
            continue;
        }
        break;
    }
    let paths = &argv[i..];
    if paths.is_empty() || paths.iter().any(|p| p.is_empty() || p.starts_with('-')) {
        return None;
    }
    let mut extra = Vec::new();
    for p in paths.iter().skip(1) {
        extra.push(p.clone());
    }
    Some(ParsedShellFsMutate {
        shape: if append {
            ShellFsMutateShape::TeeAppend
        } else {
            ShellFsMutateShape::Tee
        },
        raw_path: paths[0].clone(),
        raw_path_from: None,
        raw_paths_extra: extra,
    })
}

/// Reduced argv shapes for kernel-routed shell FS observe (P0-2 partial): one
/// sandbox-relative path after known flags only. Arbitrary shell FS remains OPEN.
pub fn parse_reduced_shell_fs_mutate_argv(argv: &[String]) -> Option<ParsedShellFsMutate> {
    if argv.is_empty() {
        return None;
    }
    // Reduced postimages require an unqualified program name; basename-only
    // matching would let a local executable masquerade as a known mutator.
    if argv[0].contains('/') || argv[0].contains('\\') {
        return None;
    }
    let base = program_basename(&argv[0]);
    match base {
        "rm" => {
            let path_args: &[String] = match argv.len() {
                n if n >= 2 && argv[1] != "-f" && !argv[1].starts_with('-') => &argv[1..],
                n if n >= 3 && argv[1] == "-f" => &argv[2..],
                _ => return None,
            };
            let paths = collect_reduced_multi_paths(path_args)?;
            let mut iter = paths.into_iter();
            let raw_path = iter.next()?;
            Some(ParsedShellFsMutate {
                shape: ShellFsMutateShape::Rm,
                raw_path,
                raw_path_from: None,
                raw_paths_extra: iter.collect(),
            })
        }
        "rmdir" => {
            let paths = collect_reduced_multi_paths(&argv[1..])?;
            let mut iter = paths.into_iter();
            let raw_path = iter.next()?;
            Some(ParsedShellFsMutate {
                shape: ShellFsMutateShape::Rmdir,
                raw_path,
                raw_path_from: None,
                raw_paths_extra: iter.collect(),
            })
        }
        "touch" => {
            let paths = collect_reduced_multi_paths(&argv[1..])?;
            let mut iter = paths.into_iter();
            let raw_path = iter.next()?;
            Some(ParsedShellFsMutate {
                shape: ShellFsMutateShape::Touch,
                raw_path,
                raw_path_from: None,
                raw_paths_extra: iter.collect(),
            })
        }
        "mkdir" => {
            if argv.len() >= 3 && argv[1] == "-p" {
                let paths = collect_reduced_multi_paths(&argv[2..])?;
                let mut iter = paths.into_iter();
                let raw_path = iter.next()?;
                return Some(ParsedShellFsMutate {
                    shape: ShellFsMutateShape::MkdirParents,
                    raw_path,
                    raw_path_from: None,
                    raw_paths_extra: iter.collect(),
                });
            }
            let paths = collect_reduced_multi_paths(&argv[1..])?;
            let mut iter = paths.into_iter();
            let raw_path = iter.next()?;
            Some(ParsedShellFsMutate {
                shape: ShellFsMutateShape::Mkdir,
                raw_path,
                raw_path_from: None,
                raw_paths_extra: iter.collect(),
            })
        }
        // P0-2 (rulings **1232**/**1235**/**1247**): `tee` / `tee -a` / `tee -i`
        // write stdin to one or more sandbox paths. `-i`/`--ignore-interrupts`
        // is a no-op for in-kernel tee (no child to interrupt). Combined short
        // flags (`-ai`/`-ia`) and flag order before paths are admitted.
        // Multi-path forms refuse flag-like path tokens (`-…`).
        "tee" => parse_reduced_tee_argv(argv),
        // P0-2 (ruling **1259**): `sponge path` — one sandbox path; absorb stdin
        // then truncate-write (moreutils); no stdout echo.
        "sponge" => {
            if argv.len() != 2 || argv[1].is_empty() || argv[1].starts_with('-') {
                return None;
            }
            Some(ParsedShellFsMutate {
                shape: ShellFsMutateShape::Sponge,
                raw_path: argv[1].clone(),
                raw_path_from: None,
                raw_paths_extra: Vec::new(),
            })
        }
        // P0-2 (ruling 920): truncate writes bytes (size 0 or an explicit size),
        // so its target gets the same present-postimage observation as touch.
        "truncate" => match argv.len() {
            2 => Some(ParsedShellFsMutate {
                shape: ShellFsMutateShape::Truncate,
                raw_path: argv[1].clone(),
                raw_path_from: None,
                raw_paths_extra: Vec::new(),
            }),
            4 if argv[1] == "-s"
                && !argv[2].is_empty()
                && argv[2].chars().all(|c| c.is_ascii_digit()) =>
            {
                Some(ParsedShellFsMutate {
                    shape: ShellFsMutateShape::Truncate,
                    raw_path: argv[3].clone(),
                    raw_path_from: None,
                    raw_paths_extra: Vec::new(),
                })
            }
            _ => None,
        },
        // P0-2 (ruling 921): install copies SRC to DST. Plain and `-m MODE`
        // forms are reduced; `-d DIR` is mkdir-equivalent (ruling **1005**).
        // Other flags stay unobserved rather than guessed.
        "install" => match argv.len() {
            3 if !argv[1].starts_with('-') && !argv[2].starts_with('-') => {
                Some(ParsedShellFsMutate {
                    shape: ShellFsMutateShape::Install,
                    raw_path: argv[2].clone(),
                    raw_path_from: Some(argv[1].clone()),
                    raw_paths_extra: Vec::new(),
                })
            }
            5 if argv[1] == "-m" && !argv[2].is_empty() => Some(ParsedShellFsMutate {
                shape: ShellFsMutateShape::Install,
                raw_path: argv[4].clone(),
                raw_path_from: Some(argv[3].clone()),
                raw_paths_extra: Vec::new(),
            }),
            n if n >= 3 && argv[1] == "-d" => {
                let paths = collect_reduced_multi_paths(&argv[2..])?;
                let mut iter = paths.into_iter();
                let raw_path = iter.next()?;
                Some(ParsedShellFsMutate {
                    shape: ShellFsMutateShape::MkdirParents,
                    raw_path,
                    raw_path_from: None,
                    raw_paths_extra: iter.collect(),
                })
            }
            _ => None,
        },
        "cp" => parse_shell_two_sandbox_paths(argv, "cp", ShellFsMutateShape::Cp),
        "mv" => parse_shell_two_sandbox_paths(argv, "mv", ShellFsMutateShape::Mv),
        "ln" => match argv.len() {
            3 if !argv[1].starts_with('-') && !argv[2].starts_with('-') => {
                Some(ParsedShellFsMutate {
                    shape: ShellFsMutateShape::Ln,
                    raw_path: argv[2].clone(),
                    raw_path_from: Some(argv[1].clone()),
                    raw_paths_extra: Vec::new(),
                })
            }
            4 if argv[1] == "-s" && !argv[2].starts_with('-') && !argv[3].starts_with('-') => {
                Some(ParsedShellFsMutate {
                    shape: ShellFsMutateShape::LnSymbolic,
                    raw_path: argv[3].clone(),
                    raw_path_from: Some(argv[2].clone()),
                    raw_paths_extra: Vec::new(),
                })
            }
            _ => None,
        },
        // P0-2 (ruling 1000): plain octal `chmod MODE path…` only. Symbolic
        // modes / `-R` / reference forms stay ArbitraryFs (unobserved).
        "chmod" => {
            if argv.len() < 3 {
                return None;
            }
            if parse_chmod_octal_mode(&argv[1]).is_none() {
                return None;
            }
            let paths = collect_reduced_multi_paths(&argv[2..])?;
            let mut iter = paths.into_iter();
            let raw_path = iter.next()?;
            Some(ParsedShellFsMutate {
                shape: ShellFsMutateShape::Chmod,
                raw_path,
                raw_path_from: None,
                raw_paths_extra: iter.collect(),
            })
        }
        _ => None,
    }
}

/// Octal file mode for reduced `chmod` (3–4 digits, bits later masked to 0o777).
pub fn parse_chmod_octal_mode(raw: &str) -> Option<u32> {
    if raw.is_empty() || raw.len() > 4 {
        return None;
    }
    if !raw.chars().all(|c| matches!(c, '0'..='7')) {
        return None;
    }
    u32::from_str_radix(raw, 8).ok()
}

fn parse_shell_two_sandbox_paths(
    argv: &[String],
    program: &str,
    shape: ShellFsMutateShape,
) -> Option<ParsedShellFsMutate> {
    if program_basename(&argv[0]) != program {
        return None;
    }
    let (from, to) = match argv.len() {
        3 => (&argv[1], &argv[2]),
        4 if argv[1] == "-f" || argv[1] == "-n" => (&argv[2], &argv[3]),
        _ => return None,
    };
    if from.starts_with('-') || to.starts_with('-') {
        return None;
    }
    Some(ParsedShellFsMutate {
        shape,
        raw_path: to.clone(),
        raw_path_from: Some(from.clone()),
        raw_paths_extra: Vec::new(),
    })
}

/// Refuse a reduced shell filesystem path whose lexical resolution leaves the
/// sandbox, including a symlink that points outside. Callers must run this
/// before spawn so `cp` cannot follow the link first.
pub fn preflight_reduced_shell_fs_targets(
    sandbox_root: &Path,
    cwd: &Path,
    parsed: &ParsedShellFsMutate,
) -> Result<(), String> {
    for path in parsed_shell_fs_all_raw_paths(parsed) {
        resolve_shell_target_in_sandbox(sandbox_root, cwd, path)?;
    }
    if let Some(from) = parsed.raw_path_from.as_deref() {
        // `ln -s` may point at an absolute target outside the sandbox; only the
        // link path must stay inside. Hard-link / cp / mv / install sources stay
        // sandbox-bound.
        let skip_from = parsed.shape == ShellFsMutateShape::LnSymbolic && Path::new(from).is_absolute();
        if !skip_from {
            resolve_shell_target_in_sandbox(sandbox_root, cwd, from)?;
        }
    }
    Ok(())
}

fn resolve_shell_target_in_sandbox(
    sandbox_root: &Path,
    cwd: &Path,
    raw_path: &str,
) -> Result<PathBuf, String> {
    let candidate = if Path::new(raw_path).is_absolute() {
        PathBuf::from(raw_path)
    } else {
        cwd.join(raw_path)
    };
    if !crate::guard::path_contained_in(sandbox_root, &candidate) {
        return Err(
            "HZ_PRECONDITION_FAILED: shell fs observe path must resolve inside sandboxRoot".into(),
        );
    }
    crate::guard::lexical_resolve(&candidate).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: shell fs observe path could not be resolved".to_string()
    })
}

fn path_absent_stable(path: &Path) -> bool {
    for _ in 0..2 {
        match fs::symlink_metadata(path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Ok(_) => return false,
            Err(_) => return false,
        }
    }
    true
}

const MAX_MKDIR_P_POSTIMAGE_COMPONENTS: usize = 64;

fn directory_entry_stable(path: &Path) -> bool {
    let probe = || match fs::symlink_metadata(path) {
        Ok(meta) => Some(meta.is_dir() && !meta.file_type().is_symlink()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some(false),
        Err(_) => None,
    };
    probe() == Some(true) && probe() == Some(true)
}

fn mkdir_p_resultant_abs_paths(root: &Path, target: &Path) -> Result<Vec<PathBuf>, String> {
    let root = crate::guard::lexical_resolve(root).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: mkdir -p sandboxRoot could not be resolved".to_string()
    })?;
    let relative = target.strip_prefix(&root).map_err(|_| {
        "HZ_PRECONDITION_FAILED: mkdir -p postimage escaped sandboxRoot".to_string()
    })?;
    let components: Vec<_> = relative.components().collect();
    if components.len() > MAX_MKDIR_P_POSTIMAGE_COMPONENTS {
        return Err(format!(
            "HZ_PRECONDITION_FAILED: mkdir -p postimage exceeds {} path components",
            MAX_MKDIR_P_POSTIMAGE_COMPONENTS
        ));
    }

    let mut paths = Vec::with_capacity(components.len().max(1));
    if components.is_empty() {
        paths.push(root);
    } else {
        let mut current = root;
        for component in components {
            if !matches!(component, std::path::Component::Normal(_)) {
                return Err(
                    "HZ_PRECONDITION_FAILED: mkdir -p postimage contains a non-normal component"
                        .into(),
                );
            }
            current.push(component.as_os_str());
            paths.push(current.clone());
        }
    }
    Ok(paths)
}

fn observe_mkdir_p_postimages(root: &Path, target: &Path) -> Result<(Vec<Value>, bool), String> {
    let paths = mkdir_p_resultant_abs_paths(root, target)?;
    let stable = paths.iter().all(|path| directory_entry_stable(path));
    let rows = paths
        .into_iter()
        .map(|path| {
            json!({
                "path": path.to_string_lossy(),
                "state": "present",
                "digest": DIRECTORY_POSTIMAGE_DIGEST,
                "entryKind": "directory",
                "via": "shell.mkdir_p",
            })
        })
        .collect();
    Ok((rows, stable))
}

fn directory_exists_nofollow(path: &Path) -> bool {
    match fs::symlink_metadata(path) {
        Ok(meta) => meta.is_dir() && !meta.file_type().is_symlink(),
        Err(_) => false,
    }
}

/// P0-2/1027: before spawn-path `mkdir -p` / `install -d`, snapshot which
/// resultant directory components already exist (lstat, nofollow). Returns
/// relative sandbox paths with `/` separators (empty set when nothing existed).
pub fn preexist_mkdir_p_relative_dirs(
    sandbox_root: &Path,
    cwd: &Path,
    parsed: &ParsedShellFsMutate,
) -> Result<HashSet<String>, String> {
    if !matches!(
        parsed.shape,
        ShellFsMutateShape::MkdirParents | ShellFsMutateShape::Mkdir
    ) {
        return Ok(HashSet::new());
    }
    let root = crate::guard::lexical_resolve(sandbox_root).ok_or_else(|| {
        "HZ_PRECONDITION_FAILED: mkdir -p sandboxRoot could not be resolved".to_string()
    })?;
    let root_norm = root.to_string_lossy().replace('\\', "/");
    let mut existed = HashSet::new();
    for raw in parsed_shell_fs_all_raw_paths(parsed) {
        let resolved = resolve_shell_target_in_sandbox(sandbox_root, cwd, raw)?;
        if matches!(parsed.shape, ShellFsMutateShape::Mkdir) {
            if directory_exists_nofollow(&resolved) {
                let abs = resolved.to_string_lossy().replace('\\', "/");
                let rel = abs
                    .strip_prefix(&format!("{root_norm}/"))
                    .unwrap_or(abs.as_str())
                    .to_string();
                existed.insert(rel);
            }
            continue;
        }
        for path in mkdir_p_resultant_abs_paths(sandbox_root, &resolved)? {
            if directory_exists_nofollow(&path) {
                let abs = path.to_string_lossy().replace('\\', "/");
                let rel = abs
                    .strip_prefix(&format!("{root_norm}/"))
                    .unwrap_or(abs.as_str())
                    .to_string();
                existed.insert(rel);
            }
        }
    }
    Ok(existed)
}

fn observe_one_shell_fs_path(
    sandbox_root: &Path,
    cwd: &Path,
    shape: ShellFsMutateShape,
    raw_path: &str,
) -> Result<(Vec<Value>, bool), String> {
    let resolved = resolve_shell_target_in_sandbox(sandbox_root, cwd, raw_path)?;
    let abs = resolved.to_string_lossy().to_string();
    if !Path::new(&abs).is_absolute() {
        return Err("HZ_PRECONDITION_FAILED: shell fs postimage path must be absolute".into());
    }
    Ok(match shape {
        ShellFsMutateShape::Rm | ShellFsMutateShape::Rmdir => {
            let stable = path_absent_stable(&resolved);
            let via = if shape == ShellFsMutateShape::Rmdir {
                "shell.rmdir"
            } else {
                "shell.rm"
            };
            (vec![json!({"path": abs, "state": "absent", "via": via})], stable)
        }
        ShellFsMutateShape::Touch
        | ShellFsMutateShape::Truncate
        | ShellFsMutateShape::Chmod
        | ShellFsMutateShape::Tee
        | ShellFsMutateShape::TeeAppend
        | ShellFsMutateShape::Sponge => {
            let obs = observe_file_postimage(&resolved);
            let stable = obs.observation_stable && obs.digest.is_some();
            let via = match shape {
                ShellFsMutateShape::Truncate => "shell.truncate",
                ShellFsMutateShape::Chmod => "shell.chmod",
                ShellFsMutateShape::Tee => "shell.tee",
                ShellFsMutateShape::TeeAppend => "shell.tee_append",
                ShellFsMutateShape::Sponge => "shell.sponge",
                _ => "shell.touch",
            };
            let mut row = json!({
                "path": abs,
                "state": "present",
                "via": via,
            });
            if let Some(d) = obs.digest {
                row["digest"] = json!(d);
            }
            (vec![row], stable)
        }
        ShellFsMutateShape::Mkdir => {
            let stable = directory_entry_stable(&resolved);
            (
                vec![json!({
                    "path": abs,
                    "state": "present",
                    "digest": DIRECTORY_POSTIMAGE_DIGEST,
                    "entryKind": "directory",
                    "via": "shell.mkdir",
                })],
                stable,
            )
        }
        ShellFsMutateShape::MkdirParents => observe_mkdir_p_postimages(sandbox_root, &resolved)?,
        ShellFsMutateShape::Cp
        | ShellFsMutateShape::Mv
        | ShellFsMutateShape::Install
        | ShellFsMutateShape::Ln
        | ShellFsMutateShape::LnSymbolic => {
            return Err(
                "HZ_PRECONDITION_FAILED: two-path shell fs observe must use observe_shell_fs_postimages"
                    .into(),
            );
        }
    })
}

/// After `shell.exec`, independently observe predicted FS side-effect path(s).
pub fn observe_shell_fs_postimages(
    sandbox_root: &Path,
    cwd: &Path,
    parsed: &ParsedShellFsMutate,
) -> Result<(Value, bool), String> {
    match parsed.shape {
        ShellFsMutateShape::Rm
        | ShellFsMutateShape::Rmdir
        | ShellFsMutateShape::Touch
        | ShellFsMutateShape::Truncate
        | ShellFsMutateShape::Chmod
        | ShellFsMutateShape::Tee
        | ShellFsMutateShape::TeeAppend
        | ShellFsMutateShape::Sponge
        | ShellFsMutateShape::Mkdir
        | ShellFsMutateShape::MkdirParents => {
            let mut all_rows = Vec::new();
            let mut all_stable = true;
            for raw in parsed_shell_fs_all_raw_paths(parsed) {
                let (rows, stable) = observe_one_shell_fs_path(sandbox_root, cwd, parsed.shape, raw)?;
                all_rows.extend(rows);
                all_stable = all_stable && stable;
            }
            return Ok((Value::Array(all_rows), all_stable));
        }
        ShellFsMutateShape::Cp
        | ShellFsMutateShape::Mv
        | ShellFsMutateShape::Install
        | ShellFsMutateShape::Ln
        | ShellFsMutateShape::LnSymbolic => {}
    }
    let resolved = resolve_shell_target_in_sandbox(sandbox_root, cwd, &parsed.raw_path)?;
    let abs = resolved.to_string_lossy().to_string();
    if !Path::new(&abs).is_absolute() {
        return Err("HZ_PRECONDITION_FAILED: shell fs postimage path must be absolute".into());
    }
    let (rows, stable) = match parsed.shape {
        ShellFsMutateShape::Rm
        | ShellFsMutateShape::Rmdir
        | ShellFsMutateShape::Touch
        | ShellFsMutateShape::Truncate
        | ShellFsMutateShape::Chmod
        | ShellFsMutateShape::Tee
        | ShellFsMutateShape::TeeAppend
        | ShellFsMutateShape::Sponge
        | ShellFsMutateShape::Mkdir
        | ShellFsMutateShape::MkdirParents => {
            unreachable!("multi-path shapes handled above");
        }
        ShellFsMutateShape::Ln | ShellFsMutateShape::LnSymbolic => {
            let from_raw = parsed.raw_path_from.as_deref().ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: shell fs ln observe missing target path".to_string()
            })?;
            // Do not follow the link path through lexical_resolve — we must lstat
            // the symlink itself. Containment stays lexical on the cwd join.
            let link_candidate = if Path::new(&parsed.raw_path).is_absolute() {
                PathBuf::from(&parsed.raw_path)
            } else {
                cwd.join(&parsed.raw_path)
            };
            if !crate::guard::path_contained_in(sandbox_root, &link_candidate) {
                return Err(
                    "HZ_PRECONDITION_FAILED: shell ln link path must resolve inside sandboxRoot"
                        .into(),
                );
            }
            if parsed.shape == ShellFsMutateShape::Ln || !Path::new(from_raw).is_absolute() {
                resolve_shell_target_in_sandbox(sandbox_root, cwd, from_raw)?;
            }
            let meta = fs::symlink_metadata(&link_candidate).map_err(|e| {
                format!("HZ_PRECONDITION_FAILED: shell ln postimage lstat failed: {e}")
            })?;
            let via = if parsed.shape == ShellFsMutateShape::LnSymbolic {
                "shell.ln_s"
            } else {
                "shell.ln"
            };
            let link_abs = link_candidate.to_string_lossy().to_string();
            if parsed.shape == ShellFsMutateShape::LnSymbolic {
                if !meta.file_type().is_symlink() {
                    return Err(
                        "HZ_PRECONDITION_FAILED: shell ln -s postimage expected a symlink".into(),
                    );
                }
                let link_text = fs::read_link(&link_candidate).map_err(|e| {
                    format!("HZ_PRECONDITION_FAILED: shell ln -s readlink failed: {e}")
                })?;
                let digest = crate::canon::sha256_bytes(link_text.to_string_lossy().as_bytes());
                (
                    vec![json!({
                        "path": link_abs,
                        "state": "present",
                        "digest": digest,
                        "entryKind": "symlink",
                        "via": via,
                    })],
                    true,
                )
            } else {
                if !meta.file_type().is_file() && !meta.file_type().is_dir() {
                    return Err(
                        "HZ_PRECONDITION_FAILED: shell ln postimage expected a hard-linked file"
                            .into(),
                    );
                }
                let obs = observe_file_postimage(&link_candidate);
                let stable = obs.observation_stable && obs.digest.is_some();
                let mut row = json!({
                    "path": link_abs,
                    "state": "present",
                    "via": via,
                    "entryKind": "hardlink",
                });
                if let Some(d) = obs.digest {
                    row["digest"] = json!(d);
                }
                (vec![row], stable)
            }
        }
        ShellFsMutateShape::Cp | ShellFsMutateShape::Mv | ShellFsMutateShape::Install => {
            let from_raw = parsed.raw_path_from.as_deref().ok_or_else(|| {
                "HZ_PRECONDITION_FAILED: shell fs cp/mv observe missing source path".to_string()
            })?;
            let src = resolve_shell_target_in_sandbox(sandbox_root, cwd, from_raw)?;
            let src_abs = src.to_string_lossy().to_string();
            let via_dest = match parsed.shape {
                ShellFsMutateShape::Cp => "shell.cp",
                ShellFsMutateShape::Install => "shell.install",
                _ => "shell.mv",
            };
            let obs = observe_file_postimage(&resolved);
            let dest_stable = obs.observation_stable && obs.digest.is_some();
            let mut row = json!({
                "path": abs,
                "state": "present",
                "via": via_dest,
            });
            if let Some(d) = obs.digest {
                row["digest"] = json!(d);
            }
            let mut rows = vec![row];
            let mut stable = dest_stable;
            if parsed.shape == ShellFsMutateShape::Mv {
                let src_absent = path_absent_stable(&src);
                stable = stable && src_absent;
                rows.push(json!({
                    "path": src_abs,
                    "state": "absent",
                    "via": "shell.mv",
                }));
            }
            (rows, stable)
        }
    };
    Ok((Value::Array(rows), stable))
}

/// `resultDigest` at observe matches tool output digest (fail-closed when false).
#[allow(dead_code)]
pub fn assess_result_digest_stable(claimed: &str, observed: &str) -> bool {
    claimed == observed
}

/// Captured stdout/stderr observe — two independent sha256 passes (docs/28 **314**).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShellStreamObservation {
    pub digest: Option<String>,
    pub observation_stable: bool,
    pub confirm_digest: Option<String>,
}

/// One capture, one digest: no second look happened, so no instability is
/// claimed (D-5's Rust analogue; the old body hashed the same buffer twice).
pub fn observe_captured_stream_digest(bytes: &[u8]) -> ShellStreamObservation {
    ShellStreamObservation {
        digest: Some(crate::canon::sha256_bytes(bytes)),
        observation_stable: true,
        confirm_digest: None,
    }
}

/// A REAL second observation: `second` is bytes re-read from an independent
/// source (for kernel shell.exec, a temp-file round trip). Equal digests admit;
/// a mismatch withholds the digest so the evidence gate fails closed. `None`
/// degrades to the single-capture form above.
pub fn observe_captured_stream_digest_with_second(
    bytes: &[u8],
    second: Option<&[u8]>,
) -> ShellStreamObservation {
    let Some(second) = second else {
        return observe_captured_stream_digest(bytes);
    };
    let primary = crate::canon::sha256_bytes(bytes);
    let confirm = crate::canon::sha256_bytes(second);
    if primary == confirm {
        ShellStreamObservation {
            digest: Some(primary),
            observation_stable: true,
            confirm_digest: Some(confirm),
        }
    } else {
        ShellStreamObservation {
            digest: None,
            observation_stable: false,
            confirm_digest: Some(confirm),
        }
    }
}

/// Success output line for kernel-routed `write` / `edit` (mirrors TS `effect-kernel-mutation-route.ts`).
pub const KERNEL_ROUTE_TAG: &str = "[effect-host-kernel]";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FsMutationResultKind {
    Write,
    Edit,
    Delete,
    Rename,
}

pub fn kernel_fs_mutation_success_output(
    kind: FsMutationResultKind,
    rel_path: &str,
    content_digest: Option<&str>,
    rel_from: Option<&str>,
) -> String {
    let digest = content_digest.unwrap_or("?");
    match kind {
        FsMutationResultKind::Write => format!(
            "{KERNEL_ROUTE_TAG} wrote {rel_path} (kernel fs.write; postimage digest {digest})"
        ),
        FsMutationResultKind::Edit => format!(
            "{KERNEL_ROUTE_TAG} edited {rel_path} (kernel fs.edit; postimage digest {digest})"
        ),
        FsMutationResultKind::Delete => format!(
            "{KERNEL_ROUTE_TAG} deleted {rel_path} (kernel fs.delete; postimage digest {digest})"
        ),
        FsMutationResultKind::Rename => {
            let from = rel_from.unwrap_or("?");
            format!(
                "{KERNEL_ROUTE_TAG} renamed {from} → {rel_path} (kernel fs.rename; postimage digest {digest})"
            )
        }
    }
}

/// Independent double-hash on canonical kernel mutation tool output (docs/28 **327**, **328**).
pub fn observe_kernel_fs_mutation_result_digest(
    kind: FsMutationResultKind,
    rel_path: &str,
    content_digest: Option<&str>,
    rel_from: Option<&str>,
) -> ShellStreamObservation {
    let output = kernel_fs_mutation_success_output(kind, rel_path, content_digest, rel_from);
    observe_captured_stream_digest(output.as_bytes())
}

/// Multi-op kernel-routed `apply_patch` aggregated success output (docs/28 **328**).
pub fn kernel_apply_patch_multi_op_success_output(
    op_count: usize,
    paths: &str,
    content_digest: Option<&str>,
) -> String {
    let digest = content_digest.unwrap_or("?");
    format!(
        "{KERNEL_ROUTE_TAG} apply_patch {op_count} op(s) via kernel ({paths}; postimage digest {digest})"
    )
}

pub fn observe_kernel_apply_patch_multi_op_result_digest(
    op_count: usize,
    paths: &str,
    content_digest: Option<&str>,
) -> ShellStreamObservation {
    let output = kernel_apply_patch_multi_op_success_output(op_count, paths, content_digest);
    observe_captured_stream_digest(output.as_bytes())
}

/// Both streams must pass independent digest observe for shell settlement evidence.
pub fn shell_exec_result_digest_stable(
    stdout: &ShellStreamObservation,
    stderr: &ShellStreamObservation,
) -> bool {
    stdout.observation_stable && stderr.observation_stable
}

/// Expected mutating postimage path resolvable but file absent at observe.
#[allow(dead_code)]
pub fn assess_postimage_missing_at_observe(expect_postimage: bool, file_present: bool) -> bool {
    expect_postimage && !file_present
}

/// Pure gate: any observe evidence flag forces reconcile `unknown` (docs/28 **260**).
pub fn evidence_forces_unknown(
    result_digest_stable: Option<bool>,
    postimage_missing: Option<bool>,
    postimage_observation_stable: Option<bool>,
) -> bool {
    result_digest_stable == Some(false)
        || postimage_missing == Some(true)
        || postimage_observation_stable == Some(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_side_effect_classifier_names_common_build_and_tool_runner_mutators() {
        for program in [
            "git",
            "make",
            "cmake",
            "npm",
            "npx",
            "pnpm",
            "yarn",
            "bun",
            "cargo",
            "rustc",
            "go",
            "pip",
            "pip3",
            "uv",
            "poetry",
            "pytest",
            "jest",
            "vitest",
            "gradle",
            "mvn",
            "dotnet",
            "docker",
            "kubectl",
            "terraform",
            "ansible",
            "sudo",
            "su",
            "env",
            "xargs",
            "find",
            "sed",
            "awk",
            "patch",
            "rsync",
            "gpg",
            "ssh-keygen",
        ] {
            let argv = vec![program.to_string(), "--version".to_string()];
            assert_eq!(
                classify_shell_argv_side_effect(&argv),
                ShellSideEffectClass::ArbitraryFs,
                "{program} must not be classified as read-only"
            );
        }
        for program in [
            "echo", "printf", "true", "false", "cat", "head", "tail", "wc", "ls", "pwd",
        ] {
            let argv = vec![program.to_string()];
            assert_eq!(
                classify_shell_argv_side_effect(&argv),
                ShellSideEffectClass::StreamOnly,
                "{program} is read-only"
            );
        }
    }

    #[test]
    fn result_digest_stable_when_equal() {
        assert!(assess_result_digest_stable("abc", "abc"));
        assert!(!assess_result_digest_stable("abc", "def"));
    }

    #[test]
    fn postimage_missing_only_when_expected_and_absent() {
        assert!(!assess_postimage_missing_at_observe(false, false));
        assert!(!assess_postimage_missing_at_observe(false, true));
        assert!(assess_postimage_missing_at_observe(true, false));
        assert!(!assess_postimage_missing_at_observe(true, true));
    }

    #[test]
    fn evidence_forces_unknown_matches_ts_flags() {
        assert!(evidence_forces_unknown(Some(false), None, None));
        assert!(evidence_forces_unknown(None, Some(true), None));
        assert!(evidence_forces_unknown(None, None, Some(false)));
        assert!(!evidence_forces_unknown(
            Some(true),
            Some(false),
            Some(true)
        ));
        assert!(!evidence_forces_unknown(None, None, None));
    }

    #[test]
    fn single_capture_reports_a_digest_and_no_second_look() {
        let obs = observe_captured_stream_digest(b"hello\n");
        assert!(obs.observation_stable);
        assert_eq!(
            obs.digest.as_deref(),
            Some(crate::canon::sha256_bytes(b"hello\n").as_str())
        );
        assert!(obs.confirm_digest.is_none());
    }

    #[test]
    fn a_second_observation_is_compared_not_restated() {
        let agree = observe_captured_stream_digest_with_second(b"hello\n", Some(b"hello\n"));
        assert!(agree.observation_stable);
        assert!(agree.digest.is_some());
        assert!(agree.confirm_digest.is_some());

        let disagree = observe_captured_stream_digest_with_second(b"hello\n", Some(b"HELLO\n"));
        assert!(!disagree.observation_stable);
        assert!(disagree.digest.is_none());
        assert!(disagree.confirm_digest.is_some());

        let single = observe_captured_stream_digest_with_second(b"hello\n", None);
        assert!(single.observation_stable);
        assert!(single.digest.is_some());
    }

    #[test]
    fn kernel_fs_mutation_result_digest_stable() {
        let obs = observe_kernel_fs_mutation_result_digest(
            FsMutationResultKind::Write,
            "note.txt",
            Some("abc123"),
            None,
        );
        assert!(obs.observation_stable);
        let output = kernel_fs_mutation_success_output(
            FsMutationResultKind::Write,
            "note.txt",
            Some("abc123"),
            None,
        );
        assert_eq!(
            obs.digest.as_deref(),
            Some(crate::canon::sha256_bytes(output.as_bytes()).as_str())
        );
    }

    #[test]
    fn shell_exec_digest_stable_requires_both_streams() {
        let ok = observe_captured_stream_digest(b"a");
        assert!(shell_exec_result_digest_stable(&ok, &ok));
        let bad = ShellStreamObservation {
            digest: None,
            observation_stable: false,
            confirm_digest: Some("x".to_string()),
        };
        assert!(!shell_exec_result_digest_stable(&ok, &bad));
    }

    #[test]
    fn parse_reduced_shell_fs_argv_shapes() {
        assert_eq!(
            parse_reduced_shell_fs_mutate_argv(&["rm".into(), "-f".into(), "x".into()])
                .map(|p| p.shape),
            Some(ShellFsMutateShape::Rm)
        );
        let plain_rm = parse_reduced_shell_fs_mutate_argv(&["rm".into(), "note.txt".into()])
            .expect("one-path rm must be a reduced shape");
        assert_eq!(plain_rm.shape, ShellFsMutateShape::Rm);
        assert_eq!(plain_rm.raw_path, "note.txt");
        let multi_rm = parse_reduced_shell_fs_mutate_argv(&["rm".into(), "a".into(), "b".into()]).expect("multi rm");
        assert_eq!(multi_rm.raw_path, "a");
        assert_eq!(multi_rm.raw_paths_extra, vec!["b".to_string()]);
        assert_eq!(
            parse_reduced_shell_fs_mutate_argv(&["touch".into(), "a.txt".into()]).map(|p| p.shape),
            Some(ShellFsMutateShape::Touch)
        );
        assert_eq!(
            parse_reduced_shell_fs_mutate_argv(&["mkdir".into(), "-p".into(), "d".into()])
                .map(|p| p.shape),
            Some(ShellFsMutateShape::MkdirParents)
        );
        assert_eq!(
            parse_reduced_shell_fs_mutate_argv(&["mkdir".into(), "single".into()]).map(|p| p.shape),
            Some(ShellFsMutateShape::Mkdir)
        );
        assert_eq!(
            parse_reduced_shell_fs_mutate_argv(&["cp".into(), "a".into(), "b".into()])
                .map(|p| (p.shape, p.raw_path_from.clone())),
            Some((ShellFsMutateShape::Cp, Some("a".into())))
        );
        assert_eq!(
            parse_reduced_shell_fs_mutate_argv(&["mv".into(), "-f".into(), "s".into(), "d".into()])
                .map(|p| p.shape),
            Some(ShellFsMutateShape::Mv)
        );
        let rmdir = parse_reduced_shell_fs_mutate_argv(&["rmdir".into(), "empty-dir".into()]);
        assert!(rmdir.is_some(), "one-path rmdir must be a reduced shape");
        let rmdir = rmdir.unwrap();
        assert_eq!(rmdir.raw_path, "empty-dir");
        assert_eq!(rmdir.raw_path_from, None);
        assert!(parse_reduced_shell_fs_mutate_argv(&[
            "rmdir".into(),
            "-p".into(),
            "empty-dir".into()
        ])
        .is_none());
        let multi_rmdir = parse_reduced_shell_fs_mutate_argv(&["rmdir".into(), "a".into(), "b".into()])
            .expect("multi rmdir");
        assert_eq!(multi_rmdir.raw_path, "a");
        assert_eq!(multi_rmdir.raw_paths_extra, vec!["b".to_string()]);
        assert!(
            parse_reduced_shell_fs_mutate_argv(&["./rm".into(), "-f".into(), "x".into()]).is_none()
        );
        assert_eq!(
            parse_reduced_shell_fs_mutate_argv(&["ln".into(), "-s".into(), "tgt".into(), "link".into()])
                .map(|p| (p.shape, p.raw_path, p.raw_path_from)),
            Some((
                ShellFsMutateShape::LnSymbolic,
                "link".into(),
                Some("tgt".into())
            ))
        );
        assert_eq!(
            parse_reduced_shell_fs_mutate_argv(&["ln".into(), "tgt".into(), "link".into()])
                .map(|p| p.shape),
            Some(ShellFsMutateShape::Ln)
        );
        // Ruling 1000: plain octal chmod; symbolic / -R stay unobserved.
        assert_eq!(
            parse_reduced_shell_fs_mutate_argv(&["chmod".into(), "644".into(), "a.txt".into()])
                .map(|p| p.shape),
            Some(ShellFsMutateShape::Chmod)
        );
        assert_eq!(
            parse_reduced_shell_fs_mutate_argv(&[
                "chmod".into(),
                "0755".into(),
                "a".into(),
                "b".into()
            ])
            .map(|p| (p.shape, p.raw_path, p.raw_paths_extra.clone())),
            Some((
                ShellFsMutateShape::Chmod,
                "a".into(),
                vec!["b".to_string()]
            ))
        );
        assert!(parse_reduced_shell_fs_mutate_argv(&[
            "chmod".into(),
            "-R".into(),
            "755".into(),
            "d".into()
        ])
        .is_none());
        assert!(parse_reduced_shell_fs_mutate_argv(&[
            "chmod".into(),
            "u+x".into(),
            "a.txt".into()
        ])
        .is_none());
        assert_eq!(
            classify_shell_argv_side_effect(&["chmod".into(), "644".into(), "a.txt".into()]),
            ShellSideEffectClass::ReducedFs
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["chmod".into(), "-R".into(), "755".into(), "d".into()]),
            ShellSideEffectClass::ArbitraryFs
        );
        // Ruling **1232**/**1235**/**1247**: tee / tee -a / tee -i (+ combined).
        assert_eq!(
            parse_reduced_shell_fs_mutate_argv(&["tee".into(), "out.txt".into()]),
            Some(ParsedShellFsMutate {
                shape: ShellFsMutateShape::Tee,
                raw_path: "out.txt".into(),
                raw_path_from: None,
                raw_paths_extra: Vec::new(),
            })
        );
        assert_eq!(
            parse_reduced_shell_fs_mutate_argv(&[
                "tee".into(),
                "-a".into(),
                "out.txt".into()
            ]),
            Some(ParsedShellFsMutate {
                shape: ShellFsMutateShape::TeeAppend,
                raw_path: "out.txt".into(),
                raw_path_from: None,
                raw_paths_extra: Vec::new(),
            })
        );
        let multi = parse_reduced_shell_fs_mutate_argv(&[
            "tee".into(),
            "a".into(),
            "b".into()
        ])
        .expect("multi-path tee");
        assert_eq!(multi.shape, ShellFsMutateShape::Tee);
        assert_eq!(multi.raw_path, "a");
        assert_eq!(multi.raw_paths_extra, vec!["b".to_string()]);
        let multi_a = parse_reduced_shell_fs_mutate_argv(&[
            "tee".into(),
            "-a".into(),
            "a".into(),
            "b".into()
        ])
        .expect("multi-path tee -a");
        assert_eq!(multi_a.shape, ShellFsMutateShape::TeeAppend);
        assert_eq!(multi_a.raw_paths_extra, vec!["b".to_string()]);
        // Ruling **1247**: -i / --ignore-interrupts / combined short flags.
        assert_eq!(
            parse_reduced_shell_fs_mutate_argv(&[
                "tee".into(),
                "-i".into(),
                "a".into()
            ]),
            Some(ParsedShellFsMutate {
                shape: ShellFsMutateShape::Tee,
                raw_path: "a".into(),
                raw_path_from: None,
                raw_paths_extra: Vec::new(),
            })
        );
        assert_eq!(
            parse_reduced_shell_fs_mutate_argv(&[
                "tee".into(),
                "-i".into(),
                "-a".into(),
                "out.txt".into()
            ]),
            Some(ParsedShellFsMutate {
                shape: ShellFsMutateShape::TeeAppend,
                raw_path: "out.txt".into(),
                raw_path_from: None,
                raw_paths_extra: Vec::new(),
            })
        );
        assert_eq!(
            parse_reduced_shell_fs_mutate_argv(&[
                "tee".into(),
                "-ai".into(),
                "out.txt".into()
            ]),
            Some(ParsedShellFsMutate {
                shape: ShellFsMutateShape::TeeAppend,
                raw_path: "out.txt".into(),
                raw_path_from: None,
                raw_paths_extra: Vec::new(),
            })
        );
        assert_eq!(
            parse_reduced_shell_fs_mutate_argv(&[
                "tee".into(),
                "--ignore-interrupts".into(),
                "--append".into(),
                "x".into(),
                "y".into()
            ]),
            Some(ParsedShellFsMutate {
                shape: ShellFsMutateShape::TeeAppend,
                raw_path: "x".into(),
                raw_path_from: None,
                raw_paths_extra: vec!["y".into()],
            })
        );
        assert!(parse_reduced_shell_fs_mutate_argv(&[
            "tee".into(),
            "-p".into(),
            "a".into()
        ])
        .is_none());
        // Ruling **1259**: one-path sponge.
        assert_eq!(
            parse_reduced_shell_fs_mutate_argv(&["sponge".into(), "out.txt".into()]),
            Some(ParsedShellFsMutate {
                shape: ShellFsMutateShape::Sponge,
                raw_path: "out.txt".into(),
                raw_path_from: None,
                raw_paths_extra: Vec::new(),
            })
        );
        assert!(parse_reduced_shell_fs_mutate_argv(&[
            "sponge".into(),
            "-a".into(),
            "out.txt".into()
        ])
        .is_none());
        assert_eq!(
            classify_shell_argv_side_effect(&["sponge".into(), "out.txt".into()]),
            ShellSideEffectClass::ReducedFs
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["tee".into(), "out.txt".into()]),
            ShellSideEffectClass::ReducedFs
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["tee".into(), "a".into(), "b".into()]),
            ShellSideEffectClass::ReducedFs
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["tee".into(), "-i".into(), "a".into()]),
            ShellSideEffectClass::ReducedFs
        );
        // Ruling 920: truncate shapes (bare = size 0; -s N = explicit size).
        assert_eq!(
            parse_reduced_shell_fs_mutate_argv(&["truncate".into(), "x".into()]),
            Some(ShellFsMutateShape::Truncate).map(|shape| ParsedShellFsMutate {
                shape,
                raw_path: "x".into(),
                raw_path_from: None,
                raw_paths_extra: Vec::new(),
            })
        );
        assert_eq!(
            parse_reduced_shell_fs_mutate_argv(&[
                "truncate".into(),
                "-s".into(),
                "7".into(),
                "y".into()
            ]),
            Some(ShellFsMutateShape::Truncate).map(|shape| ParsedShellFsMutate {
                shape,
                raw_path: "y".into(),
                raw_path_from: None,
                raw_paths_extra: Vec::new(),
            })
        );
        assert!(
            parse_reduced_shell_fs_mutate_argv(&["truncate".into(), "-c".into(), "x".into()])
                .is_none()
        );
        assert!(parse_reduced_shell_fs_mutate_argv(&[
            "truncate".into(),
            "-s".into(),
            "abc".into(),
            "y".into()
        ])
        .is_none());
        // Ruling 921: install shapes (plain and -m MODE), dest is the observed path.
        assert_eq!(
            parse_reduced_shell_fs_mutate_argv(&["install".into(), "src".into(), "dst".into()]),
            Some(ParsedShellFsMutate {
                shape: ShellFsMutateShape::Install,
                raw_path: "dst".into(),
                raw_path_from: Some("src".into()),
                raw_paths_extra: Vec::new(),
            })
        );
        assert_eq!(
            parse_reduced_shell_fs_mutate_argv(&[
                "install".into(),
                "-m".into(),
                "0755".into(),
                "src".into(),
                "dst".into()
            ]),
            Some(ParsedShellFsMutate {
                shape: ShellFsMutateShape::Install,
                raw_path: "dst".into(),
                raw_path_from: Some("src".into()),
                raw_paths_extra: Vec::new(),
            })
        );
        assert_eq!(
            parse_reduced_shell_fs_mutate_argv(&["install".into(), "-d".into(), "dir".into()])
                .map(|p| p.shape),
            Some(ShellFsMutateShape::MkdirParents)
        );
        assert!(parse_reduced_shell_fs_mutate_argv(&["install".into(), "src".into()]).is_none());
        assert!(parse_reduced_shell_fs_mutate_argv(&[
            "cp".into(),
            "-r".into(),
            "a".into(),
            "b".into()
        ])
        .is_none());
        assert!(
            parse_reduced_shell_fs_mutate_argv(&["rm".into(), "-rf".into(), "x".into()]).is_none()
        );
        assert!(parse_reduced_shell_fs_mutate_argv(&["echo".into(), "hi".into()]).is_none());
    }

    #[test]
    fn classify_shell_argv_side_effect_honesty() {
        assert_eq!(
            classify_shell_argv_side_effect(&["rm".into(), "-f".into(), "x".into()]),
            ShellSideEffectClass::ReducedFs
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["rm".into(), "note.txt".into()]),
            ShellSideEffectClass::ReducedFs
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["curl".into(), "https://example.com".into()]),
            ShellSideEffectClass::LikelyNet
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["wget".into(), "-O".into(), "f".into(), "u".into()]),
            ShellSideEffectClass::LikelyNet
        );
        // Ruling **1263**: net-config tools are LikelyNet (never shell-net enforced).
        assert_eq!(
            classify_shell_argv_side_effect(&["ip".into(), "link".into()]),
            ShellSideEffectClass::LikelyNet
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["iptables".into(), "-L".into()]),
            ShellSideEffectClass::LikelyNet
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["host".into(), "example.com".into()]),
            ShellSideEffectClass::LikelyNet
        );
        // Ruling **1264**: sysctl read stream-only; write forms ArbitraryFs.
        assert_eq!(
            classify_shell_argv_side_effect(&["sysctl".into(), "kernel.hostname".into()]),
            ShellSideEffectClass::StreamOnly
        );
        assert_eq!(
            classify_shell_argv_side_effect(&[
                "sysctl".into(),
                "-w".into(),
                "kernel.hostname=x".into()
            ]),
            ShellSideEffectClass::ArbitraryFs
        );
        assert_eq!(
            classify_shell_argv_side_effect(&[
                "sysctl".into(),
                "kernel.hostname=x".into()
            ]),
            ShellSideEffectClass::ArbitraryFs
        );
        // Ruling **1265**: mount/block mutators stay ArbitraryFs.
        assert_eq!(
            classify_shell_argv_side_effect(&["mount".into(), "/dev/sda1".into(), "/mnt".into()]),
            ShellSideEffectClass::ArbitraryFs
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["umount".into(), "/mnt".into()]),
            ShellSideEffectClass::ArbitraryFs
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["rm".into(), "-rf".into(), "x".into()]),
            ShellSideEffectClass::ArbitraryFs
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["echo".into(), "hi".into()]),
            ShellSideEffectClass::StreamOnly
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["./echo".into(), "hi".into()]),
            ShellSideEffectClass::Unknown
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["./rm".into(), "-f".into(), "x".into()]),
            ShellSideEffectClass::Unknown
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["C:\\tools\\echo".into(), "hi".into()]),
            ShellSideEffectClass::Unknown
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["sleep".into(), "1".into()]),
            ShellSideEffectClass::StreamOnly
        );
        // Ruling **1242**: digest/codec stream-only; base64 -o stays ArbitraryFs.
        assert_eq!(
            classify_shell_argv_side_effect(&["sha256sum".into(), "a.txt".into()]),
            ShellSideEffectClass::StreamOnly
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["base64".into(), "-d".into()]),
            ShellSideEffectClass::StreamOnly
        );
        assert_eq!(
            classify_shell_argv_side_effect(&[
                "base64".into(),
                "-d".into(),
                "-o".into(),
                "out.bin".into()
            ]),
            ShellSideEffectClass::ArbitraryFs
        );
        // Ruling **1243**: identity/inspect stream-only; xxd -r stays ArbitraryFs.
        assert_eq!(
            classify_shell_argv_side_effect(&["uname".into(), "-a".into()]),
            ShellSideEffectClass::StreamOnly
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["stat".into(), "a.txt".into()]),
            ShellSideEffectClass::StreamOnly
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["xxd".into(), "a.bin".into()]),
            ShellSideEffectClass::StreamOnly
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["xxd".into(), "-r".into(), "a.hex".into()]),
            ShellSideEffectClass::ArbitraryFs
        );
        // Ruling **1244**: date/cal are stream-only (no longer Unknown refuse).
        assert_eq!(
            classify_shell_argv_side_effect(&["date".into()]),
            ShellSideEffectClass::StreamOnly
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["cal".into(), "2026".into()]),
            ShellSideEffectClass::StreamOnly
        );
        // Ruling **1245**: system/status printers.
        assert_eq!(
            classify_shell_argv_side_effect(&["df".into(), "-h".into()]),
            ShellSideEffectClass::StreamOnly
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["printenv".into(), "PATH".into()]),
            ShellSideEffectClass::StreamOnly
        );
        // Ruling **1248**: text filters; sort -o stays ArbitraryFs.
        assert_eq!(
            classify_shell_argv_side_effect(&["tr".into(), "a-z".into(), "A-Z".into()]),
            ShellSideEffectClass::StreamOnly
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["cut".into(), "-d".into(), ",".into(), "-f".into(), "1".into()]),
            ShellSideEffectClass::StreamOnly
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["seq".into(), "1".into(), "3".into()]),
            ShellSideEffectClass::StreamOnly
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["sort".into(), "a.txt".into()]),
            ShellSideEffectClass::StreamOnly
        );
        assert_eq!(
            classify_shell_argv_side_effect(&[
                "sort".into(),
                "-o".into(),
                "out.txt".into(),
                "a.txt".into()
            ]),
            ShellSideEffectClass::ArbitraryFs
        );
        // Ruling **1251**: search/diff/uniq stream-only.
        assert_eq!(
            classify_shell_argv_side_effect(&[
                "grep".into(),
                "-n".into(),
                "foo".into(),
                "a.txt".into()
            ]),
            ShellSideEffectClass::StreamOnly
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["uniq".into(), "a.txt".into()]),
            ShellSideEffectClass::StreamOnly
        );
        assert_eq!(
            classify_shell_argv_side_effect(&[
                "diff".into(),
                "-u".into(),
                "a.txt".into(),
                "b.txt".into()
            ]),
            ShellSideEffectClass::StreamOnly
        );
        // Ruling **1255**: jq/yq stream-only; tidy -m stays ArbitraryFs.
        assert_eq!(
            classify_shell_argv_side_effect(&[
                "jq".into(),
                ".".into(),
                "a.json".into()
            ]),
            ShellSideEffectClass::StreamOnly
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["yq".into(), ".".into(), "a.yaml".into()]),
            ShellSideEffectClass::StreamOnly
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["tidy".into(), "a.html".into()]),
            ShellSideEffectClass::StreamOnly
        );
        assert_eq!(
            classify_shell_argv_side_effect(&[
                "tidy".into(),
                "-m".into(),
                "a.html".into()
            ]),
            ShellSideEffectClass::ArbitraryFs
        );
        // Ruling **1256**: calculators / numeric formatters.
        assert_eq!(
            classify_shell_argv_side_effect(&["expr".into(), "1".into(), "+".into(), "1".into()]),
            ShellSideEffectClass::StreamOnly
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["bc".into()]),
            ShellSideEffectClass::StreamOnly
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["numfmt".into(), "--to=iec".into(), "1024".into()]),
            ShellSideEffectClass::StreamOnly
        );
        // Ruling **1257**: process/socket inspectors.
        assert_eq!(
            classify_shell_argv_side_effect(&["ps".into(), "aux".into()]),
            ShellSideEffectClass::StreamOnly
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["pgrep".into(), "-a".into(), "hz".into()]),
            ShellSideEffectClass::StreamOnly
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["ss".into(), "-ltn".into()]),
            ShellSideEffectClass::StreamOnly
        );
        // Ruling **1258**: process killers stay ArbitraryFs (unobserved mutate).
        assert_eq!(
            classify_shell_argv_side_effect(&["kill".into(), "-9".into(), "1".into()]),
            ShellSideEffectClass::ArbitraryFs
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["pkill".into(), "hz".into()]),
            ShellSideEffectClass::ArbitraryFs
        );
        // Ruling **1260**: process wrappers stay ArbitraryFs.
        assert_eq!(
            classify_shell_argv_side_effect(&[
                "timeout".into(),
                "1".into(),
                "echo".into(),
                "hi".into()
            ]),
            ShellSideEffectClass::ArbitraryFs
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["nice".into(), "true".into()]),
            ShellSideEffectClass::ArbitraryFs
        );
        assert_eq!(
            classify_shell_argv_side_effect(&["nohup".into(), "sleep".into(), "1".into()]),
            ShellSideEffectClass::ArbitraryFs
        );
        assert_eq!(
            classify_shell_argv_side_effect(&[]),
            ShellSideEffectClass::Unknown
        );
    }

    #[test]
    fn observe_shell_cp_and_mv_postimages_on_disk() {
        let root = std::env::temp_dir().join(format!("hz-shell-fs-cpmv-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("src.txt"), b"payload").unwrap();
        fs::copy(root.join("src.txt"), root.join("dest.txt")).unwrap();
        let cp_parsed = ParsedShellFsMutate {
            shape: ShellFsMutateShape::Cp,
            raw_path: "dest.txt".into(),
            raw_path_from: Some("src.txt".into()),
                    raw_paths_extra: Vec::new(),
        };
        let (cp_rows, cp_stable) =
            observe_shell_fs_postimages(&root, &root, &cp_parsed).expect("cp observe");
        assert!(cp_stable);
        assert_eq!(cp_rows.as_array().unwrap().len(), 1);
        assert_eq!(cp_rows[0]["state"], "present");
        assert_eq!(cp_rows[0]["via"], "shell.cp");
        assert!(root.join("dest.txt").is_file());

        fs::write(root.join("mv-src.txt"), b"x").unwrap();
        let mv_parsed = ParsedShellFsMutate {
            shape: ShellFsMutateShape::Mv,
            raw_path: "mv-dest.txt".into(),
            raw_path_from: Some("mv-src.txt".into()),
                    raw_paths_extra: Vec::new(),
        };
        // simulate mv by rename so observe sees expected layout
        fs::rename(root.join("mv-src.txt"), root.join("mv-dest.txt")).unwrap();
        let (mv_rows, mv_stable) =
            observe_shell_fs_postimages(&root, &root, &mv_parsed).expect("mv observe");
        assert!(mv_stable);
        assert_eq!(mv_rows.as_array().unwrap().len(), 2);
        assert_eq!(mv_rows[0]["via"], "shell.mv");
        assert_eq!(mv_rows[1]["state"], "absent");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn reduced_shell_parser_rejects_path_qualified_executables() {
        assert!(
            parse_reduced_shell_fs_mutate_argv(&["./rm".into(), "-f".into(), "x".into()]).is_none()
        );
        assert!(
            parse_reduced_shell_fs_mutate_argv(&["C:\\tools\\rmdir".into(), "empty".into()])
                .is_none()
        );
    }

    #[test]
    fn observe_shell_mkdir_p_reports_bounded_parent_directory_postimages() {
        let root = std::env::temp_dir().join(format!("hz-shell-mkdir-p-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let leaf = root.join("a").join("b").join("c");
        fs::create_dir_all(&leaf).unwrap();

        let argv = ["mkdir".into(), "-p".into(), "a/b/c".into()];
        let parsed = parse_reduced_shell_fs_mutate_argv(&argv).expect("mkdir -p parses");
        let (rows, stable) = observe_shell_fs_postimages(&root, &root, &parsed).expect("observe");
        assert!(stable);
        assert_eq!(
            rows.as_array().unwrap().len(),
            3,
            "mkdir -p must report all resultant directories: {rows}"
        );
        for (row, path) in rows.as_array().unwrap().iter().zip([
            root.join("a"),
            root.join("a").join("b"),
            leaf.clone(),
        ]) {
            assert_eq!(row["path"], path.to_string_lossy().as_ref());
            assert_eq!(row["state"], "present");
            assert_eq!(row["entryKind"], "directory");
            assert_eq!(row["via"], "shell.mkdir_p");
        }
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn observe_shell_mkdir_p_refuses_paths_over_component_cap() {
        let root =
            std::env::temp_dir().join(format!("hz-shell-mkdir-p-cap-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let raw = vec!["a"; MAX_MKDIR_P_POSTIMAGE_COMPONENTS + 1].join("/");
        let argv = vec!["mkdir".to_string(), "-p".to_string(), raw];
        let parsed = parse_reduced_shell_fs_mutate_argv(&argv).expect("mkdir -p parses");
        let refused = observe_shell_fs_postimages(&root, &root, &parsed).unwrap_err();
        assert!(refused.contains("exceeds 64 path components"), "{refused}");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn observe_shell_mkdir_single_path_remains_one_postimage() {
        let root =
            std::env::temp_dir().join(format!("hz-shell-mkdir-single-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let target = root.join("single");
        fs::create_dir(&target).unwrap();

        let argv = ["mkdir".into(), "single".into()];
        let parsed = parse_reduced_shell_fs_mutate_argv(&argv).expect("mkdir parses");
        let (rows, stable) = observe_shell_fs_postimages(&root, &root, &parsed).expect("observe");
        assert!(stable);
        assert_eq!(rows.as_array().unwrap().len(), 1);
        assert_eq!(rows[0]["path"], target.to_string_lossy().as_ref());
        assert_eq!(rows[0]["via"], "shell.mkdir");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn observe_shell_rmdir_postimage_on_disk() {
        let root = std::env::temp_dir().join(format!("hz-shell-rmdir-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let target = root.join("empty-dir");
        fs::create_dir(&target).unwrap();
        fs::remove_dir(&target).unwrap();

        let argv = ["rmdir".into(), "empty-dir".into()];
        let parsed = parse_reduced_shell_fs_mutate_argv(&argv)
            .expect("one-path rmdir must parse as a reduced mutation");
        let (rows, stable) = observe_shell_fs_postimages(&root, &root, &parsed).expect("observe");
        assert!(stable);
        assert_eq!(rows.as_array().unwrap().len(), 1);
        assert_eq!(rows[0]["path"], target.to_string_lossy().as_ref());
        assert_eq!(rows[0]["state"], "absent");
        assert_eq!(rows[0]["via"], "shell.rmdir");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn observe_shell_plain_rm_postimage_on_disk() {
        let root = std::env::temp_dir().join(format!("hz-shell-rm-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let target = root.join("note.txt");
        fs::write(&target, b"gone").unwrap();
        fs::remove_file(&target).unwrap();

        let argv = ["rm".into(), "note.txt".into()];
        let parsed = parse_reduced_shell_fs_mutate_argv(&argv)
            .expect("one-path rm must parse as a reduced mutation");
        let (rows, stable) = observe_shell_fs_postimages(&root, &root, &parsed).expect("observe");
        assert!(stable);
        assert_eq!(rows.as_array().unwrap().len(), 1);
        assert_eq!(rows[0]["path"], target.to_string_lossy().as_ref());
        assert_eq!(rows[0]["state"], "absent");
        assert_eq!(rows[0]["via"], "shell.rm");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn observe_shell_touch_postimage_on_disk() {
        let root = std::env::temp_dir().join(format!("hz-shell-fs-observe-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let target = root.join("probe.txt");
        fs::write(&target, b"").unwrap();
        let parsed = ParsedShellFsMutate {
            shape: ShellFsMutateShape::Touch,
            raw_path: "probe.txt".into(),
            raw_path_from: None,
                    raw_paths_extra: Vec::new(),
        };
        let (rows, stable) = observe_shell_fs_postimages(&root, &root, &parsed).expect("observe");
        assert!(stable);
        assert_eq!(rows.as_array().unwrap().len(), 1);
        assert_eq!(rows[0]["state"], "present");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn observe_shell_ln_s_and_multi_touch_postimages() {
        let root =
            std::env::temp_dir().join(format!("hz-shell-ln-observe-{}", uuid::Uuid::new_v4()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("tgt.txt"), b"x").unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink("tgt.txt", root.join("link.txt")).unwrap();
            let parsed = parse_reduced_shell_fs_mutate_argv(&[
                "ln".into(),
                "-s".into(),
                "tgt.txt".into(),
                "link.txt".into(),
            ])
            .expect("ln -s");
            let (rows, stable) =
                observe_shell_fs_postimages(&root, &root, &parsed).expect("ln -s observe");
            assert!(stable);
            assert_eq!(rows[0]["via"], "shell.ln_s");
            assert_eq!(rows[0]["entryKind"], "symlink");
            assert_eq!(
                classify_shell_argv_side_effect(&[
                    "ln".into(),
                    "-s".into(),
                    "tgt.txt".into(),
                    "link.txt".into()
                ]),
                ShellSideEffectClass::ReducedFs
            );
        }
        fs::write(root.join("a.txt"), b"").unwrap();
        fs::write(root.join("b.txt"), b"").unwrap();
        let multi = parse_reduced_shell_fs_mutate_argv(&[
            "touch".into(),
            "a.txt".into(),
            "b.txt".into(),
        ])
        .expect("multi touch");
        let (rows, stable) =
            observe_shell_fs_postimages(&root, &root, &multi).expect("multi touch observe");
        assert!(stable);
        assert_eq!(rows.as_array().unwrap().len(), 2);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn kernel_delete_rename_result_digest_stable() {
        let empty = crate::canon::sha256_bytes(b"");
        let del = observe_kernel_fs_mutation_result_digest(
            FsMutationResultKind::Delete,
            "gone.txt",
            Some(empty.as_str()),
            None,
        );
        assert!(del.observation_stable);
        let ren = observe_kernel_fs_mutation_result_digest(
            FsMutationResultKind::Rename,
            "dest.txt",
            Some("dig"),
            Some("src.txt"),
        );
        assert!(ren.observation_stable);
        let multi =
            observe_kernel_apply_patch_multi_op_result_digest(2, "a.txt, b.txt", Some("dig"));
        assert!(multi.observation_stable);
    }

    #[test]
    fn preexist_mkdir_p_relative_dirs_reports_existing_components() {
        let root = std::env::temp_dir().join(format!(
            "hz-mkdir-p-preexist-{}",
            uuid::Uuid::new_v4()
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("already")).unwrap();
        let parsed = parse_reduced_shell_fs_mutate_argv(&[
            "mkdir".into(),
            "-p".into(),
            "already/new/leaf".into(),
        ])
        .expect("mkdir -p");
        let existed = preexist_mkdir_p_relative_dirs(&root, &root, &parsed).expect("preexist");
        assert!(
            existed.iter().any(|p| p == "already" || p.ends_with("/already")),
            "expected already: {existed:?}"
        );
        assert!(!existed.iter().any(|p| p.contains("new")), "{existed:?}");
        let _ = fs::remove_dir_all(&root);
    }
}
