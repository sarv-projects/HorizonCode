import { describe, expect, test } from "bun:test";
import { EffectHost, createEffectId } from "../../src/core/effect-host";

describe("EffectHost pre-execution refusal settlement (Wave 23 P0 fix)", () => {
  test("clean pre-execution refusal settles instead of poisoning UNKNOWN ledger", () => {
    const host = new EffectHost();
    const id = createEffectId();
    host.begin(id, "shell", "call-1");
    host.recordObserve(id, {
      receiptId: "r-1",
      receiptSeq: 1,
      resultDigestEvidenceStable: true,
      postimageMissingAtObserve: false,
      refusedBeforeExecution: true,
    });
    expect(host.reconcileEffect(id)).toBe("settled");
  });

  test("preflight refusal with execute(ok:false) but no allow still settles when refusedBeforeExecution=true", () => {
    const host = new EffectHost();
    const id = createEffectId();
    host.begin(id, "shell", "call-2");
    host.recordExecute(id, { ok: false });
    host.recordObserve(id, {
      receiptId: "r-2",
      receiptSeq: 2,
      resultDigestEvidenceStable: true,
      postimageMissingAtObserve: false,
      refusedBeforeExecution: true,
    });
    expect(host.reconcileEffect(id)).toBe("settled");
  });

  test("genuine missing-allow/missing-execute without refusedBeforeExecution stays unknown", () => {
    const host = new EffectHost();
    const id = createEffectId();
    host.begin(id, "write", "call-3");
    host.recordObserve(id, {
      receiptId: "r-3",
      receiptSeq: 3,
      resultDigestEvidenceStable: true,
    });
    expect(host.reconcileEffect(id)).toBe("unknown");
  });

  test("post-allow crash missing observe or unstable digest stays unknown even if refusedBeforeExecution is set", () => {
    const host = new EffectHost();
    const id = createEffectId();
    host.begin(id, "write", "call-4");
    host.recordAllow(id, { leaseId: "l-1" });
    host.recordObserve(id, {
      receiptId: "r-4",
      receiptSeq: 4,
      resultDigestEvidenceStable: true,
      refusedBeforeExecution: true,
    });
    expect(host.reconcileEffect(id)).toBe("unknown");
  });
});
