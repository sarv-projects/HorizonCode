/**
 * multimodal.ts — TUI image attachment parsing, validation, and ChatMsg encoding.
 *
 * Supports:
 *   - `/image <path> [prompt]` (stages for next turn when prompt is empty, or attaches immediately)
 *   - inline `@path/to/file.{png,jpg,jpeg,webp,gif}` tokens in any prompt
 *
 * Security & correctness:
 *   - Regular files only (`lstatSync` / `statSync`), max 10 MiB (`MAX_IMAGE_BYTES`)
 *   - Extension + magic-byte validation for PNG, JPEG, WEBP, GIF
 */

import { lstatSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import type { ChatContentPart, ChatMsgContent } from "../contracts";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MiB

export type ImageMimeType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

export interface ImageAttachmentPart {
  kind: "image";
  mimeType: ImageMimeType;
  data: string; // base64
  label: string;
  path: string;
  bytes: number;
}

export type LoadImageResult =
  | { ok: true; attachment: ImageAttachmentPart }
  | { ok: false; error: string };

export interface ParsedImageAttachments {
  /** Remaining prompt text after stripping `/image <path>` or inline `@image` tokens. */
  text: string;
  attachments: ImageAttachmentPart[];
  errors: string[];
  /** True when the input began with `/image`. */
  isImageCommand: boolean;
}

const EXT_TO_MIME: Record<string, ImageMimeType> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

/** Inspect leading magic bytes for PNG, JPEG, WEBP, or GIF. */
export function detectImageMimeFromMagic(buf: Uint8Array): ImageMimeType | undefined {
  if (buf.length >= 8) {
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    ) {
      return "image/png";
    }
  }
  if (buf.length >= 3) {
    // JPEG: FF D8 FF
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
      return "image/jpeg";
    }
  }
  if (buf.length >= 6) {
    // GIF87a or GIF89a
    if (
      buf[0] === 0x47 &&
      buf[1] === 0x49 &&
      buf[2] === 0x46 &&
      buf[3] === 0x38 &&
      (buf[4] === 0x37 || buf[4] === 0x39) &&
      buf[5] === 0x61
    ) {
      return "image/gif";
    }
  }
  if (buf.length >= 12) {
    // WEBP: RIFF....WEBP
    if (
      buf[0] === 0x52 &&
      buf[1] === 0x49 &&
      buf[2] === 0x46 &&
      buf[3] === 0x46 &&
      buf[8] === 0x57 &&
      buf[9] === 0x45 &&
      buf[10] === 0x42 &&
      buf[11] === 0x50
    ) {
      return "image/webp";
    }
  }
  return undefined;
}

function stripWrappingQuotes(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function resolveUserPath(filePath: string, cwd: string): string {
  const clean = stripWrappingQuotes(filePath);
  if (clean.startsWith("~/") || clean.startsWith("~\\")) {
    const home = process.env.HOME?.trim() || homedir();
    return path.resolve(home, clean.slice(2));
  }
  return path.resolve(cwd, clean);
}

/**
 * Validate and load a single image file as a base64 attachment part.
 * Enforces regular file check (`lstatSync`/`statSync`), `<= 10 MiB` size limit,
 * supported image extension, and matching magic bytes.
 */
export function loadImageAttachment(filePath: string, cwd: string): LoadImageResult {
  const raw = stripWrappingQuotes(filePath);
  if (raw === "") {
    return { ok: false, error: "image path is empty" };
  }
  const resolved = resolveUserPath(raw, cwd);
  const ext = path.extname(resolved).toLowerCase();
  const extMime = EXT_TO_MIME[ext];
  if (!extMime) {
    return {
      ok: false,
      error: `unsupported image extension "${ext || "(none)"}" — supported: .png, .jpg, .jpeg, .webp, .gif`,
    };
  }

  let st: ReturnType<typeof lstatSync>;
  try {
    const lst = lstatSync(resolved);
    st = lst.isSymbolicLink() ? statSync(resolved) : lst;
  } catch {
    return { ok: false, error: `image not found: ${raw}` };
  }

  if (!st.isFile()) {
    return { ok: false, error: `not a regular file: ${raw}` };
  }
  if (st.size <= 0) {
    return { ok: false, error: `image file is empty: ${raw}` };
  }
  if (st.size > MAX_IMAGE_BYTES) {
    const mb = (st.size / (1024 * 1024)).toFixed(1);
    return { ok: false, error: `image exceeds 10 MiB limit (${mb} MiB): ${raw}` };
  }

  let buf: Buffer;
  try {
    buf = readFileSync(resolved);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `could not read image ${raw}: ${msg}` };
  }

  const magicMime = detectImageMimeFromMagic(buf);
  if (!magicMime) {
    return {
      ok: false,
      error: `not a valid image (magic bytes did not match PNG/JPEG/WEBP/GIF): ${raw}`,
    };
  }
  if (magicMime !== extMime) {
    return {
      ok: false,
      error: `image content (${magicMime}) does not match extension ${ext} (${extMime}): ${raw}`,
    };
  }

  return {
    ok: true,
    attachment: {
      kind: "image",
      mimeType: magicMime,
      data: buf.toString("base64"),
      label: path.basename(resolved),
      path: resolved,
      bytes: buf.length,
    },
  };
}

