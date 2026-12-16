/**
 * EffectHost kernel-route honesty (ruling **285**) — doctor + require-mode gate.
 */

import {
  classifyShellKernelRouteMiss,
  editArgsEligibleForKernelRoute,
  effectHostKernelMode,
  effectHostNoAmbientCompoundShellRefusal,
  effectHostNoAmbientShapeIneligibleMutationRefusal,
  shellArgsEligibleForKernelRoute,
  shellKernelRouteMissRequireDetail,
  writeArgsEligibleForKernelRoute,
} from "./effect-kernel-mutation-route";
import {
  applyPatchArgsEligibleForKernelRoute,
  applyPatchProjectionMissRequireDetail,
  astEditArgsEligibleForKernelRoute,
  astEditProjectionMissRequireDetail,
  type ApplyPatchProjectionMissReason,
  type AstEditProjectionMissReason,
} from "./effect-kernel-tool-projection";
import { effectHostEditRepairEnabled } from "./effect-host-edit-repair";
import {
  effectHostMcpInvokeAmbientRefusal,
  effectHostMcpInvokeMutatingRefusal,
} from "./effect-host-mcp-invoke";
import { isMcpToolName } from "./mcp/registry";

export {
  EFFECT_HOST_KERNEL_MCP_INVOKE_MUTATING_REFUSED_NOTICE,
  EFFECT_HOST_KERNEL_MCP_READONLY_AMBIENT_REFUSED_NOTICE,
  effectHostMcpInvokeAmbientRefusal,
  effectHostMcpInvokeMutatingRefusal,
  effectHostMcpReadOnlyStrictEnabled,
} from "./effect-host-mcp-invoke";

const APPLY_PATCH_FIRST_HIT_RESIDUAL =
  "Bun apply_patch position-ordered first-hit score fuzz when qualifying scores differ routes under HZ_EFFECT_HOST_EDIT_REPAIR=1 (**1231**); without repair remains Bun-only under require (**685** names `bun_first_hit_score_fuzz`); tied-equal qualifying band uses first-hit tied Levenshtein (**687**)";

const EDIT_REPAIR_FIX_LINE =
  "export HZ_EFFECT_HOST_EDIT_REPAIR=1   # kernel fs.edit relative-indent, trim three-way, anchored unique line patch (opt-in) + apply_patch unique dominant score ≥0.97 Δ0.08 and Levenshtein ≥0.66 (first-hit score fuzz remains Bun-only)";

/** Prototype trust spine — recommend require when not already on honesty gate (ruling **313**). */
export const EFFECT_HOST_PROTOTYPE_HONESTY_REQUIRE_DETAIL =
  "prototype trust spine: HZ_EFFECT_HOST_KERNEL=require refuses Bun-owned mutations that cannot kernel-route; " +
  "HZ_VERIFY_POSTIMAGE_REPLAY auto-enables at session verify when require is set (ruling **301**) — not full Rust observe for all tools";

export function effectHostPrototypeHonestyRecommendRequire(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const mode = effectHostKernelMode(env);
  return mode !== "require";
}

export function effectHostPrototypeHonestyDoctorHint(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  if (!effectHostPrototypeHonestyRecommendRequire(env)) return undefined;
  return `${EFFECT_HOST_PROTOTYPE_HONESTY_REQUIRE_DETAIL}; run hzcode doctor --fix effect.host`;
}

function effectHostEditRepairFixLines(
  env: Record<string, string | undefined> = process.env,
): string[] {
  if (effectHostEditRepairEnabled(env)) {
    return ["HZ_EFFECT_HOST_EDIT_REPAIR already enables kernel apply_patch fuzzy rungs (incl. dominant score)"];
  }
  return [EDIT_REPAIR_FIX_LINE];
}

export const EFFECT_HOST_KERNEL_NO_AMBIENT_FALLBACK_NOTICE =
  "[effect-host-kernel] HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK=1: refused — unrouted mutation would fall back to ambient Bun";

/**
 * P0-1 / ruling **997**: under EffectHost `=default`/`=1`, unrouted mutations
 * always refuse ambient Bun — `HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK=0` cannot
 * reopen silent fallback. Explicit `=1` / `HZ_EFFECT_HOST_STRICT=1` still
 * enable the gate when EffectHost is off (test helpers).
 */
export function effectHostNoAmbientFallbackEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const mode = effectHostKernelMode(env);
  if (mode === "default" || mode === "opt-in") return true;
  return env.HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK === "1" || env.HZ_EFFECT_HOST_STRICT === "1";
}

/**
 * Code Mode + EffectHost opt-in (**971**, restored **1108**). When set,
 * `code_mode` may run under EffectHost-on/`=require` as nested orchestration
 * (tools.call still hits Guard + kernel routes). Child spawn remains Bun
 * sandbox `spawnOwned` — not kernel `process.spawn` OwnerLog.
 */
export function codeModeEffectHostEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = ("HZ_CODEMODE_EFFECT_HOST" in env
    ? env.HZ_CODEMODE_EFFECT_HOST
    : process.env.HZ_CODEMODE_EFFECT_HOST)?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export function effectHostNoAmbientFallbackRefusal(
  tool: string,
  kernelRouted: boolean,
  env: Record<string, string | undefined> = process.env,
  args?: Record<string, unknown>,
): string | undefined {
  const mode = effectHostKernelMode(env);
  if (mode !== "default" && mode !== "opt-in") return undefined;
  if (!effectHostNoAmbientFallbackEnabled(env)) return undefined;
  if (kernelRouted) return undefined;
  // Mirror the require-mode boundary: only explicitly local, non-host-effect
  // tools may run ambiently. Never-routable and newly registered tools must
  // not slip through the strict default gate (code_mode included — **997**).
  if (REQUIRE_LOCAL_ONLY_TOOLS.has(tool)) return undefined;
  // Ruling **1115**: registry-only preview status/stop + shell_session close
  // match preflight carves (**1106**/**1109**) so untrusted-kernel fallback
  // does not refuse them after preflight admitted.
  if (tool === "preview") {
    const action = typeof args?.action === "string" ? args.action.trim() : "";
    if (action === "status" || action === "stop") return undefined;
  }
  if (tool === "shell_session") {
    const modeArg = typeof args?.mode === "string" ? args.mode.trim() : "";
    if (modeArg === "close") return undefined;
  }
  // Ruling **1107**: agent nested loop inherits EffectHost; not an ambient FS
  // spawn. Still not process.spawn OwnerLog.
  if (tool === "agent") return undefined;
  // Ruling **1114**: best_of_n race orchestration; worktree shell goes through
  // the shell tool (EffectHost refuse/route). Not process.spawn / worktree OwnerLog.
  if (tool === "best_of_n") return undefined;
  // Ruling **1108**: code_mode admit under HZ_CODEMODE_EFFECT_HOST=1 only.
  if (tool === "code_mode" && codeModeEffectHostEnabled(env)) return undefined;
  return `${EFFECT_HOST_KERNEL_NO_AMBIENT_FALLBACK_NOTICE} (${tool})`;
}

