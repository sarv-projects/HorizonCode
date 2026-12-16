/**
 * watch-comments.ts — E-5 pure scan (ruling **1275**).
 *
 * Stolen per HorizonCode's `FileWatcher.get_ai_comments`
 * (`HorizonCode core): one-liner comments (`#`, `//`,
 * `--`, `;+`) whose payload either starts with the word `ai` or ends with
 * `ai` / `ai!` / `ai?` (case-insensitive). A trailing `!` requests changes,
 * `?` asks a question, and bare `ai` draws attention without an action.
 *
 * This module is the PURE part only — text in, matches out. The fs.watch
 * daemon that feeds changed files into a turn (HorizonCode's `FileWatcher`) is a
 * separate, later slice; nothing here watches, polls, or dispatches.
 */

export type AiCommentAction = "!" | "?";

export interface AiComment {
  /** 1-based line number. */
  line: number;
  /** Comment text from its marker to end-of-line, trimmed (HorizonCode `comment`). */
  comment: string;
  /** `"!"` change request, `"?"` question, `null` = bare attention marker. */
  action: AiCommentAction | null;
}

/**
 * HorizonCode's pattern, deduplicated: marker, then payload starting with the word
 * `ai`, or any payload ending with `ai`/`ai!`/`ai?` at end-of-line.
 */
export const AI_COMMENT_PATTERN = /(?:#|\/\/|--|;+) *(?:ai\b.*|.*\bai[?!]?) *$/i;

function actionForComment(comment: string): AiCommentAction | null {
  const payload = comment.replace(/^[\/#;-]+/, "").trim().toLowerCase();
  if (payload.startsWith("ai!") || payload.endsWith("ai!")) return "!";
  if (payload.startsWith("ai?") || payload.endsWith("ai?")) return "?";
  return null;
}

/** Every AI-marker comment in `content`, in file order. */
export function scanAiComments(content: string): AiComment[] {
  if (typeof content !== "string" || content === "") return [];
  const out: AiComment[] = [];
  const lines = content.split(/\r\n|\n|\r/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as string;
    const match = AI_COMMENT_PATTERN.exec(line);
    if (match === null) continue;
    const comment = (match[0] ?? "").trim();
    if (comment === "") continue;
    out.push({ line: i + 1, comment, action: actionForComment(comment) });
  }
  return out;
}

/**
 * Matches plus the aggregate action: the LAST action-bearing comment wins
 * (HorizonCode overwrites `has_action` per line; a later bare `ai` does not clear
 * an earlier `!`/`?`).
 */
export function extractAiComments(content: string): { comments: AiComment[]; action: AiCommentAction | null } {
  const comments = scanAiComments(content);
  let action: AiCommentAction | null = null;
  for (const c of comments) {
    if (c.action !== null) action = c.action;
  }
  return { comments, action };
}
