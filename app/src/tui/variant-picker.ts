/**
 * variant-picker.ts — Reasoning-Effort Selector (`DialogVariant` parity, Wave 26)
 *
 * Adapted from OpenCode's `DialogVariant` (`packages/tui/src/component/dialog-variant.tsx`):
 *   - Supports cycling and explicit selection of reasoning effort (`off`, `low`, `medium`, `high`, `max`).
 *   - Persists active selection to `process.env.HZ_REASONING_EFFORT` for immediate live turns.
 */

export type ReasoningEffort = "off" | "low" | "medium" | "high" | "max";

export interface ReasoningVariantOption {
  readonly id: ReasoningEffort;
  readonly label: string;
  readonly description: string;
}

export const REASONING_VARIANTS: readonly ReasoningVariantOption[] = [
  { id: "off", label: "Off", description: "Fastest direct answers without extended thinking" },
  { id: "low", label: "Low", description: "Light reasoning for straightforward edits" },
  { id: "medium", label: "Medium", description: "Balanced reasoning for daily coding tasks" },
  { id: "high", label: "High", description: "Deep multi-step reasoning for complex refactors" },
  { id: "max", label: "Max", description: "Maximum thinking budget for hard debugging & proofs" },
];

export function parseReasoningEffort(raw: string | undefined): ReasoningEffort | undefined {
  const norm = (raw ?? "").trim().toLowerCase();
  if (norm === "off" || norm === "none") return "off";
  if (norm === "low" || norm === "medium" || norm === "high" || norm === "max") return norm;
  return undefined;
}

export function currentReasoningEffort(env: Record<string, string | undefined> = process.env): ReasoningEffort {
  return parseReasoningEffort(env.HZ_REASONING_EFFORT) ?? "medium";
}

export function cycleReasoningEffort(current: ReasoningEffort): ReasoningEffort {
  const idx = REASONING_VARIANTS.findIndex((v) => v.id === current);
  const nextIdx = (idx + 1) % REASONING_VARIANTS.length;
  return REASONING_VARIANTS[nextIdx]!.id;
}

export function applyReasoningEffort(
  effort: ReasoningEffort,
  env: Record<string, string | undefined> = process.env,
): ReasoningEffort {
  env.HZ_REASONING_EFFORT = effort;
  return effort;
}

export function formatReasoningEffortNotice(effort: ReasoningEffort): string {
  const opt = REASONING_VARIANTS.find((v) => v.id === effort);
  return `reasoning effort → ${effort}${opt ? ` (${opt.description})` : ""}`;
}