export type EffectHostDoctorPosture = {
  mode: "off" | "opt-in" | "default" | "require";
  detail: string;
  hint: string;
};

export function effectHostDoctorPosture(env: Record<string, string | undefined> = process.env): EffectHostDoctorPosture {
  const mode = effectHostKernelMode(env);
  const mcpStrictPosture =
    "read-only mcp.invoke refused under =default/=1 (**956**; HZ_EFFECT_HOST_MCP_READONLY_STRICT=0 does not restore ambient invoke)";
  const fallbackPosture = effectHostNoAmbientFallbackEnabled(env)
    ? "unrouted mutations refuse instead of Bun-fallback (EffectHost-on always; =0 cannot reopen — **997**)"
    : "kernel-unavailable mutations can still reach Bun when EffectHost is off";
  const covered =
    "kernel `effect.execute` covers eligible workspace `write` (path+content), `edit` (exact old→new, no anchors), " +
    "argv-only `shell` (no shell metachar/interpreter), one-step Add/exact-Update/Delete/exact-Move `apply_patch`, " +
    "and literal or metavar `ast_edit` (incl. variadic `$$$` when shape-eligible): one unique site via kernel fs.edit or complete one-file multi-site rewrite via one preimage-pinned atomic kernel fs.write (ruling 353); " +
    "multi-file exact Add/Update/Move/Delete `apply_patch` via reduced kernel `fs.batch` of exact `fs.write`/`fs.edit`/`fs.rename`/`fs.delete` (rulings 539, 548, 552, 553, 630, 631; not full patch parity)";
  const repairResidual = effectHostEditRepairEnabled(env)
    ? `kernel fs.edit + apply_patch projection: trim/newline + fs.edit relative-indent replacement rebase (**345**), reindented trim three-way and unique anchored line-patch (**347**) + trimEnd + per-line trim + per-line unicode-fold line-windows (**335**/**337**/**339**) + apply_patch trimEnd + per-line trim (3-way merge) + relative-indent + unicode-fold + unique line-patch anchors + unique dominant score (≥0.97, Δ0.08) + unique max-score Levenshtein (≥0.66) when \`HZ_EFFECT_HOST_EDIT_REPAIR=1\`; ${APPLY_PATCH_FIRST_HIT_RESIDUAL}`
    : `kernel repair + apply_patch trim/indent/fold/Levenshtein rungs off unless \`HZ_EFFECT_HOST_EDIT_REPAIR=1\`; fuzz-needed patches stay Bun-owned at kernel route; ${APPLY_PATCH_FIRST_HIT_RESIDUAL}`;
  const shellResidual =
    "shell: argv-only simple commands may kernel-route via hz-sandbox-exec when helper resolves (**675**); `HZ_SANDBOX_REQUIRE=1`/`HZ_SHELL_EXEC_REQUIRE_WRAP=1` refuse bare kernel argv when helper missing (**732** — doctor `kernel.shell.exec`); compound/interpreter/metachar refused when EffectHost on (**652**); finite `timeoutMs` (1000..600000) is OwnerLog-eligible (**997**; invalid timeout still refuses — **957**); an unrouted simple shell and a thrown kernel error are final under `=default`/`=1` (**958**); reduced OwnerLog postimages `rm`/`rm -f`/`touch`/`mkdir -p`/`cp`/`mv`/`ln`/`ln -s`/octal `chmod`/`install -d`/`tee`/`tee -a`/`tee -i`/`sponge` (**669**/**686**/**961**/**997**/**1000**/**1005**/**1232**/**1235**/**1236**/**1247**/**1259**); `arbitrary_fs`, `likely_net`, and `unknown` argv refused before spawn (**967**/**968**); reduced shell paths that resolve outside the sandbox, including a symlink, are refused before spawn (**969**); reduced `cp`/`touch`/`rm`/`mv`/`install`/`install -d`/`mkdir`/`mkdir -p`/`rmdir`/`truncate`/`tee`/`tee -a`/`tee -i`/`sponge`/`ln`/`ln -s`/`chmod` run in-kernel when `HZ_EFFECT_HOST_IN_KERNEL_FS` is default-on (**970**/**971**/**997**/**1000**/**1005**/**1232**/**1247**/**1259**); nested OwnerLog observe budgets 12/256 (**1003**); `HZ_EFFECT_HOST_KERNEL_EXTENDED` refuse-by-default for mcp.invoke/hook.exec (**971**); never shell-net enforced";
  const multiChunkResidual =
    "apply_patch residual: a same-file exact multi-hunk Update can collapse into ONE preimage-pinned atomic kernel fs.write (ruling **353**); " +
    "multi-file exact Add/Update/Move/Delete plans route via reduced kernel `fs.batch` under one OwnerLog lock (rulings 539, 548, 552, 553, 630, 631 — not full patch parity); " +
    "fuzzy/ambiguous plans still refuse BEFORE any mutation (ruling **349**); " +
    "ambiguous context / below-threshold or tied Levenshtein chunks remain Bun-owned if the user explicitly permits ambient mode; " +
    "single-step unique exact/EOF-anchored chunk → one kernel fs.edit when on-disk bytes resolve";
  const shapeMutationResidual =
    "write/edit/apply_patch/ast_edit: shape-ineligible args refused when EffectHost is on (`=1`/`=default`/`=require`) — no ambient Bun fallback (**667**/**937**); untrusted write/edit/apply_patch refused under `=default`/`=1` (**953**); Bun-only fuzz with a trusted kernel still Bun under non-require";
  const ambientResidual =
    "ambient residual: never-routable tools refused when EffectHost is on (`=1`/`=default`/`=require`) before Guard (**649**/**653**; preview status/stop registry-only + preview.start/stop OwnerLog under EXTENDED **1106**/**1107**/**1147**/**1149**/**1155** (tool-path start; EffectHost-on requires OwnerLog); shell_session close registry-only **1109** + start/write/resize/close OwnerLog under EXTENDED **1116**/**1118**/**1119**/**1120**/**1122**/**1124**/**1128**/**1138**/**1139**/**1142**/**1144**/**1145**/**1146**/**1149**/**1155**/**1210** — native posix_openpt (+SIGWINCH after winsize; Bun surfaces sigwinchSent; tool-path start/write/resize/close; EffectHost-on start requires OwnerLog) then `script` else piped (`HZ_NO_PTY=1`/`HZ_PTY_BACKEND=pipe` forces piped; Windows OwnerLog piped-only — no ConPTY **1210**/**1249** (`shellSessionWindowsConPtyIsOwnerLog` always false); Bun ambient win32 never claims script PTY **1212**); agent nested loop inherits EffectHost **1107** — not process.spawn OwnerLog; `best_of_n` race orchestration admits **1114** (worktree via shell tool; not worktree OwnerLog); `code_mode` admits under `HZ_CODEMODE_EFFECT_HOST=1` **1108** + createRuntime default when unset **1110**/**1112** — OwnerLog detach spawn under EXTENDED+KernelClient **1223** + framed E2E **1224** (EffectHost-off ambient Bun spawnOwned); kernel `process.spawn` wait under EXTENDED **1217** + Bun helper **1218** + detach/write/close **1220** + detach env **1221** + spawn.read **1222** + bun/node runner carve **1223**; mutating `mcp.invoke` refused under EffectHost-on ambient Bun (**721**/**977**; EXTENDED metadata-admit **983**/**985** or config-argv stdio execute **986**/**987** via `tryKernelMcpOnEffectHostRefuse` with env/cwd forward **988**, tools/list oneshot **989**, McpManager kernel listOnly schema register **990** + oneshot caller **991** + persistent stdio session **996** + list_changed drain/poll **998** + sticky generation **1100** + push-wake stamp/watch **1105**/**1211** + resources/prompts list_changed drain **1125** + listChangedMethod **1130**/**1131**/**1134** + method-gated tools refresh **1132** + listKind resources/prompts **1135**/**1140**/**1141**/**1148** report — ambient Bun stay suppressed; not a full MCP client subscription); read-only mcp.invoke refused under `=default`/`=1` even if HZ_EFFECT_HOST_MCP_READONLY_STRICT=0 (**956**); MCP stdio server spawn/reconnect refused under EffectHost-on (**702**/**977**); `undo` kernel-routes (**650**); user hooks suppressed whenever EffectHost is on (**651**/**666**/**976** — ambient Bun; EXTENDED + stdin kernel-routes hooks.json via `tryKernelHookExecRoute` **982**/**984**); compound/interpreter shell refused when EffectHost is on (**652**); mixed-score first-hit fuzz refused under require (**687**); grow --apply/--dream/consolidation + hzcode share + TUI /export/.hzs + review-fork job OwnerLog under EffectHost **1157**/**1158**/**1159**/**1160**/**1163**/**1164**/**1165** + replay outPath refuse **1161** + dream library refuse **1162** + preds/spill library refuse/skip **1167**/**1168** + oauth refresh.gen skip **1170** + catalog cache refuse **1171** + trust-store refuse **1172** + user-config theme/notify refuse **1173** + onboarding-seen OwnerLog **1174** + saveUserEnvVar refuse **1175** + session-location OwnerLog **1176** + TUI prefs refuse **1177** + TUI draft/handoff OwnerLog **1178** + analytics skip **1179** + oauth credential-db refuse **1180** + request-dump skip **1181** + human-key create refuse **1182** + H2H/ratchet refuse **1183** + batch-job mutate refuse **1184** + session-goal/skill refuse **1185** + durable-todos skip **1186** + verification/unknown refuse **1187** + markdown transcript skip **1188** + blob/saved-allows refuse **1189** + checkpoint append refuse **1190** + SpendLedger refuse **1191** + MEMORY/auto-dream refuse **1192** + journal/codemode-kv refuse **1193** + repo-map/symbol-graph refuse **1194** + shell-bg/CDP refuse **1195** + batch-cfg/eval-seed/MCP-materialize refuse **1196** + eval-run metrics/approval refuse **1197** + grow mkdir/journal skip + bench merge early refuse **1198** + OAuth store early refuse **1199** + compaction skip **1200** + curator/archive refuse **1201** + postmortem refuse **1202** + review-fork journal refuse **1203** + harness gitignore/legacy migrate skip **1204** + spawn-ledger skip **1205** + egress audit disk skip **1206**; remaining ambient infrastructure still named (**1207**/**1213**/**1214**/**1215**): SessionStore SQLite mutators (Bun R170 fence **1007**–**1010**; `sessionStoreMutationIsOwnerLog` always false **1228**/**1252**; OwnerLog still OPEN), jsonl-append/jsonl-chain-head primitives (spine Bun JSONL — not product OwnerLog **1214**; `jsonlAppendIsOwnerLog` always false **1253**; `jsonlChainHeadIsOwnerLog` always false **1262**), kernel control/receipt writers + effect-ledger/reconcile-latch (spine Bun — not OwnerLog **1215**; `effectLedgerWriteIsOwnerLog` always false **1254**; `reconcileLatchWriteIsOwnerLog` always false **1261**), apply-patch Bun execute refused (**1208**; fence last-resort closed) + code_mode ambient mkdir skip **1209** + Windows shell_session piped honesty **1210** + MCP list_changed stamp mkdir skip **1211** + Bun win32 shell_session PTY honesty **1212** + hermetic TLS CA refuse **1216** + process.spawn OwnerLog EXTENDED **1217**/**1218**/**1220**/**1221**/**1222** + code_mode OwnerLog detach **1223** + framed E2E **1224** + OwnerLog write-chain **1225** + runner OwnerLog materialize **1226**; Landlock+Bun real-sandbox code_mode runner crash residual named **1225** — SessionStore SQLite / Windows ConPTY / full MCP client subscription OwnerLog still OPEN; universal P0-1 still OPEN";
  const astResidual =
    "ast_edit residual: shape-ineligible args refuse under `=default`/`=1` (**937**); variadic `$$$` kernel-routes only when rewriteMatches unique-projects to one old→new; " +
    "unrouted shape-eligible ast_edit (projection miss or kernel-unavailable unique/multi plan) refuses under `=default`/`=1` (**945**/**952**) — no ambient Bun rewrite; " +
    "multi-match / lexer / truncation projection misses are also refused under `=require` with named reason (**322**)";
  const residual =
    `Bun still owns write/edit/shell when unset; ${multiChunkResidual}; ${astResidual}; ${shellResidual}; ` +
    `${shapeMutationResidual}; ${ambientResidual}; kernel routes Delete/Move (exact single-chunk and multi-file batch) when routed; ${repairResidual}`;
  const runtimeSpineNote =
    "createRuntime on Linux may set =require when the trusted Rust kernel is active (**540**), else =default when sandbox wrap is active, or honor user config `effectHostKernel` / autonomy=regulated (**340**/**630** — doctor still reports off here without export/probe); " +
    "may default HZ_SANDBOX_NETNS=1 when userns/netns/CAP probe ok (**672** — product CREATE advisory only; TLS MITM E2E OPEN; never shell-net enforced); not full EffectHost";
  if (mode === "off") {
    return {
      mode: "off",
      detail: `HZ_EFFECT_HOST_KERNEL unset: ${residual}; ${runtimeSpineNote}`,
      hint:
        "prototype: export HZ_EFFECT_HOST_KERNEL=default (routes like =1; falls back when ineligible); " +
        "honesty gate: HZ_EFFECT_HOST_KERNEL=require refuses Bun-owned mutations — run `hzcode doctor --fix effect.host`",
    };
  }
  if (mode === "require") {
    return {
      mode: "require",
      detail: `HZ_EFFECT_HOST_KERNEL=require: fail-closed honesty gate — ${covered}; undo kernel-routes (**650**); user hooks suppressed (**651**); never-routable tools (MCP/preview start without EXTENDED/…) refused (**649**/**653**; shell_session close **1109** + start/write/resize/close OwnerLog under EXTENDED **1116**/**1118**/**1119**/**1120**/**1122**/**1124**/**1128**/**1138**/**1139**/**1142**/**1144**/**1145**/**1146**/**1149**/**1155**/**1210** native-or-script-PTY-or-piped+winsize+SIGWINCH+tool-path-start/write/resize/close+EffectHost-requires-OwnerLog+Windows-piped-honesty+Bun-win32-**1212**; agent **1107**; best_of_n **1114**; code_mode under HZ_CODEMODE_EFFECT_HOST=1 **1108** + createRuntime default **1110**/**1112** + OwnerLog detach **1223**; process.spawn OwnerLog EXTENDED **1217**/**1218**/**1220**/**1221**/**1222**/**1223**)`,
      hint: `${residual}; loop refuses write/edit/shell/code_mode that cannot reach kernel`,
    };
  }
  if (mode === "default") {
    const honestyHint = effectHostPrototypeHonestyDoctorHint(env);
    return {
      mode: "default",
      detail:
        `HZ_EFFECT_HOST_KERNEL=default: recommended prototype posture — routes ${covered}; ` +
        "never-routable ambient tools refused (**653**; shell_session close **1109** + start/write/resize/close OwnerLog under EXTENDED **1116**/**1118**/**1119**/**1120**/**1122**/**1124**/**1128**/**1138**/**1139**/**1142**/**1144**/**1145**/**1146**/**1149**/**1155**/**1210** native-or-script-PTY-or-piped+winsize+SIGWINCH+tool-path-start/write/resize/close+EffectHost-requires-OwnerLog+Windows-piped-honesty+Bun-win32-**1212**; agent **1107**; best_of_n **1114**; code_mode under HZ_CODEMODE_EFFECT_HOST **1108** + createRuntime default **1110**/**1112** + OwnerLog detach **1223**; process.spawn OwnerLog EXTENDED **1217**/**1218**/**1220**/**1221**/**1222**/**1223**); mutating mcp.invoke refused (**721**); MCP stdio spawn refused (**702**); compound/interpreter shell refused (**652**); " +
        "shape-ineligible write/edit/apply_patch/ast_edit refused (**667**/**937**); unrouted shape-eligible ast_edit refused (**952**); untrusted write/edit/apply_patch refused instead of ambient Bun (**953**); untrusted shell refused (**954**); untrusted undo refused (**955**); user hooks suppressed (**666**); mixed-score apply_patch does not Bun-apply (**966**); " +
        `${mcpStrictPosture}; ${fallbackPosture}; ` +
        shellResidual +
        "; remaining ambient infrastructure named (**1207**/**1213**/**1214**/**1215**): SessionStore SQLite mutators (Bun R170 fence **1007**–**1010**; `sessionStoreMutationIsOwnerLog` always false **1228**/**1252**; OwnerLog still OPEN), jsonl-append/jsonl-chain-head primitives (spine Bun JSONL — not product OwnerLog **1214**; `jsonlAppendIsOwnerLog` always false **1253**; `jsonlChainHeadIsOwnerLog` always false **1262**), kernel control/receipt writers + effect-ledger/reconcile-latch (spine Bun — not OwnerLog **1215**; `effectLedgerWriteIsOwnerLog` always false **1254**; `reconcileLatchWriteIsOwnerLog` always false **1261**), apply-patch Bun execute refused (**1208**; fence last-resort closed) + code_mode ambient mkdir skip **1209** + Windows shell_session piped honesty **1210** + MCP list_changed stamp mkdir skip **1211** + Bun win32 shell_session PTY honesty **1212** + hermetic TLS CA refuse **1216** + process.spawn OwnerLog EXTENDED **1217**/**1218**/**1220**/**1221**/**1222** + code_mode OwnerLog detach **1223** + framed E2E **1224** + OwnerLog write-chain **1225** + runner OwnerLog materialize **1226** + Landlock stdin poll **1229** (hz-sandbox-exec O_NONBLOCK + readSync/setTimeout keep-alive; passwd-home probe — not scrubbed `$HOME`) + MCP resources/prompts catalog retention **1230** + subscribe honesty refuse **1239**/**1240**/**1246** (report surface; not live push) + `mcpLivePushSubscribeIsSupported` always false **1250** (not full client subscription) + apply_patch mixed-score first-hit under EDIT_REPAIR **1231** — SessionStore/ConPTY/full MCP subscription OwnerLog still OPEN",
      hint: honestyHint
        ? `${honestyHint}; ambient fallback residual: ${multiChunkResidual}`
        : `use =require for fail-closed honesty gate; ${multiChunkResidual}`,
    };
  }
  return {
    mode: "opt-in",
    detail: `HZ_EFFECT_HOST_KERNEL=1: opt-in routes ${covered}; shape-ineligible write/edit/apply_patch/ast_edit refused (**667**/**937**); unrouted shape-eligible ast_edit refused (**952**); untrusted write/edit/apply_patch refused (**953**); untrusted shell refused (**954**); untrusted undo refused (**955**); user hooks suppressed (**666**); ${mcpStrictPosture}; mixed-score apply_patch does not Bun-apply (**966**); unprojected patches refuse ambient Bun under EffectHost-on (**997** NO_AMBIENT)`,
    hint: residual,
  };
}

