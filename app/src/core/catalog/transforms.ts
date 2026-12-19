/**
 * transforms.ts — Replayable Catalog.transform() lifecycle pipeline.
 *
 * Allows config, auth, providers, and plugins to register scoped transforms
 * over a decoded `Catalog`. On disable/reload, unregistering a transform and
 * replaying `apply(baseCatalog)` cleanly restores the exact catalog state
 * without mutating the base snapshot or requiring a full-service restart.
 */

import type { Catalog } from "./catalog";

export type CatalogTransformFn = (catalog: Catalog) => Catalog;

export interface CatalogTransformOptions {
  /** Lower numbers run first (default 100). Ties break by registration order. */
  priority?: number;
}

interface TransformRecord {
  id: string;
  priority: number;
  order: number;
  apply: CatalogTransformFn;
}

export class CatalogTransformPipeline {
  private readonly records = new Map<string, TransformRecord>();
  private seq = 0;

  /**
   * Register (or replace by `id`) a catalog transform. Returns an idempotent
   * disposer that removes only this registration.
   */
  register(id: string, apply: CatalogTransformFn, opts: CatalogTransformOptions = {}): () => void {
    const key = id.trim();
    if (key === "") throw new Error("catalog transform id must be non-empty");
    const rec: TransformRecord = {
      id: key,
      priority: Number.isFinite(opts.priority) ? (opts.priority as number) : 100,
      order: ++this.seq,
      apply,
    };
    this.records.set(key, rec);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      if (this.records.get(key) === rec) {
        this.records.delete(key);
      }
    };
  }

  unregister(id: string): boolean {
    return this.records.delete(id.trim());
  }

  clear(): void {
    this.records.clear();
  }

  listIds(): string[] {
    return [...this.records.values()]
      .sort((a, b) => a.priority - b.priority || a.order - b.order)
      .map((r) => r.id);
  }

  get size(): number {
    return this.records.size;
  }

  /**
   * Replay all active transforms onto a deep clone of `baseCatalog`.
   * Zero-overhead fast path when no transforms are registered.
   * Per-transform errors are isolated into `catalog.rejected`.
   */
  apply<T extends Catalog>(baseCatalog: T): T {
    if (this.records.size === 0) return baseCatalog;
    const ordered = [...this.records.values()].sort(
      (a, b) => a.priority - b.priority || a.order - b.order,
    );
    let current = structuredClone(baseCatalog) as T;
    for (const rec of ordered) {
      try {
        const next = rec.apply(current);
        if (next && typeof next === "object" && next.providers && typeof next.providers === "object") {
          current = { ...current, ...next } as T;
        } else {
          current.rejected = [...current.rejected, `transform:${rec.id} returned invalid catalog`];
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        current.rejected = [...current.rejected, `transform:${rec.id} failed: ${msg}`];
      }
    }
    return current;
  }
}

/** Global replayable catalog transform pipeline used by `loadCatalog()`. */
export const catalogTransforms = new CatalogTransformPipeline();

/** Register a scoped transform on the global `catalogTransforms` pipeline. */
export function registerCatalogTransform(
  id: string,
  apply: CatalogTransformFn,
  opts?: CatalogTransformOptions,
): () => void {
  return catalogTransforms.register(id, apply, opts);
}

/** Replay all active global transforms onto `catalog`. */
export function applyCatalogTransforms<T extends Catalog>(catalog: T): T {
  return catalogTransforms.apply(catalog);
}
