/**
 * `ast_edit` — structural replace in one file (Tier-3).
 *
 * This mirrors edit.ts's write discipline EXACTLY, because a structural rewrite
 * is strictly more dangerous than an exact-string edit: it RECONSTRUCTS the
 * regions it changes from a pattern the model may never have inspected. So:
 *
 *   1. GuardAction {kind:'fs.write', target:real} via ctx.guard, where `real` is
 *      the symlink-resolved target (`resolveRealTarget`); deny fails.
 *   2. Read the preimage (reject binary; file-not-found -> fail), sha256 it.
 *   3. Require wasRead(ctx, resolved) before trusting the rewrite — the same
 *      read-before-write gate edit.ts puts on its fuzzy rungs (audit finding 2).
 *   4. Compute the rewrite with ast-match.rewriteMatches; count 0 -> fail, no write.
 *   5. On decision 'ask', ctx.approve({kind:'fs.write'}); declined -> fail.
 *   6. Re-read immediately before writing and compare the sha256 to the preimage;
 *      any drift -> HZ_PRECONDITION_FAILED and nothing is written.
 *   7. writeAtomic (atomic-write.ts) -> verify on-disk bytes -> recordChange +
 *      noteRead.
 *
 * The receipt is issued by the loop (core/loop.ts) per tool call, NOT here.
 */

import type { Stats } from "node:fs";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import type { GuardAction, Tool, ToolContext, ToolResult } from "../contracts";
import { tunnelPermissionError } from "../core/guards/defect-tunnel";
import { sha256Hex } from "../core/canon";
import { MAX_MATCHES, MAX_SOURCE_BYTES, langFromPath, rewriteMatches } from "./ast-match";
import { guardEffectivelyAllows } from "../core/guard-g1-wire";
import { captureWorkspaceBinding, isWorkspaceBindingError } from "../core/workspace-binding";
import { isRefused, writeAtomic } from "./atomic-write";
import { withBunMutationDiskCriticalSection } from "../core/effect-r170-bun-mutation-fence";
import { recordChangeGuarded } from "./change-journal";
import { isBinary, relPath, resolveRealTarget } from "./helpers";
import { noteRead, wasRead } from "./read-ledger";

