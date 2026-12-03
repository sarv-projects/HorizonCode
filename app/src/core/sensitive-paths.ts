/**
 * sensitive-paths.ts — canonical sensitive path tables for TS Core.
 *
 * Consolidates the execution-bearing / deferred-code-execution workspace path
 * lists used by `permission-mode.ts` (accept-edits auto-approval exclusions)
 * and `kernel.ts` (LocalKernel mirror of `kernel/src/guard.rs::is_sensitive_write`).
 */

/**
 * Directory names (at ANY depth) that accept-edits never auto-answers:
 * repository and harness state, and CI/hook directories whose files run later
 * without a shell ask.
 */
export const SENSITIVE_DIRS: readonly string[] = [
  ".git",
  ".hz",
  ".hzcode",
  ".github",
  ".gitlab",
  ".husky",
  ".circleci",
  ".devcontainer",
  ".vscode",
  ".cargo",
];

/**
 * Execution-bearing file names (lowercased) shared by both permission-mode
 * exclusions and the LocalKernel fallback mirror of Rust `is_sensitive_write`.
 */
export const SHARED_SENSITIVE_FILES: readonly string[] = [
  "package.json",
  ".npmrc",
  ".bashrc",
  ".bash_profile",
  ".profile",
  ".zshrc",
  ".zshenv",
  ".zprofile",
  ".gitlab-ci.yml",
  ".gitmodules",
  "makefile",
  "gnumakefile",
  "dockerfile",
  "docker-compose.yml",
  "docker-compose.yaml",
  "build.rs",
  "pyproject.toml",
  ".env",
];

/**
 * Full file-name list (any depth, case-insensitive) for `permission-mode.ts`:
 * manifests with scripts, shell startup files, env loaders, CI/hook configs,
 * and build/toolchain files.
 */
export const SENSITIVE_FILES: readonly string[] = [
  ...SHARED_SENSITIVE_FILES,
  ".envrc",
  ".yarnrc",
  ".yarnrc.yml",
  "bunfig.toml",
  ".bash_login",
  ".bash_logout",
  ".zlogin",
  ".cshrc",
  ".kshrc",
  "config.fish",
  ".gitattributes",
  "jenkinsfile",
  "compose.yml",
  "compose.yaml",
  "lefthook.yml",
  ".pre-commit-config.yaml",
  "azure-pipelines.yml",
  "bitbucket-pipelines.yml",
  "setup.py",
  "conftest.py",
  "justfile",
  "taskfile.yml",
  "build.gradle",
  "pom.xml",
  // Ruling 66(c): toolchain/build files that execute code or pick the binary run later.
  "rust-toolchain.toml",
  "rust-toolchain",
  ".tool-versions",
  "tox.ini",
  "noxfile.py",
  "rakefile",
  "rakefile.rb",
  "gemfile",
];

/**
 * Mirror of `kernel/src/guard.rs::is_sensitive_write` file names for the
 * LocalKernel fallback. Keep in step with Rust `guard.rs`.
 */
export const KERNEL_SENSITIVE_FILES: readonly string[] = [
  ...SHARED_SENSITIVE_FILES,
  "package-lock.json",
  "bun.lock",
  "bun.lockb",
  "pnpm-lock.yaml",
  "yarn.lock",
  "cargo.toml",
  "cargo.lock",
  ".pypirc",
  ".netrc",
  ".gitconfig",
];

const SENSITIVE_DIR_SET = new Set<string>(SENSITIVE_DIRS);
const SENSITIVE_FILE_SET = new Set<string>(SENSITIVE_FILES);
const KERNEL_SENSITIVE_FILE_SET = new Set<string>(KERNEL_SENSITIVE_FILES);

/**
 * Relative-path sensitivity check for `permission-mode.ts` (`accept-edits`).
 * Lowercased throughout so `.GIT/hooks` matches `.git/hooks` on case-insensitive FS.
 */
export function isSensitiveRel(rel: string): boolean {
  const parts = rel.split(/[\\/]+/).filter((s) => s !== "").map((s) => s.toLowerCase());
  const base = parts[parts.length - 1] ?? "";
  if (parts.some((seg) => SENSITIVE_DIR_SET.has(seg))) return true;
  return SENSITIVE_FILE_SET.has(base) || base.startsWith(".env.");
}

/**
 * Resolved-path sensitivity check mirroring `kernel/src/guard.rs::is_sensitive_write`
 * for LocalKernel fallback.
 */
export function isSensitiveKernelPath(resolvedPath: string): boolean {
  const parts = resolvedPath
    .replace(/\\/g, "/")
    .split("/")
    .filter((part) => part !== "")
    .map((part) => part.toLowerCase());
  const base = parts[parts.length - 1] ?? "";
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i] === ".husky" && i + 1 < parts.length) return true;
    if (parts[i] === ".vscode" && parts[i + 1] === "tasks.json" && i + 2 === parts.length) return true;
    if (parts[i] !== ".git") continue;
    if (parts[i + 1] === "hooks") return true;
    if (parts[i + 1] === "config" && i + 2 === parts.length) return true;
  }
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (base === "dockerfile" || base.startsWith("dockerfile.")) return true;
  if (KERNEL_SENSITIVE_FILE_SET.has(base)) return true;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (parts[i] === ".github" && parts[i + 1] === "workflows") return true;
  }
  return false;
}