/** Read-only fix lines for `hzcode doctor --fix <id>` (ruling **299**). */
function strictPostureFixLines(env: Record<string, string | undefined>): string[] {
  return [
    "# read-only mcp.invoke already refused under =default/=1 (**956**); HZ_EFFECT_HOST_MCP_READONLY_STRICT=0 does not restore it",
    "export HZ_EFFECT_HOST_NO_AMBIENT_FALLBACK=1  # refuse unrouted mutations/never-routable tools instead of Bun fallback (P0-1)",
    ...(env.HZ_R172_REQUIRE_KEYED === "1" ? ["HZ_R172_REQUIRE_KEYED=1 already set (strict keyed receipt verification)"] : []),
  ];
}

export function effectHostDoctorFixLines(env: Record<string, string | undefined> = process.env): string[] {
  const mode = effectHostKernelMode(env);
  const repairFix = effectHostEditRepairFixLines(env);
  if (mode === "require") {
    return [
      "HZ_EFFECT_HOST_KERNEL=require already set (honesty gate — eligible mutations must kernel-route)",
      ...repairFix,
    ];
  }
  if (mode === "default" || mode === "opt-in") {
    return [
      "HZ_EFFECT_HOST_KERNEL already enables kernel-route (prototype posture)",
      "export HZ_EFFECT_HOST_KERNEL=require   # prototype trust spine: fail-closed + auto postimage replay at verify (301)",
      ...repairFix,
      ...strictPostureFixLines(env),
    ];
  }
  return [
    "# EffectHost kernel-route (diagnose-only — export in your shell or service unit)",
    'export HZ_EFFECT_HOST_KERNEL=default   # prototype: route eligible write/edit/shell/apply_patch/ast_edit like =1',
    'export HZ_EFFECT_HOST_KERNEL=require   # prototype trust spine: fail-closed + auto postimage replay at verify (301)',
    "# createRuntime on Linux prefers =require when trusted Rust kernel is active and env unset (**540**); sandbox wrap alone may still project =default",
    '# Or persist in ~/.config/horizon/config.json: "effectHostKernel": "default" or "require" (createRuntime when env unset)',
    ...repairFix,
  ];
}

