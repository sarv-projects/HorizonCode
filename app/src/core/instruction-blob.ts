/**
 * instruction-blob.ts — content-addressed instruction storage & delta computation
 * (adapted from OpenCode v2 `specs/v2/session.md` `instruction_blob` + value deltas).
 *
 * Zero runtime deps. Hashes system / AGENTS / skill / MCP instruction sections with
 * SHA-256 so session event logs record compact `hz.session.instructions.updated`
 * value deltas instead of duplicating full instruction text on every turn, compaction,
 * fork, or workspace move (`hz.session.moved`). This preserves prompt-prefix cache
 * stability and lets replay reconstruct exact instruction state at any sequence number.
 */

import { canonicalJson, sha256Hex } from "./canon";

export type InstructionSectionKind = "system" | "agents" | "skill" | "mcp" | "custom";

export interface InstructionSectionInput {
  /** Stable logical key (e.g. "system:core", "agents:repo", "skill:audit", "mcp:github"). */
  readonly key: string;
  readonly kind: InstructionSectionKind;
  readonly content: string;
}

export interface InstructionBlobRecord {
  readonly digest: string;
  readonly bytes: number;
  readonly content: string;
}

export interface InstructionSectionRef {
  readonly key: string;
  readonly kind: InstructionSectionKind;
  readonly digest: string;
  readonly bytes: number;
}

export interface InstructionSnapshot {
  readonly sections: readonly InstructionSectionRef[];
  /** Aggregate SHA-256 digest over the sorted section list (key, kind, digest). */
  readonly snapshotDigest: string;
}

export interface InstructionDeltaPayload {
  readonly previousSnapshotDigest: string | null;
  readonly snapshotDigest: string;
  readonly added: readonly InstructionSectionRef[];
  readonly updated: readonly {
    readonly key: string;
    readonly kind: InstructionSectionKind;
    readonly previousDigest: string;
    readonly digest: string;
    readonly bytes: number;
  }[];
  readonly removed: readonly string[];
}

export function hashInstructionContent(content: string): string {
  return sha256Hex(content);
}

export function computeSnapshotDigest(sections: readonly InstructionSectionRef[]): string {
  const ordered = [...sections]
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((s) => ({ key: s.key, kind: s.kind, digest: s.digest }));
  return sha256Hex(canonicalJson(ordered));
}

/**
 * In-memory content-addressed store for instruction blobs. Callers can persist
 * newly seen `(digest, content)` pairs alongside the session event log or SQLite
 * without rewriting identical blobs across turns.
 */
export class InstructionBlobStore {
  private readonly blobs = new Map<string, InstructionBlobRecord>();

  put(content: string): { record: InstructionBlobRecord; inserted: boolean } {
    const digest = hashInstructionContent(content);
    const existing = this.blobs.get(digest);
    if (existing !== undefined) {
      return { record: existing, inserted: false };
    }
    const record: InstructionBlobRecord = {
      digest,
      bytes: Buffer.byteLength(content, "utf8"),
      content,
    };
    this.blobs.set(digest, record);
    return { record, inserted: true };
  }

  get(digest: string): InstructionBlobRecord | undefined {
    return this.blobs.get(digest);
  }

  has(digest: string): boolean {
    return this.blobs.has(digest);
  }

  size(): number {
    return this.blobs.size;
  }

  /**
   * Intern all provided sections and produce a canonical, sorted snapshot.
   * Duplicate keys are resolved deterministically by last-entry-wins.
   */
  snapshot(inputs: readonly InstructionSectionInput[]): {
    snapshot: InstructionSnapshot;
    newlyStoredDigests: string[];
  } {
    const deduped = new Map<string, InstructionSectionRef>();
    const newlyStoredDigests: string[] = [];
    for (const input of inputs) {
      const { record, inserted } = this.put(input.content);
      if (inserted) newlyStoredDigests.push(record.digest);
      deduped.set(input.key, {
        key: input.key,
        kind: input.kind,
        digest: record.digest,
        bytes: record.bytes,
      });
    }
    const sections = [...deduped.values()].sort((a, b) =>
      a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
    );
    return {
      snapshot: {
        sections,
        snapshotDigest: computeSnapshotDigest(sections),
      },
      newlyStoredDigests,
    };
  }
}

/**
 * Compute a value delta between two instruction snapshots.
 * Returns `null` when both snapshots have the exact same aggregate digest
 * (zero-noise no-op, keeping prompt prefixes and event logs untouched).
 */
export function computeInstructionDelta(
  previous: InstructionSnapshot | null,
  next: InstructionSnapshot,
): InstructionDeltaPayload | null {
  if (previous !== null && previous.snapshotDigest === next.snapshotDigest) {
    return null;
  }

  const prevByKey = new Map<string, InstructionSectionRef>();
  if (previous !== null) {
    for (const s of previous.sections) prevByKey.set(s.key, s);
  }
  const nextByKey = new Map<string, InstructionSectionRef>();
  for (const s of next.sections) nextByKey.set(s.key, s);

  const added: InstructionSectionRef[] = [];
  const updated: InstructionDeltaPayload["updated"][number][] = [];
  const removed: string[] = [];

  for (const [key, ref] of nextByKey) {
    const old = prevByKey.get(key);
    if (old === undefined) {
      added.push(ref);
    } else if (old.digest !== ref.digest || old.kind !== ref.kind) {
      updated.push({
        key: ref.key,
        kind: ref.kind,
        previousDigest: old.digest,
        digest: ref.digest,
        bytes: ref.bytes,
      });
    }
  }
  for (const key of prevByKey.keys()) {
    if (!nextByKey.has(key)) removed.push(key);
  }

  added.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  updated.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  removed.sort();

  return {
    previousSnapshotDigest: previous ? previous.snapshotDigest : null,
    snapshotDigest: next.snapshotDigest,
    added,
    updated,
    removed,
  };
}
