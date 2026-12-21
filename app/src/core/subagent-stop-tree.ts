/**
 * subagent-stop-tree.ts — Hierarchical subagent stop-tree & recursion depth guard.
 *
 * Adapted from OpenCode's `packages/core/src/session/stop-tree.ts` and
 * `packages/core/src/session/subagent-depth.ts` (MIT).
 *
 * Stopping a parent session must deterministically stop and join every
 * descendant subagent, queued inbox item, and background job without allowing
 * late settlements to report back into a stopping parent.
 */

export const DEFAULT_MAX_SUBAGENT_DEPTH = 2;

export interface StopTreeSessionOps {
  /** List direct child session IDs of `parentId`. */
  listChildren(parentId: string): Promise<readonly string[]> | readonly string[];
  /** Cancel any queued inbox messages for `sessionId`. */
  cancelInbox?(sessionId: string): Promise<void> | void;
  /** Cancel active background jobs owned by `sessionId` quietly (no parent notifications). */
  cancelJobs?(sessionId: string, opts: { quiet: boolean }): Promise<void> | void;
  /** Interrupt/abort active execution for `sessionId`. */
  interrupt(sessionId: string): Promise<void> | void;
  /** Wait until `sessionId` has settled/exited. */
  wait(sessionId: string): Promise<void> | void;
  /** Return true if `sessionId` still has an active run loop. */
  isActive(sessionId: string): Promise<boolean> | boolean;
  /** Return count of pending inbox items for `sessionId` (default 0). */
  pendingInboxCount?(sessionId: string): Promise<number> | number;
}

/**
 * Coordinates hierarchical cancellation across parent -> child subagent trees.
 * Marks sessions as stopping before cancelling their jobs/executions so late
 * completion callbacks can check `isStopping(id)` and suppress stale reports.
 */
export class SubagentStopTree {
  private readonly stopping = new Set<string>();
  private readonly ops: StopTreeSessionOps;
  private readonly maxPasses: number;

  constructor(ops: StopTreeSessionOps, maxPasses = 16) {
    this.ops = ops;
    this.maxPasses = Math.max(1, maxPasses);
  }

  /** True while `sessionId` is actively being torn down by `stopTree`. */
  isStopping(sessionId: string): boolean {
    return this.stopping.has(sessionId);
  }

  /**
   * Stops and joins `sessionId` and all of its descendants, looping until no
   * late-spawned children, pending inbox items, or active runs remain.
   */
  async stopTree(sessionId: string): Promise<void> {
    this.stopping.add(sessionId);
    try {
      const stoppedChildren = new Set<string>();
      for (let pass = 0; pass < this.maxPasses; pass += 1) {
        await this.ops.cancelInbox?.(sessionId);
        const knownChildren = [...(await this.ops.listChildren(sessionId))];
        for (const childId of knownChildren) {
          this.stopping.add(childId);
        }
        try {
          await this.ops.cancelJobs?.(sessionId, { quiet: true });
          await this.ops.interrupt(sessionId);
          await this.ops.wait(sessionId);
          await this.ops.cancelJobs?.(sessionId, { quiet: true });

          const children = [...(await this.ops.listChildren(sessionId))];
          for (const childId of children) {
            stoppedChildren.add(childId);
            await this.stopTree(childId);
          }
        } finally {
          for (const childId of knownChildren) {
            this.stopping.delete(childId);
          }
        }

        const pendingInbox = (await this.ops.pendingInboxCount?.(sessionId)) ?? 0;
        const stillActive = await this.ops.isActive(sessionId);
        const nextChildren = [...(await this.ops.listChildren(sessionId))];
        const hasNewChild = nextChildren.some((id) => !stoppedChildren.has(id));
        if (pendingInbox === 0 && !stillActive && !hasNewChild) {
          return;
        }
      }
    } finally {
      this.stopping.delete(sessionId);
    }
  }
}

export interface ParentLookup {
  getParentId(sessionId: string): Promise<string | undefined> | string | undefined;
}

/**
 * Checks whether spawning another child generation under `parentSessionId`
 * would exceed `maxDepth` (default 2). Returns the reached limit if blocked,
 * or `undefined` if spawning is allowed.
 */
export async function subagentDepthReached(
  parentSessionId: string,
  lookup: ParentLookup,
  maxDepth = DEFAULT_MAX_SUBAGENT_DEPTH,
): Promise<number | undefined> {
  const limit = Math.max(0, Math.floor(maxDepth));
  let current: string | undefined = parentSessionId;
  for (let depth = 0; depth < limit; depth += 1) {
    if (!current) return undefined;
    const parentId = await lookup.getParentId(current);
    if (!parentId) return undefined;
    current = parentId;
  }
  return limit;
}