const REQUIRE_MUTATION_TOOLS = new Set([
  "write",
  "edit",
  "shell",
  "apply_patch",
  "ast_edit",
  "undo", // ruling **650** — kernel fs.write/fs.delete restore
]);
// Strict mode must not turn a newly registered tool (or an MCP tool of unknown
// effect class) into an ambient execution bypass. These are the explicitly
// admitted local, non-host-effect operations; everything else needs a kernel
// execute route or is refused until one is implemented.
const REQUIRE_LOCAL_ONLY_TOOLS = new Set([
  "read", "grep", "glob", "repo_map", "ast_search", "memory_search",
  "handoff_search", "tool_search", "git_status", "git_diff", "git_log", "git_blame",
  "ctx_inspect", "history_snip_preview", "session_search", "session_read", "verified_open",
]);

export const EFFECT_HOST_KERNEL_REQUIRE_NOTICE =
  "[effect-host-kernel] HZ_EFFECT_HOST_KERNEL=require: refused — mutation not routed through kernel";

/** Notice when user hooks are skipped under `=require` (ruling **651**). */
export const EFFECT_HOST_KERNEL_REQUIRE_HOOKS_SUPPRESSED_NOTICE =
  "[effect-host-kernel] HZ_EFFECT_HOST_KERNEL=require: user hooks suppressed — Bun hook spawns are ambient until kernel-routed (tryKernelHookExecRoute under EXTENDED with stdin can run hooks.json — not ambient Bun)";

