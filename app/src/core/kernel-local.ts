/**
 * kernel-local.ts — LocalKernel: the in-process TypeScript fallback kernel.
 * Serves as the auditable parity target alongside the Rust kernel binary.
 */

import { spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { mkdir, open, readFile, rename, writeFile, type FileHandle } from "node:fs/promises";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type {
  EventEnvelope,
  EventSeed,
  GuardAction,
  GuardDecision,
  GuardKind,
  Lease,
  PolicyRule,
  PolicyScope,
  Receipt,
  ReceiptInput,
} from "../contracts";
import {
  DEFAULT_POLICY,
  HUMAN_APPROVAL_PRINCIPAL,
  POLICY_ALLOW_PRINCIPAL,
  hashEnvelope,
  newId,
  nowIso,
} from "../contracts";
import { canonicalJson, sha256Hex } from "./canon";
import {
  observeCapturedShellStreamDigest,
  observeKernelApplyPatchMultiOpResultDigest,
  observeKernelFsMutationResultDigest,
  shellExecResultDigestStable,
} from "./effect-evidence";
import { deleteFileInSandbox } from "./effect-host-atomic-delete";
import { renameFileInSandbox } from "./effect-host-atomic-rename";
import { writeBytesAtomicInSandbox } from "./effect-host-atomic-write";
import { renderKernelFsEditReplacement, resolveKernelFsEditOldString } from "./effect-host-edit-repair";
import { withEffectR170BunMutationFenceForStateFile } from "./effect-r170-bun-mutation-fence";
import { withFileLock } from "./file-lock";
import { applyGuardG1Wire } from "./guard-g1-wire";
import { assertHumanCryptoSigForMint } from "./human-approval-principal-honesty";
import { assertHumanApprovalPathAttestationForMint } from "./human-approval-principal-strict";
import {
  BOUND_LEASE_MS,
  KNOWN_GUARD_KINDS,
  findActiveSessionGrant,
  isMemoryManifestWrite,
  isSensitiveWriteTarget,
  leaseActive,
  leaseVisibleTo,
  loadPolicy,
  patternMatches,
  protectedPathRefusal,
  resolvedInside,
  ruleMatches,
  unknownKindRefusal,
  workspaceFromKernelStateDir,
  type LeaseMintOpts,
  type OwnedLease,
} from "./kernel-policy";
import {
  acceptLegacyAnchorsForStateDir,
  anchorKeyForStateDir,
  appendChain,
  errorMessage,
  eventPreimageOf,
  fileStamp,
  isFileGone,
  privateDir,
  privateFile,
  receiptPreimageOf,
  rereadCapturedStream,
  safeUnlink,
  sanitizeStream,
  streamNameRefusal,
  type ChainHead,
} from "./kernel-receipts";
import {
  loadReceiptIssuerKeyFromStateDirSync,
  verifyParentReceiptIssuerStamps,
  verifyReceiptIssuerStamp,
} from "./receipt-issuer-verify";
import { assessPostimageObservation, observePostimageDigest } from "./receipt-postimage";
import { createReceiptForHash, hashReceiptVersioned } from "./receipt-schema";

export interface ReconcileBarrierStatus {
  blocked: boolean;
  unresolvedCount: number;
  unresolvedIds: string[];
  reason?: string;
}

export class LocalKernel {
  readonly stateDir: string;
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly tails = new Map<
    string,
    { seq: number; hash: string; record: Record<string, unknown>; stamp: string | undefined }
  >();
  private readonly leases = new Map<string, Lease>();
  /**
   * Session grants: the ruling-32 shape of "always". A grant allows nothing by
   * itself — a matching check mints a fresh one-use lease for its exact action
   * (never stored, see mintBoundLease). Kept apart from the lease table so a
   * grant is never consumed like a token.
   */
  private readonly grants = new Map<string, Lease>();
  private readonly anchorKey: Buffer | undefined;
  private readonly acceptLegacy: boolean;
  /** An explicit policy injection (tests); absence means "read policy.json". */
  private readonly policyOverride?: PolicyRule[];
  /** Last observed policy content digest (sha256 of canonical JSON rules). */
  private policyDigest: string | undefined;
  private pendingPolicyRevision:
    | { previousRevision: string; newRevision: string; digest: string }
    | undefined;

  constructor(opts: { stateDir: string; policy?: PolicyRule[] }) {
    this.stateDir = opts.stateDir;
    this.policyOverride = opts.policy;
    // Fail fast: a policy that cannot be served refuses construction (the Rust
    // kernel refuses to start). Every check then re-reads the file, so an edit
    // — or a hardlinked policy — is noticed without a restart, exactly as the
    // Rust guard reloads per check (see currentPolicy).
    if (this.policyOverride === undefined) loadPolicy(opts.stateDir);
    this.samplePolicyRevision();
    this.anchorKey = anchorKeyForStateDir(opts.stateDir);
    this.acceptLegacy = acceptLegacyAnchorsForStateDir(opts.stateDir);
  }

  /**
   * Re-read policy and record a digest change for `hz.policy.revision.changed`
   * (ruling 447). Safe to call on every guard.check (trusted or local).
   */
  samplePolicyRevision(): void {
    try {
      const rules =
        this.policyOverride !== undefined ? this.policyOverride : loadPolicy(this.stateDir);
      this.notePolicyDigest(sha256Hex(canonicalJson(rules)));
    } catch {
      // Malformed policy is refused at check; sampling must not widen that path.
    }
  }

  private notePolicyDigest(digest: string): void {
    if (this.policyDigest !== undefined && this.policyDigest !== digest) {
      this.pendingPolicyRevision = {
        previousRevision: this.policyDigest,
        newRevision: digest,
        digest,
      };
    }
    this.policyDigest = digest;
  }

  /** Consume one pending policy revision observation (or undefined). */
  drainPolicyRevisionChange():
    | { previousRevision: string; newRevision: string; digest: string }
    | undefined {
    const pending = this.pendingPolicyRevision;
    this.pendingPolicyRevision = undefined;
    return pending;
  }

  /**
   * The policy this decision is made under. Re-read per check (Rust's guard
   * reloads policy.json on every check): a mid-session tightening or relaxing
   * applies to the very next decision, with no staleness window. The file is a
   * few hundred bytes and guard checks are human-scale, so no cache is worth
   * the window it would open.
   */
  private currentPolicy(): PolicyRule[] {
    if (this.policyOverride !== undefined) {
      this.notePolicyDigest(sha256Hex(canonicalJson(this.policyOverride)));
      return this.policyOverride;
    }
    const rules = loadPolicy(this.stateDir);
    this.notePolicyDigest(sha256Hex(canonicalJson(rules)));
    return rules;
  }

  /** Serialize writers per target file so seq/prevHash can never interleave. */
  private withLock<T>(targetPath: string, fn: () => Promise<T>): Promise<T> {
    // A-21: align lockfile path with Rust `LockFile::acquire` (`<targetPath>.lock`
    // alongside the stream/receipt file) so an untrusted TS fallback process and
    // a live Rust kernel contend on the exact same lockfile.
    const lockPath = `${targetPath}.lock`;
    const previous = this.locks.get(lockPath) ?? Promise.resolve();
    // In-process queue first, then the cross-process lock (file-lock.ts) so a second
    // hzcode process cannot interleave a seq/prevHash read-modify-append.
    const locked = () => withFileLock(lockPath, fn);
    const run = previous.then(locked, locked);
    const settled: Promise<unknown> = run.then(
      () => undefined,
      () => undefined,
    );
    settled.then(() => {
      if (this.locks.get(lockPath) === settled) this.locks.delete(lockPath);
    });
    this.locks.set(lockPath, settled);
    return run;
  }

  private eventsDir(): string {
    return path.join(this.stateDir, "events");
  }

  private streamPath(stream: string): string {
    // The Rust kernel refuses a traversing or empty stream name; sanitizing it
    // here would write a chain the kernel would have rejected (a workspace
    // toggling transports would then disagree about what exists).
    const refusal = streamNameRefusal(stream);
    if (refusal !== undefined) throw new Error(refusal);
    return path.join(this.eventsDir(), sanitizeStream(stream) + ".jsonl");
  }

  private receiptsPath(): string {
    return path.join(this.stateDir, "receipts.jsonl");
  }

  /**
   * Bounded chunked JSONL line reader: reads in 64 KiB chunks via `FileHandle`
   * and closes the descriptor in `finally` as soon as the caller stops iterating
   * (e.g., once `limit` records have been collected), avoiding full-file reads.
   */
  private async *readLinesChunked(file: string, chunkSize = 64 * 1024): AsyncGenerator<string> {
    let fh: FileHandle;
    try {
      fh = await open(file, "r");
    } catch (err) {
      // A genuinely absent file is an empty chain. Any other read failure
      // (EACCES, EIO, EISDIR) is unreadable material: refuse — treating it as
      // empty would append a colliding seq 1 onto an existing chain.
      if (isFileGone(err)) return;
      throw new Error(`cannot read ${file}: ${errorMessage(err)}`);
    }
    try {
      const buf = Buffer.allocUnsafe(chunkSize);
      const decoder = new StringDecoder("utf8");
      let carry = "";
      for (;;) {
        const { bytesRead } = await fh.read(buf, 0, chunkSize, null);
        if (bytesRead === 0) break;
        const chunk = decoder.write(buf.subarray(0, bytesRead));
        let start = 0;
        let nl = chunk.indexOf("\n", start);
        while (nl !== -1) {
          yield carry + chunk.slice(start, nl);
          carry = "";
          start = nl + 1;
          nl = chunk.indexOf("\n", start);
        }
        carry += chunk.slice(start);
      }
      const tail = carry + decoder.end();
      if (tail.length > 0) {
        yield tail;
      }
    } finally {
      await fh.close();
    }
  }

  private async lines(file: string): Promise<string[]> {
    const out: string[] = [];
    for await (const line of this.readLinesChunked(file)) {
      out.push(line);
    }
    return out;
  }

  private headPath(file: string): string {
    return `${file}.head`;
  }

  /**
   * The integrity anchor written beside every chain file: seq and hash of the
   * last record. `verify` compares the chain against it, so tail truncation
   * (deleting whole trailing records) can no longer pass silently.
   * P0-3/1079: Bun R170 fence when the chain path maps under a workspace
   * (parity with sync writeJsonlHeadSync **1044**; appendChain already fenced).
   */
  private async writeHead(file: string, seq: number, hash: string): Promise<void> {
    await withEffectR170BunMutationFenceForStateFile(file, async () => {
      const tmp = `${file}.head.tmp`;
      await writeFile(tmp, canonicalJson({ hash, seq }) + "\n", "utf8");
      await privateFile(tmp);
      await rename(tmp, this.headPath(file));
      await privateFile(this.headPath(file));
    });
  }

  /** The anchor of `file`, "corrupt" when present but unreadable, undefined when absent. */
  private async readHead(file: string): Promise<ChainHead | undefined> {
    let text: string;
    try {
      text = await readFile(this.headPath(file), "utf8");
    } catch (err) {
      // Only a genuine ENOENT means "no anchor" (a chain written before anchors
      // existed). An anchor that exists but cannot be read is a refusal: the
      // anchor may be exactly what truncation detection depends on.
      if (isFileGone(err)) return undefined;
      throw new Error(`cannot read ${this.headPath(file)}: ${errorMessage(err)}`);
    }
    try {
      const parsed = JSON.parse(text.trim()) as { seq?: unknown; hash?: unknown };
      if (parsed !== null && typeof parsed === "object" && typeof parsed.seq === "number" && typeof parsed.hash === "string") {
        return { seq: parsed.seq, hash: parsed.hash };
      }
    } catch {
      /* a corrupt anchor is a finding, not an absence */
    }
    return "corrupt";
  }

  /**
   * Refuse to extend a chain whose tail disagrees with its anchor: appending
   * onto a truncated or rewritten tail would silently bless the edit. Mirrors
   * eventlog.rs::ensure_anchor_matches (keyed anchors included).
   */
  private async ensureAnchorAligned(
    file: string,
    kind: "event" | "receipt",
    tail: { seq: number; hash: string } | undefined,
  ): Promise<void> {
    const head = await this.readHead(file);
    const tailSeq = tail?.seq ?? 0;
    if (head === undefined) {
      if (this.anchorKey !== undefined && tailSeq > 0) {
        throw new Error(this.legacyRefusal(`chain ${file} has ${tailSeq} record(s) but no anchor`));
      }
      return; // legacy file without an anchor (unkeyed mode)
    }
    if (head === "corrupt") throw new Error(`chain anchor for ${file} is unreadable; refusing to append`);
    if (head.seq === tailSeq) {
      if (tailSeq === 0 || tail === undefined) return;
      if (this.anchorKey !== undefined) {
        if (this.anchorDigest(kind, tail) === head.hash) return;
        if (tail.hash === head.hash) {
          // an unkeyed anchor over an intact tail: legacy shape
          if (this.acceptLegacy) return;
          throw new Error(this.legacyRefusal(`chain ${file} is anchored with an unkeyed anchor`));
        }
      } else if (tail.hash === head.hash) {
        return;
      }
    }
    throw new Error(
      `chain tail (seq ${tailSeq}) disagrees with its anchor (seq ${head.seq}) for ${file}; refusing to append`,
    );
  }

  /** The typed refusal for a legacy anchor while HZ_ANCHOR_KEY is configured. */
  private legacyRefusal(detail: string): string {
    return `HZ_PRECONDITION_FAILED: legacy (unkeyed) anchor: ${detail} — HZ_ANCHOR_KEY is configured; set HZ_ACCEPT_LEGACY_ANCHORS=1 to accept it`;
  }

  /**
   * The digest an anchor stores for one record: plain sha256 of the canonical
   * preimage when unkeyed (equal to the record hash), HMAC-SHA256(key, preimage)
   * when keyed. Mirrors eventlog.rs::anchor_digest byte-for-byte.
   */
  private anchorDigest(kind: "event" | "receipt", record: unknown): string {
    const preimage = kind === "event" ? eventPreimageOf(record) : receiptPreimageOf(record);
    const canonical = canonicalJson(preimage);
    if (this.anchorKey === undefined) return sha256Hex(canonical);
    return createHmac("sha256", this.anchorKey).update(canonical, "utf8").digest("hex");
  }

  /**
   * Compare a completed, internally consistent walk of `count` records against
   * the chain's `.head` anchor. Returns the seq to report as broken, or a typed
   * refusal when HZ_ANCHOR_KEY is configured and the anchor is legacy (unkeyed
   * or absent). Mirrors eventlog.rs::anchor_check.
   */
  private checkAnchor(
    head: ChainHead | undefined,
    count: number,
    last: { hash: string; record: Record<string, unknown> } | undefined,
    kind: "event" | "receipt",
    label: string,
  ): { brokenAt?: number; refusal?: string } {
    if (head === undefined) {
      // Unkeyed: an absent anchor is a legacy chain. Keyed: a non-empty chain
      // without its anchor has lost exactly what the key protects.
      if (this.anchorKey !== undefined && count > 0) {
        return { refusal: this.legacyRefusal(`chain ${label} has ${count} record(s) but no anchor`) };
      }
      return {};
    }
    if (head === "corrupt") return { brokenAt: count + 1 };
    if (head.seq > count) return { brokenAt: count + 1 }; // records were removed from the tail
    if (head.seq < count) return { brokenAt: head.seq + 1 }; // records exist the anchor never saw
    if (count === 0) return {};
    if (last === undefined) return { brokenAt: count };
    if (this.anchorKey !== undefined) {
      if (this.anchorDigest(kind, last.record) === head.hash) return {};
      if (last.hash === head.hash) {
        if (this.acceptLegacy) return {};
        return { refusal: this.legacyRefusal(`chain ${label} is anchored with an unkeyed anchor`) };
      }
      return { brokenAt: count };
    }
    if (head.hash !== last.hash) return { brokenAt: count }; // the tail record was rewritten
    return {};
  }

  /**
   * A-25: Fail closed on corrupt JSONL lines (matching Rust `EventLog::read`)
   * and stop reading/parsing early once `limit` matching events have been collected.
   */
  private async readEnvelopes(
    stream: string,
    opts?: { fromSeq?: number; limit?: number },
  ): Promise<EventEnvelope[]> {
    const file = this.streamPath(stream);
    const start =
      opts?.fromSeq !== undefined && Number.isFinite(opts.fromSeq) && opts.fromSeq > 1
        ? Math.floor(opts.fromSeq)
        : 1;
    const hasLimit =
      typeof opts?.limit === "number" && Number.isFinite(opts.limit) && opts.limit >= 0;
    const cap = hasLimit ? Math.floor(opts!.limit!) : undefined;
    if (cap === 0) return [];
    const out: EventEnvelope[] = [];
    let lineIndex = 0;
    for await (const line of this.readLinesChunked(file)) {
      lineIndex += 1;
      const text = line.trim();
      if (text === "") continue;
      let ev: EventEnvelope;
      try {
        ev = JSON.parse(text) as EventEnvelope;
      } catch (err) {
        throw new Error(
          `HZ_PRECONDITION_FAILED: event stream ${stream} is corrupt at line ${lineIndex} (${errorMessage(err)}); refusing to skip it`,
        );
      }
      if (ev === null || typeof ev !== "object" || typeof ev.seq !== "number") {
        throw new Error(
          `HZ_PRECONDITION_FAILED: event stream ${stream} is corrupt at line ${lineIndex} (invalid event envelope); refusing to skip it`,
        );
      }
      if (typeof ev.stream === "string" && ev.stream !== stream) {
        throw new Error(
          `HZ_PRECONDITION_FAILED: event stream ${stream} contains mismatched stream ${JSON.stringify(ev.stream)} at line ${lineIndex}`,
        );
      }
      if (ev.seq < start) continue;
      out.push(ev);
      if (cap !== undefined && out.length >= cap) break;
    }
    return out;
  }

  /**
   * A-25: Fail closed on corrupt JSONL lines (matching `readEvents`) and support
   * bounded chunked reading when `limit` is provided.
   */
  async readReceipts(opts?: { fromSeq?: number; limit?: number }): Promise<Receipt[]> {
    const file = this.receiptsPath();
    const start =
      opts?.fromSeq !== undefined && Number.isFinite(opts.fromSeq) && opts.fromSeq > 1
        ? Math.floor(opts.fromSeq)
        : 1;
    const hasLimit =
      typeof opts?.limit === "number" && Number.isFinite(opts.limit) && opts.limit >= 0;
    const cap = hasLimit ? Math.floor(opts!.limit!) : undefined;
    if (cap === 0) return [];
    const out: Receipt[] = [];
    let lineIndex = 0;
    for await (const line of this.readLinesChunked(file)) {
      lineIndex += 1;
      const text = line.trim();
      if (text === "") continue;
      let receipt: Receipt;
      try {
        receipt = JSON.parse(text) as Receipt;
      } catch (err) {
        throw new Error(
          `HZ_PRECONDITION_FAILED: receipt log ${file} is corrupt at line ${lineIndex} (${errorMessage(err)}); refusing to skip it`,
        );
      }
      if (receipt === null || typeof receipt !== "object" || typeof receipt.seq !== "number") {
        throw new Error(
          `HZ_PRECONDITION_FAILED: receipt log ${file} is corrupt at line ${lineIndex} (invalid receipt record); refusing to skip it`,
        );
      }
      if (receipt.seq < start) continue;
      out.push(receipt);
      if (cap !== undefined && out.length >= cap) break;
    }
    return out;
  }

  /**
   * (seq, hash) of a log's last record, cached only while the file on disk is the
   * one this instance wrote last. A second process sharing the state dir (two
   * windows on one workspace, or a kernel that was restarted) must never let the
   * fallback reuse a stale tail and write a colliding seq.
   */
  private async tailOf<T extends { seq: number; hash: string }>(
    key: string,
    file: string,
    read: () => Promise<T[]>,
  ): Promise<T | undefined> {
    const stamp = fileStamp(file);
    const cached = this.tails.get(key);
    if (cached !== undefined && cached.stamp === stamp) return cached.record as unknown as T;
    if (cached !== undefined) this.tails.delete(key);
    const items = await read();
    const last = items.length > 0 ? items[items.length - 1] : undefined;
    if (!last) return undefined;
    this.tails.set(key, {
      seq: last.seq,
      hash: last.hash,
      record: last as unknown as Record<string, unknown>,
      stamp: fileStamp(file),
    });
    return last;
  }

  async ping(): Promise<{ version: string }> {
    return { version: "local-ts-0.1" };
  }

  async appendEvent(stream: string, seed: EventSeed): Promise<EventEnvelope> {
    const file = this.streamPath(stream);
    return this.withLock(file, async () => {
      await mkdir(this.eventsDir(), { recursive: true });
      await privateDir(this.stateDir);
      await privateDir(this.eventsDir());
      const tail = await this.tailOf(`events:${stream}`, file, () => this.readEnvelopes(stream));
      await this.ensureAnchorAligned(file, "event", tail);
      const base: Omit<EventEnvelope, "hash"> = {
        id: seed?.id || newId(),
        seq: (tail?.seq ?? 0) + 1,
        ts: seed?.ts || nowIso(),
        stream,
        type: seed?.type ?? "event",
        actor: seed?.actor ?? { kind: "system", id: "hzcode" },
        payload: seed?.payload ?? null,
        prevHash: tail ? tail.hash : null,
      };
      const envelope: EventEnvelope = { ...base, hash: hashEnvelope(base) };
      await appendChain(file, canonicalJson(envelope) + "\n");
      await privateFile(file);
      await this.writeHead(file, envelope.seq, this.anchorDigest("event", envelope));
      this.tails.set(`events:${stream}`, {
        seq: envelope.seq,
        hash: envelope.hash,
        record: envelope as unknown as Record<string, unknown>,
        stamp: fileStamp(file),
      });
      return envelope;
    });
  }

  async readEvents(stream: string, fromSeq = 1, limit?: number): Promise<EventEnvelope[]> {
    return this.readEnvelopes(stream, { fromSeq, limit });
  }

  async verifyEventChain(stream: string): Promise<{ ok: boolean; count: number; brokenAt?: number }> {
    const file = this.streamPath(stream);
    let count = 0;
    let prevHash: string | null = null;
    let lastRecord: { hash: string; record: Record<string, unknown> } | undefined;
    for (const line of await this.lines(file)) {
      const text = line.trim();
      if (text === "") continue;
      const expected = count + 1;
      let ev: EventEnvelope;
      try {
        ev = JSON.parse(text) as EventEnvelope;
      } catch {
        return { ok: false, count, brokenAt: expected };
      }
      if (ev === null || typeof ev !== "object" || typeof ev.seq !== "number" || typeof ev.hash !== "string") {
        return { ok: false, count, brokenAt: expected };
      }
      if (ev.seq !== expected) return { ok: false, count, brokenAt: ev.seq > 0 ? ev.seq : expected };
      if (ev.prevHash !== prevHash) return { ok: false, count, brokenAt: ev.seq };
      const { hash, ...rest } = ev;
      if (hashEnvelope(rest) !== hash) return { ok: false, count, brokenAt: ev.seq };
      prevHash = hash;
      lastRecord = { hash, record: ev as unknown as Record<string, unknown> };
      count = expected;
    }
    const check = this.checkAnchor(await this.readHead(file), count, lastRecord, "event", file);
    if (check.refusal !== undefined) throw new Error(check.refusal);
    if (check.brokenAt !== undefined) return { ok: false, count, brokenAt: check.brokenAt };
    return { ok: true, count };
  }

  async issueReceipt(input: ReceiptInput): Promise<Receipt> {
    const file = this.receiptsPath();
    return this.withLock(file, async () => {
      await mkdir(this.stateDir, { recursive: true });
      await privateDir(this.stateDir);
      const tail = await this.tailOf("receipts", file, () => this.readReceipts());
      await this.ensureAnchorAligned(file, "receipt", tail);
      const base: Omit<Receipt, "hash"> = {
        id: newId(),
        seq: (tail?.seq ?? 0) + 1,
        ts: nowIso(),
        action: input?.action ?? "tool.execute",
        tool: input?.tool ?? "unknown",
        argsDigest: input?.argsDigest ?? "",
        resultDigest: input?.resultDigest ?? "",
        leaseId: input?.leaseId,
        prevHash: tail ? tail.hash : null,
      };
      // v1 keeps the frozen base-only digest; when observation/child data
      // is present, v2 binds ALL declared sidecars to the chain/hash/anchor.
      const prehash = createReceiptForHash(input, base);
      const hash = hashReceiptVersioned(prehash as unknown as Record<string, unknown>);
      const receipt: Receipt = { ...prehash, hash };
      await appendChain(file, canonicalJson(receipt) + "\n");
      await privateFile(file);
      await this.writeHead(file, receipt.seq, this.anchorDigest("receipt", receipt));
      this.tails.set("receipts", {
        seq: receipt.seq,
        hash: receipt.hash,
        record: receipt as unknown as Record<string, unknown>,
        stamp: fileStamp(file),
      });
      return receipt;
    });
  }

  async verifyReceipts(): Promise<{ ok: boolean; count: number; brokenAt?: number }> {
    const file = this.receiptsPath();
    let count = 0;
    let prevHash: string | null = null;
    let lastRecord: { hash: string; record: Record<string, unknown> } | undefined;
    const chainRows: Receipt[] = [];
    for (const line of await this.lines(file)) {
      const text = line.trim();
      if (text === "") continue;
      const expected = count + 1;
      let receipt: Receipt;
      try {
        receipt = JSON.parse(text) as Receipt;
      } catch {
        return { ok: false, count, brokenAt: expected };
      }
      if (receipt === null || typeof receipt !== "object" || typeof receipt.seq !== "number" || typeof receipt.hash !== "string") {
        return { ok: false, count, brokenAt: expected };
      }
      if (receipt.seq !== expected) return { ok: false, count, brokenAt: receipt.seq > 0 ? receipt.seq : expected };
      if (receipt.prevHash !== prevHash) return { ok: false, count, brokenAt: receipt.seq };
      // Historical v1 sidecars are deliberately unbound; v2 hashes them
      // and rejects unknown schemas or malformed child IDs.
      let computed: string;
      try {
        computed = hashReceiptVersioned(receipt as unknown as Record<string, unknown>);
      } catch {
        return { ok: false, count, brokenAt: receipt.seq };
      }
      if (computed !== receipt.hash) return { ok: false, count, brokenAt: receipt.seq };
      prevHash = receipt.hash;
      chainRows.push(receipt);
      lastRecord = { hash: receipt.hash, record: receipt as unknown as Record<string, unknown> };
      count = expected;
    }
    const check = this.checkAnchor(await this.readHead(file), count, lastRecord, "receipt", file);
    if (check.refusal !== undefined) throw new Error(check.refusal);
    if (check.brokenAt !== undefined) return { ok: false, count, brokenAt: check.brokenAt };
    const issuer = verifyParentReceiptIssuerStamps(chainRows, { stateDir: this.stateDir });
    if (issuer.ok === false) {
      return { ok: false, count, brokenAt: issuer.seq ?? count };
    }
    // R172 strict parity with Rust `receipts.rs` and the workspace verifier:
    // every v2 row must be keyed when HZ_R172_REQUIRE_KEYED=1.
    if (process.env.HZ_R172_REQUIRE_KEYED === "1") {
      const firstV2 = chainRows.find((r) => (r as { schemaVersion?: number }).schemaVersion === 2);
      if (firstV2 !== undefined) {
        const key = loadReceiptIssuerKeyFromStateDirSync(this.stateDir);
        if (key === undefined) return { ok: false, count, brokenAt: firstV2.seq };
        for (const receipt of chainRows) {
          if ((receipt as { schemaVersion?: number }).schemaVersion !== 2) continue;
          if (!verifyReceiptIssuerStamp(receipt, key)) return { ok: false, count, brokenAt: receipt.seq };
        }
      }
    }
    return { ok: true, count };
  }

  async checkGuard(action: GuardAction, scope?: PolicyScope, leases: Lease[] = [], sessionId?: string): Promise<GuardDecision> {
    const wire = (decision: GuardDecision): GuardDecision => applyGuardG1Wire(decision);
    if (action === null || typeof action !== "object" || typeof action.kind !== "string") {
      return wire({ decision: "deny", reason: "malformed guard action" });
    }
    // Fail closed before evaluation: an unknown kind must never reach the
    // policy as an unrecognised action (guard.rs refuses it the same way, and
    // the structural state-dir rule is keyed to the exact mutating kind).
    if (!(KNOWN_GUARD_KINDS as readonly string[]).includes(action.kind)) {
      return wire({ decision: "deny", reason: unknownKindRefusal(action.kind) });
    }
    // Structural, before policy and leases: the state directory holds the policy
    // this decision comes from, so it is never a legal fs.write / shell.exec target.
    // NOTE: keyed to fs.write + shell.exec; a future mutating kind must be added
    // to protectedPathRefusal too.
    const refusal = protectedPathRefusal(action, this.stateDir);
    if (refusal !== undefined) throw new Error(refusal);
    // The kernel defaults a missing/empty scope to "*" (guard.rs: scope.filter(non-empty).unwrap_or("*")).
    // A `*` scope matches only `*` rules, so this default is the stricter one.
    const effective: PolicyScope = scope === undefined || (scope as string) === "" ? "*" : scope;

    // deny > lease > ask > allow (docs/11-authority-safety.md R1) — the exact
    // order guard.rs::check uses, so a decision can never widen or narrow when
    // the transport changes.
    const matching = this.currentPolicy().filter((rule) => ruleMatches(rule, action.kind, effective));
    const deny = matching.find((rule) => rule.decision === "deny");
    if (deny) return wire({ decision: "deny", reason: `policy denies ${action.kind} for ${effective} targets` });

    // Only leases this kernel issued (its own mint table) are honoured. A
    // caller-supplied lease is a claim, not a mint: a fabricated
    // {leaseId, kind, pattern, expiry} unlocks nothing. The `leases` parameter
    // stays for wire/API compatibility and is deliberately ignored here — the
    // Rust kernel made the same move (guard.rs::check).
    void leases;
    const now = Date.now();

    // H6 + human-approval re-check (ruling 659): exact one-use lease may clear
    // sensitive-write; wildcard leases/grants cannot.
    if (action.kind === "fs.write" && isSensitiveWriteTarget(action.target)) {
      const exactMatch = [...this.leases.values()].find(
        (lease) =>
          lease &&
          lease.kind === action.kind &&
          leaseActive(lease, now) &&
          leaseVisibleTo(lease, sessionId) &&
          lease.pattern === action.target,
      );
      if (exactMatch) {
        this.leases.delete(exactMatch.leaseId);
        return wire({
          decision: "ask",
          leaseId: exactMatch.leaseId,
          reason: `lease ${exactMatch.leaseId} (exact) covers sensitive-write ${action.kind} on ${action.target} (consumed)`,
        });
      }
      return wire({
        decision: "ask",
        reason:
          `sensitive-write: ${action.target} is a sensitive path (git hooks/config, env file, ` +
          `lockfile, CI workflow, container/build file or shell profile); explicit approval required`,
      });
    }

    // docs/11 L1 reduced form (ruling 32): a lease admits ONE effect. The first
    // matching check takes the lease OUT of the table and cites it; a second
    // identical action finds no lease and falls back to policy (ask) or a
    // grant — never to the spent lease. The Rust kernel consumes identically.
    const heldMatch = [...this.leases.values()].find(
      (lease) =>
        lease &&
        lease.kind === action.kind &&
        leaseActive(lease, now) &&
        leaseVisibleTo(lease, sessionId) &&
        patternMatches(lease.pattern, action.target),
    );
    if (heldMatch) {
      this.leases.delete(heldMatch.leaseId);
      return wire({
        decision: "ask",
        leaseId: heldMatch.leaseId,
        reason: `lease ${heldMatch.leaseId} (${heldMatch.pattern}) covers ${action.kind} on ${action.target} (consumed)`,
      });
    }

    // docs/11 L7 reduced form (ruling 32): the grant fires only where the answer
    // would otherwise be `ask` (deny won above; a matching allow rule below is
    // untouched), and it mints a fresh one-use lease for THIS effect — the
    // decision returns it and the receipt cites it; it is never held.
    const needsAsk =
      matching.some((rule) => rule.decision === "ask") ||
      !matching.some((rule) => rule.decision === "allow");
    if (needsAsk) {
      // Newest grant first (the Rust kernel's `next_back` on insertion order).
      const grant = findActiveSessionGrant(this.grants, action, sessionId, now);
      if (grant) {
        const bound = this.mintBoundLease(action.kind, action.target, grant, now);
        return wire({
          decision: "ask",
          leaseId: bound.leaseId,
          reason: `grant ${grant.leaseId} covers ${action.kind} on ${action.target} (minted one-use lease ${bound.leaseId})`,
        });
      }
    }

    const ask = matching.find((rule) => rule.decision === "ask");
    if (ask) {
      // R1: an ask rule beats a matching allow rule; the lease above still wins
      // on purpose — lease semantics are unchanged.
      return wire({ decision: "ask", reason: `${action.kind} for ${effective} targets needs approval` });
    }

    const allow = matching.find((rule) => rule.decision === "allow");
    if (allow) {
      // MEMORY.md is user-curated memory (docs/33 §5.4): a policy allow never
      // silent-writes it; a human ask (or a held/grant lease above) is required.
      if (isMemoryManifestWrite(action, this.stateDir)) {
        return wire({
          decision: "ask",
          reason: `memory-manifest-protected: writing MEMORY.md needs approval`,
        });
      }
      const leaseId = newId();
      return wire({
        decision: "ask",
        leaseId,
        principal: POLICY_ALLOW_PRINCIPAL,
        reason: `policy allow: ${allow.kind} @ ${allow.scope} (action ${action.kind} on ${action.target}; minted one-use lease ${leaseId})`,
      });
    }

    return wire({ decision: "ask", reason: `no policy rule allows ${action.kind}` });
  }

  async makeLease(
    kind: GuardKind,
    pattern: string,
    ttlMs: number,
    sessionId?: string,
    opts?: LeaseMintOpts,
  ): Promise<Lease> {
    // The Rust kernel refuses an empty pattern (string_param); mirror that here
    // instead of widening it to `*`, or one approval would mean two things.
    if (typeof pattern !== "string" || pattern === "") throw new Error("lease pattern must be a non-empty string");
    // Same vocabulary rule as the Rust protocol (guard.lease validates too): a
    // lease for a kind the guard does not know could never be consulted.
    if (!(KNOWN_GUARD_KINDS as readonly string[]).includes(kind)) {
      throw new Error(unknownKindRefusal(kind));
    }
    // Byte-for-byte the Rust rule (protocol.rs number_param + guard.rs
    // issue_lease): a negative or non-numeric TTL is refused ("ttlMs must be a
    // number"), and ttlMs=0 mints an ALREADY-EXPIRED lease — never the old
    // 15-minute substitute, which made the two transports disagree about the
    // same request.
    if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs < 0) {
      throw new Error("guard.lease.ttlMs must be a number");
    }
    assertHumanApprovalPathAttestationForMint(opts);
    assertHumanCryptoSigForMint(opts, { kind, target: pattern, sessionId, ttlMs });
    const ttl = Math.floor(ttlMs);
    const lease: OwnedLease = {
      leaseId: newId(),
      kind,
      pattern,
      expiry: new Date(Date.now() + ttl).toISOString(),
    };
    // A sessionId mints an owner-scoped lease; without one the lease keeps the
    // legacy owner-less shape that stays globally consultable (documented).
    if (typeof sessionId === "string" && sessionId !== "") {
      lease.owner = opts?.principal === HUMAN_APPROVAL_PRINCIPAL ? `human:${sessionId}` : sessionId;
      if (opts?.principal === HUMAN_APPROVAL_PRINCIPAL) lease.principal = HUMAN_APPROVAL_PRINCIPAL;
    }
    if (typeof opts?.humanSig === "string") lease.humanSig = opts.humanSig;
    if (typeof opts?.humanPubKeyHex === "string") lease.humanPubKeyHex = opts.humanPubKeyHex;
    if (typeof opts?.humanNonce === "string") lease.humanNonce = opts.humanNonce;
    if (typeof opts?.humanIssuedAt === "number") lease.humanIssuedAt = opts.humanIssuedAt;
    if (typeof opts?.intentDigest === "string") lease.intentDigest = opts.intentDigest;
    this.leases.set(lease.leaseId, lease);
    return lease;
  }

  /**
   * Mint a session grant (ruling 32 / docs/11 L7, reduced form). Same
   * validation and window rules as makeLease — the Rust protocol validates
   * guard.grant identically — but its own table: a grant is a
   * pre-authorisation, never consumed; each check it covers mints a fresh
   * one-use lease via mintBoundLease.
   */
  async makeGrant(
    kind: GuardKind,
    pattern: string,
    ttlMs: number,
    sessionId?: string,
    opts?: LeaseMintOpts,
  ): Promise<Lease> {
    if (typeof pattern !== "string" || pattern === "") throw new Error("grant pattern must be a non-empty string");
    if (!(KNOWN_GUARD_KINDS as readonly string[]).includes(kind)) {
      throw new Error(unknownKindRefusal(kind));
    }
    if (typeof ttlMs !== "number" || !Number.isFinite(ttlMs) || ttlMs < 0) {
      throw new Error("guard.grant.ttlMs must be a number");
    }
    assertHumanApprovalPathAttestationForMint(opts);
    assertHumanCryptoSigForMint(opts, { kind, target: pattern, sessionId, ttlMs });
    const ttl = Math.floor(ttlMs);
    const grant: OwnedLease = {
      leaseId: newId(),
      kind,
      pattern,
      expiry: new Date(Date.now() + ttl).toISOString(),
    };
    if (typeof sessionId === "string" && sessionId !== "") {
      grant.owner = opts?.principal === HUMAN_APPROVAL_PRINCIPAL ? `human:${sessionId}` : sessionId;
      if (opts?.principal === HUMAN_APPROVAL_PRINCIPAL) grant.principal = HUMAN_APPROVAL_PRINCIPAL;
    }
    if (typeof opts?.humanSig === "string") grant.humanSig = opts.humanSig;
    if (typeof opts?.humanPubKeyHex === "string") grant.humanPubKeyHex = opts.humanPubKeyHex;
    if (typeof opts?.humanNonce === "string") grant.humanNonce = opts.humanNonce;
    if (typeof opts?.humanIssuedAt === "number") grant.humanIssuedAt = opts.humanIssuedAt;
    if (typeof opts?.intentDigest === "string") grant.intentDigest = opts.intentDigest;
    this.grants.set(grant.leaseId, grant);
    return grant;
  }

  /** Mirror a grant returned from the trusted kernel (display-only local index). */
  adoptGrantMirror(grant: Lease): void {
    if (grant === null || typeof grant !== "object") return;
    const leaseId = typeof grant.leaseId === "string" ? grant.leaseId.trim() : "";
    if (leaseId === "") return;
    const row: OwnedLease = { ...grant };
    this.grants.set(leaseId, row);
  }

  /** Active session grant in the local mirror (display-only). */
  activeGrantForAction(action: GuardAction, sessionId?: string): OwnedLease | undefined {
    return findActiveSessionGrant(this.grants, action, sessionId);
  }

  /** Expiry ISO for a covering session grant, when the local grant table knows it. */
  activeGrantExpiryForAction(action: GuardAction, sessionId?: string): string | undefined {
    return this.activeGrantForAction(action, sessionId)?.expiry;
  }

  /** Same lookup as the Rust `guard.grant.query` arm (local transport). */
  queryGrantForAction(action: GuardAction, sessionId?: string): Lease | null {
    return this.activeGrantForAction(action, sessionId) ?? null;
  }

  /**
   * The one-use lease a grant authorises for one exact effect: bound to the
   * action's kind and resolved target, expiring at min(now + 120 s, grant
   * expiry) (docs/11 L3 reduced form). NOT stored — its one use is the decision
   * that returns it (the receipt cites it); if it were held, a second check
   * would consult it and one approval would admit two effects. The Rust kernel
   * mints identically (`mint_bound_lease`).
   */
  private mintBoundLease(kind: GuardKind, target: string, grant: OwnedLease, now: number): OwnedLease {
    const grantRemaining = Date.parse(grant.expiry) - now;
    const ttl = Math.min(BOUND_LEASE_MS, Number.isFinite(grantRemaining) ? Math.max(0, grantRemaining) : 0);
    const lease: OwnedLease = {
      leaseId: newId(),
      kind,
      pattern: target,
      expiry: new Date(now + ttl).toISOString(),
    };
    if (grant.owner !== undefined) lease.owner = grant.owner;
    return lease;
  }

  /** Local fallback has no cross-process Rust OwnerLog latch. */
  async checkReconcileBarrier(): Promise<ReconcileBarrierStatus> {
    return { blocked: false, unresolvedCount: 0, unresolvedIds: [] };
  }

  async close(): Promise<void> {
    this.locks.clear();
    this.tails.clear();
    this.leases.clear();
    this.grants.clear();
  }
}

/* ------------------------------ KernelClient ----------------------------- */
