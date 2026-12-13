/**
 * cli-approve.ts — stdin approval callback for guard `ask` decisions in
 * non-TUI CLI verbs (ruling **1313**). TTY stdin prompts `[y/N]` (default
 * deny); non-TTY stdin declines without prompting. The line reader is
 * injected so tests stay hermetic.
 */

import type { ApprovalHandler, ApprovalRequest } from "../contracts";

export type CliApproveReadLine = (prompt: string) => Promise<string>;

export function makeCliApprove(readLine: CliApproveReadLine, stdinIsTty: boolean): ApprovalHandler {
  return async (req: ApprovalRequest): Promise<boolean> => {
    if (!stdinIsTty) return false;
    const detail = req.detail !== undefined && req.detail !== "" ? ` — ${req.detail}` : "";
    let answer: string;
    try {
      answer = await readLine(`${req.title}${detail} [y/N] `);
    } catch {
      return false;
    }
    return /^y(es)?$/i.test(answer.trim());
  };
}

/** Default TTY approve over process stdin/stdout readline. */
export async function cliApproveFromStdin(req: ApprovalRequest): Promise<boolean> {
  if (process.stdin.isTTY !== true) return false;
  const { createInterface } = await import("node:readline");
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const approve = makeCliApprove(
      (prompt) => new Promise<string>((resolve) => rl.question(prompt, resolve)),
      true,
    );
    return await approve(req);
  } finally {
    rl.close();
  }
}
