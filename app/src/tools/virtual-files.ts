/**
 * virtual-files.ts — in-memory multi-file staging overlay with tombstones.
 *
 * Allows multi-op patch application to validate and apply all hunks, creations,
 * deletions, and renames in memory against disk before committing any byte,
 * preventing partial-write corruption on multi-file patches.
 */

import { readFile, stat } from "node:fs/promises";
import * as path from "node:path";

export type VirtualFileEntry =
  | { kind: "write"; content: string; originalExisted: boolean }
  | { kind: "delete"; originalExisted: boolean };

export class VirtualFiles {
  private readonly overlay = new Map<string, VirtualFileEntry>();

  private key(filePath: string): string {
    return path.resolve(filePath);
  }

  /** True if `filePath` exists in the staged view (respecting writes and tombstones). */
  async exists(filePath: string): Promise<boolean> {
    const k = this.key(filePath);
    const entry = this.overlay.get(k);
    if (entry !== undefined) return entry.kind === "write";
    return stat(k).then(
      () => true,
      () => false,
    );
  }

  /** Read UTF-8 content from the staged overlay or fall back to disk. Returns `undefined` when tombstoned or missing. */
  async read(filePath: string): Promise<string | undefined> {
    const k = this.key(filePath);
    const entry = this.overlay.get(k);
    if (entry !== undefined) {
      return entry.kind === "write" ? entry.content : undefined;
    }
    try {
      return await readFile(k, "utf8");
    } catch {
      return undefined;
    }
  }

  /** Stage a file write (create or update). */
  async write(filePath: string, content: string): Promise<void> {
    const k = this.key(filePath);
    const prev = this.overlay.get(k);
    const originalExisted =
      prev !== undefined
        ? prev.originalExisted
        : await stat(k).then(
            () => true,
            () => false,
          );
    this.overlay.set(k, { kind: "write", content, originalExisted });
  }

  /** Stage a file deletion (tombstone). */
  async delete(filePath: string): Promise<void> {
    const k = this.key(filePath);
    const prev = this.overlay.get(k);
    const originalExisted =
      prev !== undefined
        ? prev.originalExisted
        : await stat(k).then(
            () => true,
            () => false,
          );
    this.overlay.set(k, { kind: "delete", originalExisted });
  }

  /** Stage a file move/rename (write destination + tombstone source). */
  async move(fromPath: string, toPath: string, content?: string): Promise<void> {
    const fromKey = this.key(fromPath);
    const toKey = this.key(toPath);
    const body = content ?? (await this.read(fromKey));
    if (body === undefined) {
      throw new Error(`VirtualFiles.move: source not found: ${fromPath}`);
    }
    await this.write(toKey, body);
    if (fromKey !== toKey) {
      await this.delete(fromKey);
    }
  }

  /** All staged entries in deterministic insertion order. */
  entries(): Array<[string, VirtualFileEntry]> {
    return [...this.overlay.entries()];
  }

  /** Paths staged for write. */
  dirtyPaths(): string[] {
    return [...this.overlay.entries()]
      .filter(([, e]) => e.kind === "write")
      .map(([k]) => k);
  }

  /** Paths staged for deletion (tombstones). */
  deletedPaths(): string[] {
    return [...this.overlay.entries()]
      .filter(([, e]) => e.kind === "delete")
      .map(([k]) => k);
  }

  clear(): void {
    this.overlay.clear();
  }
}
