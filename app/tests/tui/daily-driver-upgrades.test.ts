import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import type { Runtime } from "../../src/contracts";
import type { PermissionMode } from "../../src/core/permission-mode";
import {
  approvalCardScreenRows,
  normalizeApprovalKeyPrompt,
  refreshApprovalCardAboveCursor,
} from "../../src/tui/approval-key-prompt";
import { bufferFromLines } from "../../src/tui/cellbuffer";
import { FULLSCREEN_PAINT_COALESCE_MS } from "../../src/tui/fullscreen-chat";
import { wrapPlainLine } from "../../src/tui/fullscreen-layout";
import { pushStyledTranscriptChunks } from "../../src/tui/fullscreen-transcript";
import {
  isShiftTabKey,
  togglePlanActMode,
  type PlanCommandState,
  type RuntimeWithExtras,
} from "../../src/tui/interactive";
import { composeStatusBar, formatModePill, userBlock as liveUserBlock } from "../../src/tui/live";
import {
  MAX_IMAGE_BYTES,
  formatImageChips,
  loadImageAttachment,
  parseImageAttachments,
  toChatMsgContent,
} from "../../src/tui/multimodal";
import { userBlock as renderUserBlock } from "../../src/tui/render";
import { isFullscreenLocalSlash } from "../../src/tui/slash-dispatch";
import {
  setColorEnabled,
  setColorLevel,
  setThemeMode,
  strip,
  visibleWidth,
} from "../../src/tui/style";

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

afterEach(() => {
  setThemeMode("auto");
  setColorLevel(undefined);
  setColorEnabled(false);
});