/** Notice when user hooks are skipped under `=default`/`=1` (ruling **666**). */
export const EFFECT_HOST_KERNEL_ON_HOOKS_SUPPRESSED_NOTICE =
  "[effect-host-kernel] HZ_EFFECT_HOST_KERNEL on: user hooks suppressed — Bun hook spawns are ambient until kernel-routed (tryKernelHookExecRoute under EXTENDED with stdin can run hooks.json — not ambient Bun)";

export const EFFECT_HOST_KERNEL_NO_AMBIENT_TOOL_NOTICE =
  "[effect-host-kernel] HZ_EFFECT_HOST_KERNEL on: refused — no kernel EffectHost route";

/** Notice when MCP stdio server spawn/reconnect is blocked under EffectHost-on (ruling **702**). */
export const EFFECT_HOST_KERNEL_MCP_SPAWN_REFUSED_NOTICE =
  "[effect-host-kernel] HZ_EFFECT_HOST_KERNEL on: refused — MCP server spawn is ambient until kernel-routed";

/**
 * Fail-closed MCP server child spawn when EffectHost kernel spine is active
 * (`=1` / `=default` / `=require`). Mutating tool invokes are refused (**721**);
 * this closes ambient `spawnOwned` connect/reconnect paths. Opt-in
 * `HZ_EFFECT_HOST_KERNEL_EXTENDED=1` must not re-enable ambient MCP spawn (**977**).
 */