/** Split `/image <path> [prompt]` supporting quoted or unquoted paths. */
function splitImageCommandArg(arg: string): { filePath: string; prompt: string } {
  const s = arg.trim();
  if (s === "") return { filePath: "", prompt: "" };
  const quote = s[0] === '"' || s[0] === "'" ? s[0] : "";
  if (quote) {
    const close = s.indexOf(quote, 1);
    if (close > 1) {
      return { filePath: s.slice(1, close), prompt: s.slice(close + 1).trim() };
    }
  }
  const spaceAt = s.search(/\s/);
  if (spaceAt === -1) return { filePath: s, prompt: "" };
  return { filePath: s.slice(0, spaceAt), prompt: s.slice(spaceAt + 1).trim() };
}

const INLINE_IMAGE_TOKEN_RE =
  /(^|\s)@([^\s"'`]+?\.(?:png|jpe?g|webp|gif))(?=$|\s|[,;:!?)])/gi;

/**
 * Parse `/image <path> [prompt]` or inline `@path/to/file.{png,jpg,jpeg,webp,gif}`
 * tokens from user input and load validated image attachments.
 */
export function parseImageAttachments(input: string, cwd: string): ParsedImageAttachments {
  const trimmed = input.trim();
  const attachments: ImageAttachmentPart[] = [];
  const errors: string[] = [];

  if (/^\/image(?:\s|$)/i.test(trimmed)) {
    const arg = trimmed.replace(/^\/image\s*/i, "");
    const { filePath, prompt } = splitImageCommandArg(arg);
    if (filePath === "") {
      return {
        text: "",
        attachments: [],
        errors: ["usage: /image <path> [prompt]"],
        isImageCommand: true,
      };
    }
    const loaded = loadImageAttachment(filePath, cwd);
    if (loaded.ok === true) attachments.push(loaded.attachment);
    else errors.push(loaded.error);
    return { text: prompt, attachments, errors, isImageCommand: true };
  }

  let cleaned = input;
  const matches = [...input.matchAll(INLINE_IMAGE_TOKEN_RE)];
  if (matches.length === 0) {
    return { text: input, attachments: [], errors: [], isImageCommand: false };
  }

  for (const m of matches) {
    const tokenPath = m[2] ?? "";
    const loaded = loadImageAttachment(tokenPath, cwd);
    if (loaded.ok === true) {
      attachments.push(loaded.attachment);
    } else {
      errors.push(loaded.error);
    }
  }

  cleaned = input
    .replace(INLINE_IMAGE_TOKEN_RE, (_full, lead: string) => lead)
    .replace(/\s{2,}/g, " ")
    .trim();

  return { text: cleaned, attachments, errors, isImageCommand: false };
}

/** Compact chip string rendered on the prompt/status bar for staged images. */
export function formatImageChips(attachments: readonly ImageAttachmentPart[]): string {
  if (attachments.length === 0) return "";
  return attachments.map((a) => `[img: ${a.label}]`).join(" ");
}

/** Build a `ChatMsgContent` payload ready for `runtime.sendMultimodal(...)`. */
export function toChatMsgContent(
  text: string,
  attachments: readonly ImageAttachmentPart[],
): ChatMsgContent {
  if (attachments.length === 0) return text;
  const parts: ChatContentPart[] = [];
  const promptText = text.trim() || "Inspect the attached image(s).";
  parts.push({ type: "text", text: promptText });
  for (const att of attachments) {
    parts.push({
      type: "image",
      media_type: att.mimeType,
      base64: att.data,
      path: att.path,
    });
  }
  return parts;
}
