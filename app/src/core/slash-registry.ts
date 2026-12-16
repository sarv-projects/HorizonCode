/**
 * slash-registry.ts — built-in slash command metadata (docs/33 §5.19 partial).
 *
 * Single source for `/help`, Tab completion (`BUILTIN_COMMANDS`), and custom-command shadowing.
 */

/** One built-in slash command row for help and (later) palette/completion. */
export interface SlashCommandRow {
  /** What the user types, including `/`. */
  usage: string;
  /** Short human description. */
  description: string;
  /** Primary name without `/` (for matching). */
  name: string;
  aliases?: readonly string[];
}

export const BUILTIN_SLASH_REGISTRY: readonly SlashCommandRow[] = [
  { name: "help", usage: "/help", description: "this list", aliases: ["?"] },
  { name: "auth", usage: "/auth", description: "configure provider credentials (interactive setup wizard)", aliases: ["login"] },
  { name: "palette", usage: "/palette [query]", description: "ranked slash commands (scrollback print; fullscreen overlay + Ctrl+P)", aliases: ["commands"] },
  { name: "transcript", usage: "/transcript", description: "open this chat in $PAGER (plain text)" },
  { name: "new", usage: "/new", description: "start a fresh session" },
  { name: "model", usage: "/model [name]", description: "show or switch the model" },
  { name: "models", usage: "/models", description: "list models for the current provider (registry + catalog)" },
  { name: "files", usage: "/files", description: "tools the assistant can use" },
  { name: "context", usage: "/context", description: "what the next request will carry" },
  {
    name: "unknown",
    usage: "/unknown [inspect <id>|reconcile [--probe]|export]",
    description: "UNKNOWN effects: list, inspect receipt, observe-only reconcile, read-only probe, export evidence JSON",
  },
  { name: "plan", usage: "/plan [on|off]", description: "toggle plan mode (writes are staged)" },
  {
    name: "mode",
    usage: "/mode [name]",
    description: "show or set the permission mode: default, plan, accept-edits, read-only, bypass-permissions",
  },
  {
    name: "autonomy",
    usage: "/autonomy [preset]",
    description: "scrollback autonomy ladder (presets + modes); set by preset id or permission mode name",
  },
  { name: "changes", usage: "/changes", description: "review staged changes and diffs" },
  { name: "apply", usage: "/apply", description: "write the staged changes" },
  { name: "discard", usage: "/discard", description: "drop the staged changes" },
  {
    name: "fork",
    usage: "/fork [n]",
    description: "branch this chat into a new session (n = checkpoint number, else everything so far)",
  },
  {
    name: "sessions",
    usage: "/sessions [query]",
    description: "recent sessions, or FTS search over titles and user prompts (resume with hzcode --resume <id>)",
  },
  { name: "rename", usage: "/rename <title>", description: "retitle this session" },
  { name: "retry", usage: "/retry", description: "drop the last reply and ask the same question again" },
  { name: "theme", usage: "/theme [name]", description: "dark, light, auto or mono (live picker when no arg; NO_COLOR respected)", aliases: ["themes"] },
  { name: "effort", usage: "/effort [off|low|medium|high|max]", description: "show, set, or cycle reasoning effort (alias /variant; Ctrl+T)", aliases: ["variant"] },
  { name: "mcp", usage: "/mcp [name|refresh [name]]", description: "toggle MCP servers, or refresh kernel-listed schemas" },
  { name: "agent", usage: "/agent [profile]", description: "view or switch agent profile" },
  { name: "config", usage: "/config [key [value]]", description: "inspect or update HorizonCode configuration" },
  { name: "stash", usage: "/stash [text|list|pop|clear]", description: "save, list, or restore drafted prompts" },
  { name: "think", usage: "/think", description: "show the last reasoning block (rich mode)" },
  { name: "tasks", usage: "/tasks", description: "inspect active task board and WIP status (WIP=1)" },
  { name: "stats", usage: "/stats", description: "message, tool call and token counts for this chat" },
  { name: "tokens", usage: "/tokens", description: "per-chunk context cost table with $ estimates and hints" },
  { name: "learn", usage: "/learn [chapter]", description: "list or read one knowledge-base chapter (under .hz/state/learn)" },
  { name: "goal", usage: "/goal [statement|achieved|abandoned|blocked]", description: "show or set this session's goal (hz.goal.updated)" },
  { name: "trust", usage: "/trust", description: "folder-trust status and digests for this workspace" },
  { name: "settings", usage: "/settings", description: "effective config and sources (secrets masked)" },
  { name: "graph", usage: "/graph", description: "ASCII curator proposal graph (growth store)" },
  {
    name: "export",
    usage: "/export [json|html|hzs]",
    description: "write the chat to .hz/exports (html: receipt chain; hzs: portable archive v1, export only)",
  },
  { name: "copy", usage: "/copy", description: "copy the last answer to the clipboard (terminal OSC 52)" },
  { name: "rewind", usage: "/rewind [n]", description: "list checkpoints; n restores the files changed since one" },
  {
    name: "worktree",
    usage: "/worktree",
    description: "hz sibling worktree pool status (reuse with hzcode --worktree <name>; not kernel leases)",
  },
  {
    name: "snapshot",
    usage: "/snapshot",
    description: "workspace capture honesty (S-50 disabled; SNAPSHOT_CAPTURE_UNAVAILABLE; /rewind for message scope)",
  },
  {
    name: "memory",
    usage: "/memory",
    description: "which instruction files (AGENTS.md, CLAUDE.md, ...) are loaded (alias /instructions)",
    aliases: ["instructions"],
  },
  { name: "init", usage: "/init", description: "draft an AGENTS.md for this repo (staged; you review it, then /apply)" },
  { name: "focus", usage: "/focus", description: "toggle quiet focus mode (hide verbose tool output)" },
  { name: "btw", usage: "/btw <question>", description: "ask a side question without derailing the main thread" },
  { name: "skill", usage: "/skill [list|save <name> [description]]", description: "list or save reusable workspace skills" },
  { name: "commit", usage: "/commit [message]", description: "preview, or selectively commit, agent-only changes (kernel git.commit)" },
  { name: "status", usage: "/status", description: "show session, kernel, model, and reconcile status" },
  { name: "notify", usage: "/notify [bell|desktop|status|off]", description: "configure turn-completion notifications" },
  { name: "reconcile", usage: "/reconcile [--probe]", description: "inspect and reconcile UNKNOWN effects (observe-only)" },
  { name: "connect", usage: "/connect [provider]", description: "connect an AI provider (API key or local) live without restarting" },
  { name: "effort", usage: "/effort [off|low|medium|high|max]", description: "set or cycle reasoning effort variant (alias /variant)" },
  { name: "variant", usage: "/variant [off|low|medium|high|max]", description: "set or cycle model reasoning variant" },
  { name: "stash", usage: "/stash [text|pop|list|clear]", description: "stash, list, or restore an in-progress prompt draft" },
  { name: "mcp", usage: "/mcp [name|refresh [name]]", description: "inspect/toggle MCP servers, or refresh kernel-listed schemas" },
  { name: "agent", usage: "/agent [default|explore|plan|review|never]", description: "inspect or switch active agent profile" },
  { name: "config", usage: "/config", description: "inspect active HorizonCode provider, model, trust, and config posture" },
  { name: "image", usage: "/image <path> [prompt]", description: "attach an image file to the next message" },
  { name: "exit", usage: "/exit", description: "leave (Ctrl+D also works)", aliases: ["quit"] },
];

/** Built-in slash names (primary + aliases) for completion and command-file shadowing. */
export function builtinSlashCommandNames(): readonly string[] {
  const names = new Set<string>();
  for (const row of BUILTIN_SLASH_REGISTRY) {
    names.add(row.name);
    for (const alias of row.aliases ?? []) names.add(alias);
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

/** Rows for `printHelp`: `[usage, description]`. */
export function builtinSlashHelpRows(): Array<[string, string]> {
  return BUILTIN_SLASH_REGISTRY.map((r) => [r.usage, r.description]);
}