export function effectHostMcpAmbientSpawnRefusal(
  serverId: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const mode = effectHostKernelMode(env);
  if (mode === "off") return undefined;
  // EXTENDED=1 is intentionally ignored here (**977**).
  return `${EFFECT_HOST_KERNEL_MCP_SPAWN_REFUSED_NOTICE} (mcp server ${serverId})`;
}

/**
 * P0-1 / ruling **653** / **1106**: under `=default`/`=1`, refuse tools that can
 * never kernel-route (preview/agent/code_mode/MCP/shell_session/…) before
 * Guard/hooks — same never-routable set as require (**649**); shape-ineligible
 * write/edit/apply_patch refusal under =default/=1 is **667** (not here).
 * Preview `status`/`stop` are registry-only (no spawn) and may proceed (**1106**);
 * `preview` `start` still refuses here (loop may defer under EXTENDED for
 * kernel `preview.start`).
 */
export function effectHostNoAmbientToolPreflight(
  tool: string,
  env: Record<string, string | undefined> = process.env,
  args?: Record<string, unknown>,
): string | undefined {
  const mode = effectHostKernelMode(env);
  if (mode !== "default" && mode !== "opt-in") return undefined;
  if (REQUIRE_LOCAL_ONLY_TOOLS.has(tool)) return undefined;
  if (tool === "todo" || tool === "todo_write") {
    if (env.HZ_TODO_DURABLE === "1" || process.env.HZ_TODO_DURABLE === "1") {
      return `${EFFECT_HOST_KERNEL_NO_AMBIENT_TOOL_NOTICE} for durable todo`;
    }
    return undefined;
  }
  if (tool === "present") return undefined;
  // Ruling **1106**: preview status/stop touch only the in-process registry.
  if (tool === "preview") {
    const action = typeof args?.action === "string" ? args.action.trim() : "";
    if (action === "status" || action === "stop") return undefined;
  }
  // Ruling **1109**: shell_session close only kills a registry entry (no spawn).
  if (tool === "shell_session") {
    const mode = typeof args?.mode === "string" ? args.mode.trim() : "";
    if (mode === "close") return undefined;
  }
  // Ruling **1107**: `agent` is nested-loop orchestration; the child LoopDeps
  // inherits the parent's EffectHost spine so mutations stay refuse/route.
  // Not kernel process.spawn OwnerLog — still not a claim that agent.spawn is
  // OwnerLog-admitted. shell_session start|write stay refused.
  if (tool === "agent") return undefined;
  // Ruling **1114**: best_of_n race orchestration; worktree via shell tool.
  if (tool === "best_of_n") return undefined;
  // Ruling **1108**: code_mode admits under HZ_CODEMODE_EFFECT_HOST=1 (Bun
  // sandbox spawn; not kernel process.spawn OwnerLog). Unset/0 stays refuse.
  if (tool === "code_mode" && codeModeEffectHostEnabled(env)) return undefined;
  if (REQUIRE_MUTATION_TOOLS.has(tool)) return undefined;
  const mcpMutating = effectHostMcpInvokeMutatingRefusal(tool, env);
  if (mcpMutating !== undefined) return mcpMutating;
  const mcpAmbient = effectHostMcpInvokeAmbientRefusal(tool, env);
  if (mcpAmbient !== undefined) return mcpAmbient;
  if (isMcpToolName(tool)) return undefined;
  return `${EFFECT_HOST_KERNEL_NO_AMBIENT_TOOL_NOTICE} for ${tool}`;
}

/**
 * P0-1 / rulings **651** + **666** + **976**: whenever EffectHost is on
 * (`=require`, `=default`, or `=1`), do not spawn user hooks via ambient Bun.
 * Opt-in `HZ_EFFECT_HOST_KERNEL_EXTENDED=1` must **not** lift this suppress
 * (**976**). The loop may restore hooks.json separately via kernel
 * `hook.exec` + stdin (**984**) without re-enabling ambient Bun.
 * Returns `{state:"none"}` when suppression applies.
 */
export function effectHostRequireSuppressHooks<T extends { state: string }>(
  hooks: T,
  env: Record<string, string | undefined> = process.env,
): { hooks: T | { state: "none" }; suppressed: boolean } {
  const mode = effectHostKernelMode(env);
  if (mode !== "require" && mode !== "default" && mode !== "opt-in") {
    return { hooks, suppressed: false };
  }
  if (hooks.state === "none") return { hooks, suppressed: false };
  // EXTENDED=1 is intentionally ignored here (**976**) — ambient Bun stays off.
  return { hooks: { state: "none" }, suppressed: true };
}

