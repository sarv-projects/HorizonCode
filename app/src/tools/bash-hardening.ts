/**
 * bash-hardening.ts — CRITICAL_BASH_PATTERNS detector, O(N*M) linear `*`/`?`
 * glob matcher (ReDoS-proof), and PauseableDeadline so approval waits do not
 * consume command execution timeout budgets (Passes 23 & 43).
 */

export interface CriticalBashMatch {
  id: string;
  reason: string;
}

const CRITICAL_RULES: ReadonlyArray<{ id: string; re: RegExp; reason: string }> = [
  {
    id: "rm-root",
    re: /\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*\s+|--recursive\s+)*(?:-[a-zA-Z]*f[a-zA-Z]*\s+|--force\s+)*\/(?:\s|$|\*)/,
    reason: "recursive deletion targeting filesystem root /",
  },
  {
    id: "fork-bomb",
    re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    reason: "shell fork bomb pattern",
  },
  {
    id: "mkfs-disk",
    re: /\bmkfs(?:\.[a-z0-9]+)?\s+/i,
    reason: "filesystem format command (mkfs)",
  },
  {
    id: "dd-raw-device",
    re: /\bdd\b[^\n]*\bof=\/dev\/(?:sd[a-z]|nvme\d+n\d+|hd[a-z]|vd[a-z]|disk\d+)/i,
    reason: "raw block-device write via dd",
  },
  {
    id: "pipe-to-shell",
    re: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sudo\s+)?(?:ba|z|da|a)?sh\b/i,
    reason: "remote script piped directly to shell",
  },
  {
    id: "force-push-default-branch",
    re: /\bgit\s+push\b[^\n]*(?:--force|-f\b|--force-with-lease)[^\n]*\b(?:main|master)\b/i,
    reason: "force-push targeting main/master branch",
  },
];

/** Check a shell command against high-blast-radius destructive patterns. */
export function matchCriticalBashPattern(command: string): CriticalBashMatch | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  for (const rule of CRITICAL_RULES) {
    if (rule.re.test(trimmed)) {
      return { id: rule.id, reason: rule.reason };
    }
  }
  return null;
}

/**
 * Linear-time (O(N*M) worst-case, zero regex backtracking) glob matcher
 * supporting `*` (any sequence) and `?` (single char).
 */
export function linearGlobMatch(pattern: string, text: string): boolean {
  let pi = 0;
  let ti = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (ti < text.length) {
    if (pi < pattern.length && (pattern[pi] === "?" || pattern[pi] === text[ti])) {
      pi += 1;
      ti += 1;
    } else if (pi < pattern.length && pattern[pi] === "*") {
      starIdx = pi;
      matchIdx = ti;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      ti = matchIdx;
    } else {
      return false;
    }
  }

  while (pi < pattern.length && pattern[pi] === "*") {
    pi += 1;
  }
  return pi === pattern.length;
}

/**
 * Pauseable deadline clock so time spent waiting on interactive user approval
 * does not eat into a command's execution timeout budget.
 */
export class PauseableDeadline {
  private readonly budgetMs: number;
  private readonly now: () => number;
  private elapsedMs = 0;
  private runningSince: number | null;

  constructor(budgetMs: number, now: () => number = () => Date.now()) {
    this.budgetMs = Math.max(0, budgetMs);
    this.now = now;
    this.runningSince = this.now();
  }

  pause(): void {
    if (this.runningSince === null) return;
    this.elapsedMs += Math.max(0, this.now() - this.runningSince);
    this.runningSince = null;
  }

  resume(): void {
    if (this.runningSince !== null) return;
    this.runningSince = this.now();
  }

  isPaused(): boolean {
    return this.runningSince === null;
  }

  elapsed(): number {
    if (this.runningSince === null) return this.elapsedMs;
    return this.elapsedMs + Math.max(0, this.now() - this.runningSince);
  }

  remainingMs(): number {
    return Math.max(0, this.budgetMs - this.elapsed());
  }

  expired(): boolean {
    return this.elapsed() >= this.budgetMs;
  }
}
