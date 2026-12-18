/**
 * content-replacement.ts — Frozen spill/replacement decisions for prompt-cache stability.
 *
 * Once a tool result (or message payload) identified by `id` is evaluated for
 * keep-vs-replace (spill/shrink), the decision and exact replacement bytes are
 * frozen forever in `ContentReplacementState`. Subsequent turns and forked
 * sessions (via `cloneContentReplacementState`) replay the identical decision
 * so prompt-cache prefixes never churn even if budgets or caps change later.
 */

import { sha256Hex } from "./canon";
import {
  estimateTokens,
  MAX_RESULT_BYTES,
  MAX_RESULT_TOKENS,
  planToolOutputCap,
} from "./output-budget";

export type FrozenReplacementAction = "keep" | "replace";

export interface FrozenReplacementDecision {
  id: string;
  action: FrozenReplacementAction;
  /** Exact replacement text frozen when action === "replace". */
  replacement?: string;
  /** Original UTF-8 byte length when first evaluated. */
  originalBytes: number;
  /** Resulting UTF-8 byte length sent to the provider. */
  finalBytes: number;
  /** SHA-256 hex digest of the original raw content at decision time. */
  contentHash: string;
  /** Optional spill file path when replaced via spill cap. */
  spillPath?: string;
  /** Optional artifact URI when replaced via spill cap. */
  artifactUri?: string;
  /** Epoch milliseconds when the decision was frozen. */
  decidedAt: number;
}

export interface ContentReplacementState {
  seenIds: Set<string>;
  replacements: Map<string, FrozenReplacementDecision>;
}

export interface ContentReplacementOptions {
  /** Max UTF-8 bytes before replacing/shrinking. Default: MAX_RESULT_BYTES (16 KiB). */
  maxBytes?: number;
  /** Max estimated tokens before replacing/shrinking. Default: MAX_RESULT_TOKENS (4,000). */
  maxTokens?: number;
  /** Optional spill directory forwarded to `planToolOutputCap`. */
  spillDir?: string;
  /** Display path shown in spill markers. */
  displaySpillDir?: string;
  /** Optional blob CAS workspace forwarded to `planToolOutputCap`. */
  blobCasWorkspace?: string;
  /** Optional custom replacement builder overriding `planToolOutputCap`. */
  buildReplacement?: (
    rawContent: string,
    id: string,
  ) => { text: string; spillPath?: string; artifactUri?: string };
  /** Optional clock for deterministic timestamps in tests. */
  now?: () => number;
}

export interface ContentReplacementOutcome {
  id: string;
  /** Model-facing content (frozen on first decision). */
  content: string;
  action: FrozenReplacementAction;
  /** True when an existing frozen decision was replayed without re-evaluating. */
  frozen: boolean;
  decision: FrozenReplacementDecision;
  /** Deferred spill payload offered on first-time replacement, if any. */
  spill?: { file: string; contents: string };
}

export interface SerializedContentReplacementRecord {
  version: 1;
  seenIds: string[];
  replacements: FrozenReplacementDecision[];
}

export function createContentReplacementState(): ContentReplacementState {
  return {
    seenIds: new Set<string>(),
    replacements: new Map<string, FrozenReplacementDecision>(),
  };
}

/**
 * Decide whether to keep or replace/shrink `rawContent` for `id`, freezing the
 * outcome in `state` so every subsequent lookup replays the exact same choice.
 */