/** True when EffectHost-on + EXTENDED=1 may kernel-route hooks.json (**984**). */
export function effectHostKernelExtendedHooksEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const mode = effectHostKernelMode(env);
  if (mode !== "require" && mode !== "default" && mode !== "opt-in") return false;
  return (env.HZ_EFFECT_HOST_KERNEL_EXTENDED ?? "").trim() === "1";
}

export const EFFECT_HOST_KERNEL_EXTENDED_HOOKS_ROUTED_NOTICE =
  "[effect-host-kernel] HZ_EFFECT_HOST_KERNEL_EXTENDED=1: hooks.json runs via kernel hook.exec (stdin JSON-line) — ambient Bun hook spawns stay suppressed";


/** Notice string for the active EffectHost mode after hooks suppress. */
export function effectHostHooksSuppressedNotice(
  env: Record<string, string | undefined> = process.env,
): string {
  return effectHostKernelMode(env) === "require"
    ? EFFECT_HOST_KERNEL_REQUIRE_HOOKS_SUPPRESSED_NOTICE
    : EFFECT_HOST_KERNEL_ON_HOOKS_SUPPRESSED_NOTICE;
}

/**
 * Early `=require` gate (ruling **649**): refuse ambient / shape-ineligible tools
 * BEFORE Guard ask and pre-tool hooks so a hook cannot side-effect a path that
 * will never kernel-route. Eligible write/edit/shell/apply_patch/ast_edit defer
 * to the post-route `effectHostKernelRequireRefusal` (needs kernel attempt or
 * on-disk projection classify for Bun-only fuzz).
 */
export function effectHostKernelRequirePreflight(
  tool: string,
  args: Record<string, unknown>,
): string | undefined {
  if (effectHostKernelMode() !== "require") return undefined;
  if (REQUIRE_LOCAL_ONLY_TOOLS.has(tool)) return undefined;
  if (tool === "todo" || tool === "todo_write") {
    if (process.env.HZ_TODO_DURABLE === "1") {
      return `${EFFECT_HOST_KERNEL_REQUIRE_NOTICE} (no kernel EffectHost route for durable todo)`;
    }
    return undefined;
  }
  if (tool === "present") return undefined;
  // Ruling **1106**: preview status/stop are registry-only under require too.
  if (tool === "preview") {
    const action = typeof args.action === "string" ? args.action.trim() : "";
    if (action === "status" || action === "stop") return undefined;
  }
  // Ruling **1109**: shell_session close is registry-only under require too.
  if (tool === "shell_session") {
    const mode = typeof args.mode === "string" ? args.mode.trim() : "";
    if (mode === "close") return undefined;
  }
  // Ruling **1107**: agent nested loop inherits EffectHost (not process.spawn OwnerLog).
  if (tool === "agent") return undefined;
  // Ruling **1114**: best_of_n race orchestration (worktree via shell tool).
  if (tool === "best_of_n") return undefined;
  // Ruling **1108**: code_mode admits under HZ_CODEMODE_EFFECT_HOST=1.
  if (tool === "code_mode" && codeModeEffectHostEnabled()) return undefined;
  const mcpMutatingPreflight = effectHostMcpInvokeMutatingRefusal(tool);
  if (mcpMutatingPreflight !== undefined) return mcpMutatingPreflight;
  if (isMcpToolName(tool)) {
    return `${EFFECT_HOST_KERNEL_REQUIRE_NOTICE} (no kernel EffectHost route for read-only ${tool})`;
  }
  if (!REQUIRE_MUTATION_TOOLS.has(tool)) {
    return `${EFFECT_HOST_KERNEL_REQUIRE_NOTICE} (no kernel EffectHost route for ${tool})`;
  }
  if (tool === "write" && !writeArgsEligibleForKernelRoute(args)) {
    return `${EFFECT_HOST_KERNEL_REQUIRE_NOTICE} (write args ineligible for kernel fs.write)`;
  }
  if (tool === "edit" && !editArgsEligibleForKernelRoute(args)) {
    return `${EFFECT_HOST_KERNEL_REQUIRE_NOTICE} (edit args ineligible for kernel fs.edit)`;
  }
  if (tool === "shell") {
    const command = typeof args.command === "string" ? args.command : "";
    const miss = classifyShellKernelRouteMiss(command, { timeoutMs: args.timeoutMs });
    if (miss !== undefined) {
      return `${EFFECT_HOST_KERNEL_REQUIRE_NOTICE} (${shellKernelRouteMissRequireDetail(miss)})`;
    }
    if (!shellArgsEligibleForKernelRoute(args)) {
      return `${EFFECT_HOST_KERNEL_REQUIRE_NOTICE} (shell command cannot kernel-route under require)`;
    }
    return undefined;
  }
  if (tool === "apply_patch" && !applyPatchArgsEligibleForKernelRoute(args)) {
    return `${EFFECT_HOST_KERNEL_REQUIRE_NOTICE} (${applyPatchProjectionMissRequireDetail("shape_ineligible")})`;
  }
  if (tool === "ast_edit" && !astEditArgsEligibleForKernelRoute(args)) {
    return `${EFFECT_HOST_KERNEL_REQUIRE_NOTICE} (${astEditProjectionMissRequireDetail("shape_ineligible")})`;
  }
  return undefined;
}

/**
 * When mode is `require`, returns a user-visible refusal reason or undefined if
 * the tool may proceed (non-mutation or kernel route already succeeded).
 */
