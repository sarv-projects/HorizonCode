/**
 * approval-journal.ts — Promise.withResolvers + structuredClone approval
 * broker with a 1:1 append-only decision journal (Pass 43).
 */

export interface ApprovalJournalEntry<TRequest> {
  id: string;
  request: TRequest;
  approved: boolean;
  decidedAt: number;
  reason?: string;
}

interface PendingApproval<TRequest> {
  id: string;
  request: TRequest;
  resolve: (approved: boolean) => void;
}

export class ApprovalBroker<TRequest extends Record<string, unknown>> {
  private readonly pending = new Map<string, PendingApproval<TRequest>>();
  private readonly entries: ApprovalJournalEntry<TRequest>[] = [];
  private seq = 0;

  /**
   * Queue an approval request using `structuredClone` so caller mutations after
   * enqueue cannot alter the audited request snapshot.
   */
  requestApproval(req: TRequest): { id: string; promise: Promise<boolean>; snapshot: TRequest } {
    const id = `apr-${++this.seq}`;
    const snapshot = structuredClone(req);
    const { promise, resolve } = Promise.withResolvers<boolean>();
    this.pending.set(id, { id, request: snapshot, resolve });
    return { id, promise, snapshot };
  }

  /** Resolve a pending approval once and record a 1:1 journal entry. */
  decide(id: string, approved: boolean, reason?: string): boolean {
    const item = this.pending.get(id);
    if (!item) return false;
    this.pending.delete(id);
    this.entries.push({
      id: item.id,
      request: structuredClone(item.request),
      approved,
      decidedAt: Date.now(),
      ...(reason !== undefined ? { reason } : {}),
    });
    item.resolve(approved);
    return true;
  }

  pendingCount(): number {
    return this.pending.size;
  }

  journal(): readonly ApprovalJournalEntry<TRequest>[] {
    return this.entries.map((e) => structuredClone(e));
  }
}