function fail(error: string): ToolResult {
  return { ok: false, output: "", error };
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export const astEditTool: Tool = {
  name: "ast_edit",
  description:
    "Structural replace in one file: match a pattern with metavariables ($NAME / $$$NAME) and substitute them into a replacement template. " +
    "Every occurrence is replaced. Goes through the write guard and the preimage safety check, like edit.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File to edit (a single file)." },
      pat: { type: "string", description: "Structural pattern to match, e.g. 'foo($A)'." },
      out: { type: "string", description: "Replacement template; $NAME / $$$NAME expand to captured text." },
      lang: { type: "string", description: "Optional language or extension hint selecting the lexer family (e.g. rust/rs for lifetimes, py/python/sh/yaml for # comments); default is inferred from the file extension, else C-like." },
    },
    required: ["path", "pat", "out"],
  },

  // NF-072: a mutating tool — an exclusive call is its own barrier in a batch.
  concurrencyClass: "exclusive",

  async execute(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> {
    try {
      if (typeof args.path !== "string" || args.path === "") return fail("path is required");
      if (typeof args.pat !== "string" || args.pat === "") return fail("pat is required");
      if (typeof args.out !== "string") return fail("out is required");

      const pat = args.pat;
      const out = args.out;
      const target = resolveRealTarget(ctx.cwd, args.path, ctx.workspace);
      const resolved = target.requested;
      const real = target.real;
      const rel = relPath(ctx.cwd, resolved);
      const targetNote = real === resolved ? "" : `; resolves to ${real}`;

      // Guard the real target: a structural rewrite through a symlink must be
      // classified on the file whose bytes it replaces.
      const action: GuardAction = { kind: "fs.write", target: real };
      const wsBindingCap = await captureWorkspaceBinding(ctx.workspace);
      if (isWorkspaceBindingError(wsBindingCap)) return fail(wsBindingCap.error);
      const wsBinding = wsBindingCap;
      const decision = await ctx.guard(action);
      if (decision.decision === "deny") {
        return fail(`denied by policy${decision.reason ? `: ${decision.reason}` : ""}`);
      }

      const needsApproval = decision.decision === "ask" && !guardEffectivelyAllows(decision);
      // Do not leak outside-workspace file existence/contents via readFile before user approval.
      let approvedBeforeRead = false;
      if (needsApproval && !target.inside) {
        const approved = await ctx.approve(
          { title: `AST edit ${rel}`, detail: `AST edit outside workspace${targetNote}`, kind: "fs.write" },
          action,
        );
        if (!approved) return fail("declined by user");
        approvedBeforeRead = true;
      }

      let before: string;
      let preimageSha256: string;
      let expectedLeaf: { dev: Stats["dev"]; ino: Stats["ino"] };
      let expectedParent: { dev: Stats["dev"]; ino: Stats["ino"] };
      try {
        const leaf = await lstat(real);
        expectedLeaf = { dev: leaf.dev, ino: leaf.ino };
        const parent = await lstat(path.dirname(real));
        expectedParent = { dev: parent.dev, ino: parent.ino };
        const buf = await readFile(real);
        if (isBinary(buf)) return fail(`binary file (contains a NUL byte): ${rel}`);
        before = buf.toString("utf8");
        preimageSha256 = sha256Hex(before); // the preimage this call read
      } catch {
        return fail(`file not found: ${rel}`);
      }

      // Read-before-write (audit finding 2), as in edit.ts: a structural rewrite
      // reconstructs regions the model may not have inspected, so the session
      // must have READ the file before it can be trusted to rewrite it.
      if (!wasRead(ctx, real)) {
        return fail(
          `HZ_PRECONDITION_FAILED: ast_edit refused: this session has not read ${rel} — ` +
            `a structural rewrite reconstructs regions the model may not have inspected; read ${rel} and edit again`,
        );
      }

      // Lexical family from the lang hint, else the file extension (Rust
      // lifetimes, Python/shell `#` comments and `//` floor division). The real
      // target's extension is the one whose bytes are rewritten.
      const lang = typeof args.lang === "string" && args.lang !== "" ? args.lang : langFromPath(real);
      const rewrite = rewriteMatches(before, pat, out, { lang });
      // A rewrite that cannot be COMPLETE and CORRECT must fail loudly, never
      // report success for a partial or unscanned file.
      if (rewrite.skipped === "pattern-too-large") {
        return fail("pattern is too large for the structural matcher (nothing written)");
      }
      if (rewrite.skipped === "budget") {
        return fail(
          `refused: the pattern exceeded the structural matcher's work budget on ${rel} (too many '$$$' holes or too ambiguous); nothing written. Make the pattern more specific.`,
        );
      }
      if (rewrite.skipped !== null) {
        return fail(
          `skipped: ${rel} is too large for the structural matcher (limit ${MAX_SOURCE_BYTES} bytes / token cap); nothing written`,
        );
      }
      if (rewrite.truncated) {
        return fail(
          `refused: more than ${MAX_MATCHES} structural matches in ${rel}; a partial rewrite would leave the file inconsistent (nothing written). Narrow the pattern.`,
        );
      }
      if (rewrite.lexIssues > 0) {
        return fail(
          `refused: ${rel} has ${rewrite.lexIssues} string literal(s) the built-in lexer cannot close on one line ` +
            `(language-specific quoting?); structural rewrite could mis-pair code (nothing written). ` +
            `Pass lang or use edit.`,
        );
      }
      if (rewrite.count === 0) {
        return fail(`no structural match for the pattern in ${rel} (nothing written)`);
      }
      const after = rewrite.text;

      if (needsApproval && !approvedBeforeRead) {
        const approved = await ctx.approve(
          {
            title: `AST edit ${rel}`,
            detail: `${rewrite.count} replacement(s)${targetNote}`,
            kind: "fs.write",
          },
          action,
        );
        if (!approved) return fail("declined by user");
      }

      // Cross-process (core/effect-r170-bun-mutation-fence.ts): workspace R170 fence
      // + per-target lock verify -> write -> journal is one critical section per target file,
      // taken AFTER approval. A second process that changed the file first is caught by the check below, never clobbered.
      const locked = await withBunMutationDiskCriticalSection(ctx.workspace, real, async (): Promise<ToolResult | undefined> => {
        // Preimage check immediately before the write: a file changed during the
        // guard/approval window is a conflict, and nothing is written (docs/09 §8.2).
        let actualSha256: string;
        try {
          actualSha256 = sha256Hex((await readFile(real)).toString("utf8"));
        } catch {
          actualSha256 = "unreadable";
        }
        if (actualSha256 !== preimageSha256) {
          return fail(
            `HZ_PRECONDITION_FAILED: ast_edit refused: preimage changed: ${rel} ` +
              `(expected sha256 ${preimageSha256}; actual sha256 ${actualSha256}; changedBy unknown)`,
          );
        }

        // Ruling 1058/1062: pass preimage-time leaf + parent pins into writeAtomic.
        const outcome = await writeAtomic(real, after, ctx, real, wsBinding, expectedLeaf, expectedParent);
        if (isRefused(outcome)) return fail(outcome.refusal);
        const verified = (await readFile(real)).toString("utf8") === after;
        if (!verified) return fail(`verification failed: ${rel} does not match the intended content`);

        // D-4: journal the real target (see write.ts).
        await recordChangeGuarded(ctx.sessionId, {
          path: real,
          workspace: ctx.workspace,
          rel,
          before,
          afterSha256: sha256Hex(after),
          at: Date.now(),
          tool: "edit",
        });
        noteRead(ctx, real);

        return undefined;
      }).catch((e: unknown) => {
        tunnelPermissionError(e);
        return fail(msg(e));
      });
      if (locked !== undefined) return locked;

      return { ok: true, output: `Replaced ${rewrite.count} structural match(es) in ${rel}` };
    } catch (e) {
      tunnelPermissionError(e);
      return fail(msg(e));
    }
  },
};