export function effectHostKernelRequireRefusal(
  tool: string,
  args: Record<string, unknown>,
  kernelRouted: boolean,
  opts?: {
    astEditProjectionMiss?: AstEditProjectionMissReason;
    applyPatchProjectionMiss?: ApplyPatchProjectionMissReason;
  },
): string | undefined {
  if (effectHostKernelMode() !== "require") return undefined;
  if (REQUIRE_LOCAL_ONLY_TOOLS.has(tool)) return undefined;
  // Session-only checklist / deliverables: allowed. Durable todo disk writes are
  // not kernel-routed — refuse under require when HZ_TODO_DURABLE=1.
  if (tool === "todo" || tool === "todo_write") {
    if (process.env.HZ_TODO_DURABLE === "1") {
      return `${EFFECT_HOST_KERNEL_REQUIRE_NOTICE} (no kernel EffectHost route for durable todo)`;
    }
    return undefined;
  }
  if (tool === "present") return undefined;
  // Ruling **1106**: preview status/stop are registry-only under require too.
  if (tool === "preview") {
    const action = typeof args.action === "string" ? args.action.trim() : "";
    if (action === "status" || action === "stop") return undefined;
  }
  // Ruling **1109**: shell_session close is registry-only under require too.
  if (tool === "shell_session") {
    const mode = typeof args.mode === "string" ? args.mode.trim() : "";
    if (mode === "close") return undefined;
  }
  // Ruling **1107**: agent nested loop inherits EffectHost (not process.spawn OwnerLog).
  if (tool === "agent") return undefined;
  // Ruling **1114**: best_of_n race orchestration (worktree via shell tool).
  if (tool === "best_of_n") return undefined;
  // Ruling **1108**: code_mode admits under HZ_CODEMODE_EFFECT_HOST=1.
  if (tool === "code_mode" && codeModeEffectHostEnabled()) return undefined;
  const mcpMutatingPost = effectHostMcpInvokeMutatingRefusal(tool);
  if (mcpMutatingPost !== undefined) return mcpMutatingPost;
  if (isMcpToolName(tool)) {
    return `${EFFECT_HOST_KERNEL_REQUIRE_NOTICE} (no kernel EffectHost route for read-only ${tool})`;
  }
  // New or dynamically contributed tools are effectful until proven otherwise.
  // In particular shell_session, preview, MCP must
  // not acquire ambient Bun execution merely by avoiding the routed names.
  if (!REQUIRE_MUTATION_TOOLS.has(tool)) {
    return `${EFFECT_HOST_KERNEL_REQUIRE_NOTICE} (no kernel EffectHost route for ${tool})`;
  }
  if (kernelRouted) return undefined;
  if (tool === "apply_patch") {
    if (opts?.applyPatchProjectionMiss) {
      return `${EFFECT_HOST_KERNEL_REQUIRE_NOTICE} (${applyPatchProjectionMissRequireDetail(opts.applyPatchProjectionMiss)})`;
    }
    if (!applyPatchArgsEligibleForKernelRoute(args)) {
      return `${EFFECT_HOST_KERNEL_REQUIRE_NOTICE} (${applyPatchProjectionMissRequireDetail("shape_ineligible")})`;
    }
    return `${EFFECT_HOST_KERNEL_REQUIRE_NOTICE} (kernel apply_patch projection unavailable)`;
  }
  if (tool === "ast_edit") {
    if (opts?.astEditProjectionMiss) {
      return `${EFFECT_HOST_KERNEL_REQUIRE_NOTICE} (${astEditProjectionMissRequireDetail(opts.astEditProjectionMiss)})`;
    }
    if (!astEditArgsEligibleForKernelRoute(args)) {
      return `${EFFECT_HOST_KERNEL_REQUIRE_NOTICE} (${astEditProjectionMissRequireDetail("shape_ineligible")})`;
    }
    return `${EFFECT_HOST_KERNEL_REQUIRE_NOTICE} (kernel ast_edit projection unavailable)`;
  }
  if (tool === "write") {
    if (!writeArgsEligibleForKernelRoute(args)) {
      return `${EFFECT_HOST_KERNEL_REQUIRE_NOTICE} (write args ineligible for kernel fs.write)`;
    }
    return `${EFFECT_HOST_KERNEL_REQUIRE_NOTICE} (kernel fs.write route unavailable)`;
  }
  if (tool === "edit") {
    if (!editArgsEligibleForKernelRoute(args)) {
      return `${EFFECT_HOST_KERNEL_REQUIRE_NOTICE} (edit args ineligible for kernel fs.edit)`;
    }
    return `${EFFECT_HOST_KERNEL_REQUIRE_NOTICE} (kernel fs.edit route unavailable)`;
  }
  if (tool === "shell") {
    const command = typeof args.command === "string" ? args.command : "";
    const miss = classifyShellKernelRouteMiss(command, { timeoutMs: args.timeoutMs });
    if (miss !== undefined) {
      return `${EFFECT_HOST_KERNEL_REQUIRE_NOTICE} (${shellKernelRouteMissRequireDetail(miss)})`;
    }
    if (!shellArgsEligibleForKernelRoute(args)) {
      return `${EFFECT_HOST_KERNEL_REQUIRE_NOTICE} (shell command cannot kernel-route under require)`;
    }
    return `${EFFECT_HOST_KERNEL_REQUIRE_NOTICE} (kernel shell.exec route unavailable)`;
  }
  if (tool === "undo") {
    return `${EFFECT_HOST_KERNEL_REQUIRE_NOTICE} (kernel undo route unavailable)`;
  }
  return undefined;
}

/**
 * UI/CLI mutations that bypass `runTurn` must obey the same EffectHost ambient
 * spine as the loop (release **971**). `kernelRouted` is always false here —
 * these paths are not wired to `effect.execute`.
 */
export function effectHostUiCliMutationRefusal(
  tool: string,
  args: Record<string, unknown>,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  return (
    effectHostKernelRequirePreflight(tool, args) ??
    effectHostNoAmbientToolPreflight(tool, env) ??
    effectHostNoAmbientShapeIneligibleMutationRefusal(tool, args, false, env) ??
    effectHostNoAmbientCompoundShellRefusal(tool, args, false, env) ??
    effectHostNoAmbientFallbackRefusal(tool, false, env) ??
    effectHostKernelRequireRefusal(tool, args, false)
  );
}