describe("Wave 6 / Track 6C — Multimodal Image Input", () => {
  test("loadImageAttachment validates PNG magic bytes, rejects oversized and non-image files", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hz-tui-img-"));
    try {
      const pngPath = path.join(dir, "shot.png");
      writeFileSync(pngPath, PNG_MAGIC);

      const ok = loadImageAttachment("shot.png", dir);
      expect(ok.ok).toBe(true);
      if (ok.ok) {
        expect(ok.attachment.kind).toBe("image");
        expect(ok.attachment.mimeType).toBe("image/png");
        expect(ok.attachment.label).toBe("shot.png");
        expect(ok.attachment.data).toBe(PNG_MAGIC.toString("base64"));
      }

      // Non-image extension refused
      const txtPath = path.join(dir, "notes.txt");
      writeFileSync(txtPath, "hello");
      const badExt = loadImageAttachment("notes.txt", dir);
      expect(badExt.ok).toBe(false);

      // Fake .png with non-PNG magic bytes refused
      const fakePng = path.join(dir, "fake.png");
      writeFileSync(fakePng, "not a real png file");
      const badMagic = loadImageAttachment("fake.png", dir);
      expect(badMagic.ok).toBe(false);

      // Directory (not regular file) refused
      const subDir = path.join(dir, "folder.png");
      mkdirSync(subDir);
      const badType = loadImageAttachment("folder.png", dir);
      expect(badType.ok).toBe(false);

      // Oversized (> 10 MiB) refused
      const bigPng = path.join(dir, "huge.png");
      const bigBuf = Buffer.alloc(MAX_IMAGE_BYTES + 1);
      PNG_MAGIC.copy(bigBuf, 0);
      writeFileSync(bigPng, bigBuf);
      const tooBig = loadImageAttachment("huge.png", dir);
      expect(tooBig.ok).toBe(false);
      if (!tooBig.ok) {
        expect(tooBig.error).toContain("10 MiB");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("parseImageAttachments supports /image <path> [prompt], inline @file.png, chips & ChatMsgContent", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hz-tui-parse-"));
    try {
      writeFileSync(path.join(dir, "ui.png"), PNG_MAGIC);

      const cmdWithPrompt = parseImageAttachments("/image ui.png explain this layout", dir);
      expect(cmdWithPrompt.isImageCommand).toBe(true);
      expect(cmdWithPrompt.errors).toEqual([]);
      expect(cmdWithPrompt.text).toBe("explain this layout");
      expect(cmdWithPrompt.attachments.length).toBe(1);
      expect(formatImageChips(cmdWithPrompt.attachments)).toBe("[img: ui.png]");

      const cmdStageOnly = parseImageAttachments("/image ui.png", dir);
      expect(cmdStageOnly.isImageCommand).toBe(true);
      expect(cmdStageOnly.text).toBe("");
      expect(cmdStageOnly.attachments.length).toBe(1);

      const inline = parseImageAttachments("check @ui.png for contrast issues", dir);
      expect(inline.isImageCommand).toBe(false);
      expect(inline.errors).toEqual([]);
      expect(inline.attachments.length).toBe(1);
      expect(inline.text).toBe("check for contrast issues");

      const content = toChatMsgContent(inline.text, inline.attachments);
      expect(Array.isArray(content)).toBe(true);
      if (Array.isArray(content)) {
        expect(content[0]).toEqual({ type: "text", text: "check for contrast issues" });
        expect(content[1]?.type).toBe("image");
      }
      expect(isFullscreenLocalSlash("image")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Wave 6 / Track 6C — Plan⇄Act Pill & Shift+Tab Toggle", () => {
  test("composeStatusBar & formatModePill distinguish PLAN vs ACT", () => {
    setColorEnabled(true);
    const planPill = formatModePill("PLAN");
    const actPill = formatModePill("ACT");
    expect(strip(planPill)).toBe("PLAN");
    expect(strip(actPill)).toBe("ACT");
    expect(planPill).not.toBe(actPill);
    expect(planPill).toContain("\u001b[33m");
    expect(actPill).toContain("\u001b[32m");

    const base = { badge: "ACT", model: "gpt-5", provider: "openai", path: "~/repo" };
    expect(strip(composeStatusBar(base, 80))).toContain("ACT \u00b7 gpt-5");
    expect(strip(composeStatusBar({ ...base, badge: "PLAN" }, 80))).toContain("PLAN \u00b7 gpt-5");
  });

  test("isShiftTabKey detects Shift+Tab (\\x1b[Z) and togglePlanActMode flips PLAN⇄ACT", () => {
    expect(isShiftTabKey("\u001b[Z", undefined)).toBe(true);
    expect(isShiftTabKey(undefined, { name: "tab", shift: true })).toBe(true);
    expect(isShiftTabKey(undefined, { sequence: "\u001b[Z" })).toBe(true);
    expect(isShiftTabKey("\t", { name: "tab", shift: false })).toBe(false);

    let mode: PermissionMode = "default";
    let planOn = false;
    const mockRuntime: RuntimeWithExtras = {
      sessionId: "s-1",
      model: "mock-1",
      providerName: "mock",
      kernelMode: "trusted",
      send: async () => ({ text: "", aborted: false }),
      abort: () => {},
      close: async () => {},
      permissionMode: () => mode,
      setPermissionMode: (next) => {
        mode = next;
        planOn = next === "plan";
      },
      planMode: () => planOn,
      setPlanMode: (on) => {
        planOn = on;
      },
    };
    const planState: PlanCommandState = { on: false };

    const toPlan = togglePlanActMode(mockRuntime as Runtime, planState);
    expect(toPlan.mode).toBe("PLAN");
    expect(planState.on).toBe(true);
    expect(mode).toBe("plan");
    expect(toPlan.notice).toContain("PLAN");

    const toAct = togglePlanActMode(mockRuntime as Runtime, planState);
    expect(toAct.mode).toBe("ACT");
    expect(planState.on).toBe(false);
    expect(mode).toBe("default");
    expect(toAct.notice).toContain("ACT");
  });
});

describe("Wave 6 / Track 6C — Approval Card Mode-2026 & Soft-Wrap Math", () => {
  test("approvalCardScreenRows sums wrapped visual rows on narrow 40-col width", () => {
    const lines = [
      "Approve tool?", // 13 cols -> 1 row
      "a".repeat(85),  // 85 cols -> ceil(85/40) = 3 rows
      "y/n",           // 3 cols -> 1 row
    ];
    // 1 + 3 + 1 = 5 visual rows + 1 trailing row = 6
    expect(approvalCardScreenRows(lines, 40)).toBe(6);
    expect(normalizeApprovalKeyPrompt(lines, 40).screenRows).toBe(6);
    // On wide 120-col terminal, same 3 lines take 3 + 1 = 4 rows
    expect(approvalCardScreenRows(lines, 120)).toBe(4);
  });

  test("refreshApprovalCardAboveCursor wraps repaint in DEC Mode 2026 + cursor hide/show", () => {
    const chunks: string[] = [];
    refreshApprovalCardAboveCursor((c) => chunks.push(c), 6, ["line1", "line2"]);
    expect(chunks.length).toBe(1);
    const frame = chunks[0]!;
    expect(frame.startsWith("\x1b[?2026h\x1b[?25l")).toBe(true);
    expect(frame.endsWith("\x1b[?25h\x1b[?2026l")).toBe(true);
    expect(frame).toContain("\x1b[6A");
    expect(frame).toContain("line1");
    expect(frame).toContain("line2");
  });
});

describe("Wave 6 / Track 6C — Theme-Aware userBlock & Styled Fullscreen Transcript", () => {
  test("userBlock adapts to light vs dark vs mono themes and is re-exported from render.ts", () => {
    expect(renderUserBlock).toBe(liveUserBlock);

    setColorEnabled(true);
    setColorLevel(2);
    setThemeMode("dark");
    const darkLines = renderUserBlock("hello world", 40, "12:00", true);
    expect(darkLines[1]).toContain("48;5;236");
    for (const l of darkLines) expect(visibleWidth(l)).toBe(40);

    setThemeMode("light");
    const lightLines = renderUserBlock("hello world", 40, "12:00", true);
    expect(lightLines[1]).not.toContain("48;5;236");
    expect(lightLines[1]).toContain("48;5;254");
    expect(lightLines[1]).toContain("38;5;235");
    for (const l of lightLines) expect(visibleWidth(l)).toBe(40);

    setThemeMode("mono");
    const monoLines = renderUserBlock("hello world", 40, "12:00", true);
    expect(monoLines).toEqual(["\u276f hello world"]);
  });

  test("fullscreen styled transcript preserves safe SGR spans and coalesces at 33ms", () => {
    expect(FULLSCREEN_PAINT_COALESCE_MS).toBe(33);

    const lines: string[] = [];
    pushStyledTranscriptChunks(lines, "\u001b[32mok\u001b[0m \u001b]0;evil\u0007text\n");
    expect(lines[0]).toContain("\u001b[32mok\u001b[0m");
    expect(lines[0]).not.toContain("evil");

    const wrapped = wrapPlainLine("\u001b[32mhello world\u001b[0m", 6);
    expect(wrapped.length).toBe(2);
    expect(strip(wrapped[0])).toBe("hello ");
    expect(strip(wrapped[1])).toBe("world");
    expect(wrapped[1]).toContain("\u001b[32m");

    const buf = bufferFromLines(["\u001b[1;32mHI\u001b[0m"], 10, 1);
    expect(buf.cells[0]?.ch).toBe("H");
    expect(buf.cells[0]?.style?.bold).toBe(true);
    expect(buf.cells[0]?.style?.fg).toBe(2);
    expect(buf.cells[2]?.ch).toBe(" ");
    expect(buf.cells[2]?.style).toBeUndefined();
  });
});
