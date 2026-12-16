/**
 * fullscreen-transcript.ts — alt-screen transcript buffer helpers (docs/33 §5.17).
 *
 * Pure: funnel scrollback `createRenderer` chunks into stripped transcript lines
 * for the reduced cellbuffer pane. Rich diff gutters follow `liveEnabled()` (ruling
 * **259**), not the stricter single-key approval gate.
 */

import type { RuntimeEvent } from "../contracts";
import { liveEnabled } from "./live";
import { createRenderer } from "./render";
import { sanitizeText, strip, type ColorLevel } from "./style";
import {
  TRANSCRIPT_BACKFILL_CHUNK,
  TRANSCRIPT_TAIL_ROWS,
  createTranscriptMountBudget,
  sliceTranscriptTailFirst,
  type TranscriptMountBudget,
  type TranscriptMountBudgetOptions,
  type TranscriptMountWindow,
} from "./transcript";

export {
  TRANSCRIPT_BACKFILL_CHUNK,
  TRANSCRIPT_TAIL_ROWS,
  createTranscriptMountBudget,
  sliceTranscriptTailFirst,
  type TranscriptMountBudget,
  type TranscriptMountBudgetOptions,
  type TranscriptMountWindow,
};

/**
 * Mount the fullscreen transcript tail-first using a progressive 40/60 budget.
 * When `scrollUp` approaches older rows, automatically expands the budget in
 * 60-row chunks so scrolled viewports stay populated without mounting huge
 * histories eagerly on first paint.
 */
export function mountFullscreenTranscriptWindow(
  transcript: readonly string[],
  budget: TranscriptMountBudget,
  opts: { scrollUp?: number; viewportRows?: number } = {},
): TranscriptMountWindow<string> {
  const scrollUp = Math.max(0, Math.floor(opts.scrollUp ?? 0));
  const viewportRows = Math.max(1, Math.floor(opts.viewportRows ?? budget.tailRows));
  if (scrollUp > 0) {
    budget.ensureVisible(transcript.length, scrollUp, viewportRows);
  }
  return budget.slice(transcript);
}

/** Same colour contract as scrollback `createRenderer({ rich: liveEnabled() })`. */
export function fullscreenRichTranscriptEnabled(
  input: { isTty?: boolean },
  liveOn: (stream: { isTTY?: boolean }) => boolean = liveEnabled,
): boolean {
  if (input.isTty === false) return false;
  if (input.isTty !== true) return false;
  return liveOn({ isTTY: true });
}

/** Strip unsafe control / non-SGR escape sequences while keeping safe SGR (`\x1b[...m`) spans. */
const NON_SGR_ESCAPE_RE =
  /\u001b\[(?![0-9;]*m)[0-9:;<=>?]*[ -\/]*[@-~]|\u009b[0-9:;<=>?]*[ -\/]*[@-~]|\u001b\][^\u0007\u001b\u009c]*(?:\u0007|\u001b\\|\u009c)?|\u001b[PX^_][\s\S]*?(?:\u001b\\|\u009c|$)|\u001b[@-Z\\-_]/g;

export function sanitizeKeepSgr(chunk: string): string {
  return String(chunk ?? "")
    .replace(/\r/g, "")
    .replace(NON_SGR_ESCAPE_RE, "")
    .replace(/[\u0000-\u0008\u000b-\u001a\u001c-\u001f\u007f\u0080-\u009f]/g, "");
}

/** Append one renderer write chunk as transcript lines (ANSI stripped for the grid). */
export function pushTranscriptChunks(transcript: string[], chunk: string): void {
  const plain = strip(sanitizeText(chunk.replace(/\r/g, "")));
  if (plain === "") return;
  const parts = plain.split("\n");
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i] ?? "";
    if (i === 0 && transcript.length > 0 && !plain.startsWith("\n") && !chunk.startsWith("\n")) {
      transcript[transcript.length - 1] = (transcript[transcript.length - 1] ?? "") + part;
    } else {
      transcript.push(part);
    }
  }
}

/**
 * Append one renderer write chunk while preserving safe SGR (`\x1b[...m`) spans
 * produced by our own renderer (never strips our own SGR styles).
 */
export function pushStyledTranscriptChunks(transcript: string[], chunk: string): void {
  const safe = sanitizeKeepSgr(chunk);
  if (safe === "") return;
  const parts = safe.split("\n");
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i] ?? "";
    if (i === 0 && transcript.length > 0 && !safe.startsWith("\n") && !chunk.startsWith("\n")) {
      transcript[transcript.length - 1] = (transcript[transcript.length - 1] ?? "") + part;
    } else {
      transcript.push(part);
    }
  }
}

export interface FullscreenTranscriptRenderOptions {
  rich: boolean;
  level?: ColorLevel;
  unicode?: boolean;
}

/** HorizonCode implementation scrollback render path: runtime events → fullscreen transcript lines (tests). */
export function transcriptLinesFromRendererEvents(
  events: readonly RuntimeEvent[],
  opts: FullscreenTranscriptRenderOptions,
): string[] {
  const transcript: string[] = [];
  const renderer = createRenderer({
    wrap: false,
    rich: opts.rich,
    level: opts.level,
    unicode: opts.unicode,
    out: (chunk) => pushTranscriptChunks(transcript, chunk),
  });
  for (const ev of events) renderer.handle(ev);
  return transcript;
}