export function decideContentReplacement(
  state: ContentReplacementState,
  id: string,
  rawContent: string,
  opts: ContentReplacementOptions = {},
): ContentReplacementOutcome {
  const text = typeof rawContent === "string" ? rawContent : "";

  if (state.seenIds.has(id)) {
    const existing = state.replacements.get(id);
    if (existing !== undefined) {
      return {
        id,
        content: existing.action === "replace" ? (existing.replacement ?? "") : text,
        action: existing.action,
        frozen: true,
        decision: existing,
      };
    }
    const bytes = Buffer.byteLength(text, "utf8");
    const fallbackDecision: FrozenReplacementDecision = {
      id,
      action: "keep",
      originalBytes: bytes,
      finalBytes: bytes,
      contentHash: sha256Hex(text),
      decidedAt: 0,
    };
    state.replacements.set(id, fallbackDecision);
    return {
      id,
      content: text,
      action: "keep",
      frozen: true,
      decision: fallbackDecision,
    };
  }

  const originalBytes = Buffer.byteLength(text, "utf8");
  const contentHash = sha256Hex(text);
  const tokens = estimateTokens(text);
  const maxBytes =
    typeof opts.maxBytes === "number" && Number.isFinite(opts.maxBytes) && opts.maxBytes >= 0
      ? Math.floor(opts.maxBytes)
      : MAX_RESULT_BYTES;
  const maxTokens =
    typeof opts.maxTokens === "number" && Number.isFinite(opts.maxTokens) && opts.maxTokens >= 0
      ? Math.floor(opts.maxTokens)
      : MAX_RESULT_TOKENS;
  const decidedAt = typeof opts.now === "function" ? opts.now() : Date.now();

  if (originalBytes <= maxBytes && tokens <= maxTokens) {
    const decision: FrozenReplacementDecision = {
      id,
      action: "keep",
      originalBytes,
      finalBytes: originalBytes,
      contentHash,
      decidedAt,
    };
    state.seenIds.add(id);
    state.replacements.set(id, decision);
    return {
      id,
      content: text,
      action: "keep",
      frozen: false,
      decision,
    };
  }

  let replacementText: string;
  let spillPath: string | undefined;
  let artifactUri: string | undefined;
  let spill: { file: string; contents: string } | undefined;

  if (typeof opts.buildReplacement === "function") {
    const built = opts.buildReplacement(text, id);
    replacementText = built.text;
    spillPath = built.spillPath;
    artifactUri = built.artifactUri;
  } else {
    const plan = planToolOutputCap(text, {
      maxBytes,
      maxTokens,
      spillDir: opts.spillDir,
      displaySpillDir: opts.displaySpillDir,
      blobCasWorkspace: opts.blobCasWorkspace,
    });
    replacementText = plan.text;
    spillPath = plan.truncated?.spillPath;
    artifactUri = plan.truncated?.artifactUri;
    spill = plan.spill;
  }

  const decision: FrozenReplacementDecision = {
    id,
    action: "replace",
    replacement: replacementText,
    originalBytes,
    finalBytes: Buffer.byteLength(replacementText, "utf8"),
    contentHash,
    ...(spillPath !== undefined ? { spillPath } : {}),
    ...(artifactUri !== undefined ? { artifactUri } : {}),
    decidedAt,
  };

  state.seenIds.add(id);
  state.replacements.set(id, decision);

  return {
    id,
    content: replacementText,
    action: "replace",
    frozen: false,
    decision,
    ...(spill !== undefined ? { spill } : {}),
  };
}

/**
 * Serialize `ContentReplacementState` into a plain JSON-safe record for
 * session persistence or journal snapshots.
 */
export function serializeContentReplacementRecord(
  state: ContentReplacementState,
): SerializedContentReplacementRecord {
  const seenIds = [...state.seenIds];
  const replacements: FrozenReplacementDecision[] = [];
  for (const decision of state.replacements.values()) {
    replacements.push({ ...decision });
  }
  return {
    version: 1,
    seenIds,
    replacements,
  };
}

function isFrozenDecision(value: unknown): value is FrozenReplacementDecision {
  if (value === null || typeof value !== "object") return false;
  const rec = value as Partial<FrozenReplacementDecision>;
  return (
    typeof rec.id === "string" &&
    rec.id !== "" &&
    (rec.action === "keep" || rec.action === "replace") &&
    typeof rec.originalBytes === "number" &&
    typeof rec.finalBytes === "number"
  );
}

function isSerializedRecord(value: unknown): value is SerializedContentReplacementRecord {
  if (value === null || typeof value !== "object") return false;
  const rec = value as Partial<SerializedContentReplacementRecord>;
  return Array.isArray(rec.seenIds) || Array.isArray(rec.replacements);
}

/**
 * Restore a `ContentReplacementState` from one serialized record, an array of
 * serialized records, or an array of `FrozenReplacementDecision` entries.
 * First-seen decisions win when merging multiple records so frozen choices
 * remain immutable across replay.
 */
export function restoreContentReplacementState(
  records:
    | SerializedContentReplacementRecord
    | readonly SerializedContentReplacementRecord[]
    | readonly FrozenReplacementDecision[]
    | null
    | undefined,
): ContentReplacementState {
  const state = createContentReplacementState();
  if (records === null || records === undefined) return state;

  const list = Array.isArray(records) ? records : [records];
  for (const entry of list) {
    if (isFrozenDecision(entry)) {
      state.seenIds.add(entry.id);
      if (!state.replacements.has(entry.id)) {
        state.replacements.set(entry.id, { ...entry });
      }
      continue;
    }
    if (isSerializedRecord(entry)) {
      if (Array.isArray(entry.seenIds)) {
        for (const id of entry.seenIds) {
          if (typeof id === "string" && id !== "") state.seenIds.add(id);
        }
      }
      if (Array.isArray(entry.replacements)) {
        for (const decision of entry.replacements) {
          if (!isFrozenDecision(decision)) continue;
          state.seenIds.add(decision.id);
          if (!state.replacements.has(decision.id)) {
            state.replacements.set(decision.id, { ...decision });
          }
        }
      }
    }
  }

  return state;
}

/**
 * Deep-clone `ContentReplacementState` for cache-sharing forks so the fork
 * inherits all prior frozen decisions while new decisions stay isolated.
 */
export function cloneContentReplacementState(
  state: ContentReplacementState,
): ContentReplacementState {
  const seenIds = new Set<string>(state.seenIds);
  const replacements = new Map<string, FrozenReplacementDecision>();
  for (const [id, decision] of state.replacements.entries()) {
    replacements.set(id, { ...decision });
  }
  return { seenIds, replacements };
}
