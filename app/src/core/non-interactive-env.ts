/**
 * non-interactive-env.ts — standard non-interactive defaults for spawned agent commands.
 *
 * Prevents git, credential managers, editors, pagers, pip, apt, and npm from
 * hanging indefinitely waiting for TTY prompts inside headless shell executions.
 */

export const NON_INTERACTIVE_ENV: Readonly<Record<string, string>> = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "true",
  GIT_EDITOR: "true",
  GIT_SEQUENCE_EDITOR: "true",
  GCM_INTERACTIVE: "never",
  PIP_NO_INPUT: "1",
  PIP_PROGRESS_BAR: "off",
  CARGO_TERM_PROGRESS_WHEN: "never",
  NPM_CONFIG_YES: "true",
  DEBIAN_FRONTEND: "noninteractive",
  PAGER: "cat",
  GIT_PAGER: "cat",
  GH_PAGER: "cat",
  LESS: "-FRX",
  NO_COLOR: "1",
  COLORTERM: "",
};

/**
 * Overlay non-interactive defaults onto `baseEnv` without overriding any key
 * already explicitly set in `baseEnv` (unless `force` is true).
 */
export function applyNonInteractiveEnv(
  baseEnv: Record<string, string>,
  opts: { force?: boolean } = {},
): Record<string, string> {
  const out: Record<string, string> = { ...baseEnv };
  for (const [k, v] of Object.entries(NON_INTERACTIVE_ENV)) {
    if (opts.force || out[k] === undefined || out[k] === "") {
      out[k] = v;
    }
  }
  return out;
}
