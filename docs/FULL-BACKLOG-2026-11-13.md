# Full backlog — consolidated register (2026-11-13)

> ## One file for agents
>
> **Open this file only** for queue + P0 order + verification. Build/commands: [`33-handoff.md`](33-handoff.md). `repo_take/` rules: [`AGENT-DOC-NAVIGATION.md`](AGENT-DOC-NAVIGATION.md). **Goal: NOT COMPLETE.** LICENSE **deferred** — not queued.
>
> `HANDOFF-BACKLOG-2026-11-13.md` and `BACKLOG.md` are **redirects** (do not maintain a third copy).

### What this file is **not**

| Not here | Read instead |
|---|---|
| Repo / module map | [`33-handoff.md`](33-handoff.md) **§1** (`app/`, `kernel/`, key files) |
| HLD / trust planes | [`03-hld.md`](03-hld.md) |
| LLD / modules & signatures | [`04-lld.md`](04-lld.md) (design target; verify vs code) |
| Schemas `*V1` | [`05-domain-and-schemas.md`](05-domain-and-schemas.md) + [`app/src/contracts.ts`](../app/src/contracts.ts) |
| APIs / kernel protocol | [`07-apis-and-contracts.md`](07-apis-and-contracts.md) + `kernel/src/protocol.rs` |
| Loop / tool logic | [`08-runtime.md`](08-runtime.md), [`09-tools.md`](09-tools.md) + `loop.ts` |
| What is **actually shipped** | [`28-implementation-status.md`](28-implementation-status.md) §3 (through **1402**, status rulings) |
| Designed superset (may exceed code) | [`31-design-summary.md`](31-design-summary.md) |

**Onboarding order (new agent):** [`../AGENTS.md`](../AGENTS.md) (start here) → FULL-BACKLOG (§Z) → `33-handoff` §1 → `contracts.ts` → `28` §3 → code. **Docs may lag code** — update docs when you implement backlog rows.

---


## 0. Tree state (read first)

| Fact | Evidence |
|---|---|
| Branch | Working tree rulings through **1402** (current slices: **1402** Wave 5 live runtime wiring — `repairToolInput` + `AgentLoopMonitor` in `loop.ts`, `eraseTypeScriptForCodemode` + empty notice in `codemode.ts`, live NVIDIA NIM headless + TUI verified; **1401** Superset digest Waves 1–4 — provider lifecycle, MCP resilience, Code Mode TS erasure/catalog, symbol-graph, `jj_*`, hunk attribution, AX-tree CDP, `AgentLoopMonitor`; **1400** source-walk/navigation + repo-map perf; **1399** verification sweep; **1398** user-config route; **1397** MCP materialize route; **1396** MEMORY.md route; **1395** runtime seed wiring; **1394** TUI prefs routes; **1393** saved-allows routes; **1392** sqlite.exec route; **1391** eval seed route; **1390** curate route; **1389** ratchet gate wiring; **1388** transcript append route; **1387** batch CLI kernel; **1386** durable branch route; **1385** paths routes; **1384** CDP screenshot route; **1383** symbol+cochange routes; **1382** repo-map cache route; **1381** curator-archive route; **1380** bg spill route; **1379** egress audit route; **1378** spawn-ledger route; **1377** catalog home routes; **1376** trust/theme routes; **1375** eval writes route; **1374** verification+unknown routes; **1373** auto-dream route; **1372** ratchet+H2H routes; **1371** postmortem route; **1370** compaction route; **1369** batch-runner routes; **1368** request-dump route; **1367** session-goal route; **1366** spill kernel route; **1365** analytics kernel append; **1364** KV kernel route; **1363** blob kernel put; **1362** transcript kernel sync; **1361** checkpoint kernel route; **1360** journal kernel route; **1359** pins post-1358; **1358** MCP drain channel; **1357** spend kernel route; **1356** verification sweep; **1355** unix pin/Debian lane; **1354** win32 MCP spawn; **1352** R170/R172 cleanup; **1351** solo-real remainder; **1350** Move+Add start; **1349** push-wake stamp; **1348** pins post-1347; **1347** SIGWINCH race; **1346** fence/undo precedence; **1345** skills/postimage; **1344** env-poison fix; **1343** ConPTY probe-gated; **1342** pins post-1341; **1341** DACL ACEs; **1340** SID mint/pass; **1339** pins post-1335; **1338** capability token; **1337** Linux suite triage; **1336** shell.exec recovery test; **1335** fs.batch observe-settle fix; **1334** tool-schema drift fix; **1333** kernel pins refreshed; **1332** win32 RPC timeout revert; **1331** Linux gates run; **1330** TokenCapabilities GET probe; **1329** TokenCapabilities probe; **1328** AppContainer probe; **1327** capability-SID probe; **1326** kernel pins refreshed; **1325** win32 proxy client; **1324** win32 daemon backend; **1323** kernel pins refreshed; **1322** rename composition; **1321** daemon grace exit; **1320** daemon script backend; **1319** daemon surfacing; **1318** PTY daemon proxy; **1317** PTY daemon P1 core; **1316** unix pin refresh; **1315** commit approve pre-check; **1314** evaluator/fork kernel threading; **1313** CLI approval prompting; **1312** win32 kernel pin refresh; **1311** CLI commit --agent-only; **1310** `/commit` TUI surface; **1309** selective-commit deletions; **1308** git.commit deletions; **1307** platform designs; **1306** login kernel threading; **1305** OAuth refresh kernel threading; **1304** selective-commit git effect; **1303** joint parked-Ask E2E; **1302** OAuth store via home route; **1301** credential delete via home route; **1300** credential-db via home route; **1299** user-env via home route; **1298** scheduler wired; **1297** automation scheduler core; **1296** park bridge wired; **1295** parked-Ask holds; **1294** skill crystallize kernel route; **1293** home.write route; **1292** MCP Streamable HTTP; **1291** Bedrock adapter; **1290** Azure adapter; **1289** MCP skills preview; **1288** selective-commit preview; **1287** fallback baseUrl overrides; **1286** decode wired to posture; **1285** cross-provider fallback; **1284** model fallback chain; **1283** upstream pins refreshed; **1282** session-search heal; **1281** violation-to-grant decode; **1280** signed managed policy; **1279** body-budget leases; **1278** peek SNI/ECH enforcement; **1277** host_executable pinning; **1276** cassette record/replay; **1275** E-5 watch scan; **1274** live cache keepalive; **1273** contract drift gate; **1272** tied-best + elision; **1271** RepoMap aider weights; **1270** 402 QUOTA; **1269** credential precedence; **1268** JSON-aware secret masking; **1267** workspace-config widening fix; **1266** gate restoration; **1265** mount/block ArbitraryFs; **1264** sysctl read StreamOnly; **1263** ip/iptables LikelyNet; **1262** jsonl-chain-head ≠ OwnerLog pin; **1261** reconcile-latch ≠ OwnerLog pin; **1260** timeout/nice/nohup ArbitraryFs; **1259** sponge reduced FS + observe-settle; **1258** kill/pkill ArbitraryFs; **1257** stream-only ps/ss/lsof; **1256** stream-only bc/expr/numfmt; **1255** stream-only jq/yq/tidy; **1254** effect-ledger ≠ OwnerLog pin; **1253** jsonl-append ≠ OwnerLog pin; **1252** SessionStore ≠ OwnerLog posture pin; **1251** stream-only search/diff/uniq; **1250** MCP live push subscribe ≠ supported pin; **1249** Windows ConPTY ≠ OwnerLog pin; **1248** stream-only text filters; **1247** tee -i reduced FS + observe-settle; **1246** MCP tools subscribe honesty; **1245** stream-only df/printenv; **1244** stream-only date/cal; **1243** stream-only inspect; **1242** stream-only digest/codec; **1241** tee/MCP posture honesty; **1240** MCP prompts subscribe honesty; **1239** MCP resources subscribe honesty; **1238** multi-path tee observe-settle; **1237** tee -a observe-settle; **1236** shell tool stdin; **1235** multi-path tee; **1234** tee observe-settle; **1233** shell route stdin ferry; **1232** reduced tee/tee -a postimage; **1231** apply_patch first-hit EDIT_REPAIR; **1230** MCP catalog retention; **1229** Landlock stdin poll; **1228** SessionStore ≠ OwnerLog pin; **1227** code_mode OwnerLog close drains write-chain; **1226** code_mode runner OwnerLog materialize; **1225** code_mode OwnerLog write-chain; **1224** code_mode OwnerLog framed E2E; **1223** code_mode OwnerLog detach; **1222** process.spawn.read; **1221** process.spawn detach env; **1220** process.spawn detach/write/close; **1219** code_mode framed-IPC residual honesty; **1218** tryKernelProcessSpawnRoute; **1217** process.spawn OwnerLog EXTENDED; **1216** hermetic TLS CA refuse; **1215** kernel/ledger spine ≠ OwnerLog honesty; **1214** jsonl spine ≠ OwnerLog honesty; **1213** SessionStore Bun fence ≠ OwnerLog honesty; **1212** Bun ambient shell_session win32 piped honesty; **1211** MCP list_changed stamp mkdir skip; **1210** Windows shell_session piped honesty; **1209** code_mode ambient mkdir skip; **1208** apply_patch Bun execute refuse; **1207** doctor/posture name remaining ambient infra; **1206** egress audit disk skip; **1205** spawn-ledger skip; **1204** harness gitignore/legacy migrate skip; **1203** review-fork journal refuse; **1202** postmortem refuse; **1201** curator/archive refuse; **1200** compaction skip; **1199** OAuth store early refuse; **1198** grow mkdir/journal skip + bench merge early refuse; **1197** eval-run metrics/approval refuse; **1196** batch-cfg/eval-seed/MCP-materialize refuse; **1195** shell-bg/CDP refuse; **1194** repo-map/symbol-graph refuse; **1193** journal/codemode-kv refuse; **1192** memory/auto-dream refuse; **1191** spend-ledger refuse; **1190** checkpoint append refuse; **1189** blob/saved-allows refuse; **1188** markdown transcript skip; **1187** verification/unknown refuse; **1186** durable-todos skip; **1185** session-goal/skill refuse; **1184** batch-job mutate refuse; **1183** H2H/ratchet refuse; **1182** human-key create refuse; **1181** request-dump skip; **1180** oauth credential-db refuse; **1179** analytics append skip; **1178** TUI draft/handoff OwnerLog; **1177** TUI session/model prefs refuse; **1176** session-location OwnerLog; **1175** saveUserEnvVar refuse; **1174** markOnboardingSeen OwnerLog; **1173** user-config theme/notify refuse; **1172** saveTrustStore ambient refuse; **1171** writeCatalogCache/meta ambient refuse; **1170** bumpOAuthRefreshGeneration ambient skip; **1169** doctor/posture name preds/spill refuse; **1168** writeSpillFile ambient skip; **1167** upsertPredsRecord library ambient refuse; **1166** docs/09 write UI/CLI OwnerLog honesty; **1165** review-fork job OwnerLog under EffectHost; **1164** .hzs writeSessionArchiveGuarded OwnerLog; **1163** TUI /export OwnerLog under EffectHost; **1162** writeDreamPlan/runDreamConsolidation library ambient refuse; **1161** exportSessionReplayHtml outPath ambient refuse; **1160** hzcode share OwnerLog write under EffectHost; **1159** grow --dream consolidation OwnerLog under EffectHost; **1158** grow --dream OwnerLog write under EffectHost; **1157** grow --apply OwnerLog write under EffectHost; **1156** GOAL-PROGRESS P0-1 matrix EffectHost-on start OwnerLog; **1155** EffectHost-on tool-path start requires OwnerLog; **1154** preview ambient start refuse evidence; **1153** tools report listKind on register; **1152** prompts report listKind parity; **1151** GOAL-PROGRESS P0-1 matrix tool-path OwnerLog; **1150** docs/09 MCP report listKind honesty; **1149** refuse ambient Bun start under EffectHost+EXTENDED; **1148** McpManager.report listKind; **1147** tool-path preview.start OwnerLog; **1146** tool-path shell_session.start OwnerLog; **1145** tool-path shell_session.write OwnerLog; **1144** tool-path shell_session.resize OwnerLog; **1143** doctor/posture name MCP listKind evidence; **1142** shell_session registry PTY/SIGWINCH stamps; **1141** kernel prompts listKind cargo evidence; **1140** Bun mcp.invoke surfaces listKind; **1139** Bun shell_session.resize typed SIGWINCH; **1138** Bun shell_session.start sigwinchSent; **1137** prompts list_changed listKind parity; **1136** docs/09 shell_session SIGWINCH honesty; **1135** MCP listOnly listKind resources/prompts; **1134** MCP spawn/RPC listChangedMethod kind; **1133** doctor/posture name shell_session SIGWINCH; **1132** MCP list_changed method-gated tools refresh; **1131** Bun surfaces MCP listChangedMethod; **1130** MCP drainOnly listChangedMethod; **1129** docs/11 shell_session start SIGWINCH honesty; **1128** shell_session native start SIGWINCH; **1127** docs/09 MCP resources/prompts list_changed honesty; **1126** doctor/posture name MCP resources/prompts list_changed; **1125** MCP resources/prompts list_changed drain; **1124** shell_session.resize SIGWINCH; **1123** doctor/posture name shell_session.resize; **1122** shell_session.resize OwnerLog; **1121** loop/schema forward shell_session cols/rows; **1120** shell_session native PTY TIOCSWINSZ; **1119** shell_session native posix_openpt PTY; **1118** shell_session OwnerLog PTY via util-linux script; **1117** docs/11 shell_session OwnerLog honesty; **1116** shell_session start/write/close OwnerLog under EXTENDED; **1115** no-ambient-fallback registry-only args carve; **1114** best_of_n EffectHost-admit; **1113** docs/09 shell_session EffectHost honesty; **1112** doctor/posture name code_mode createRuntime default; **1111** docs/09 code_mode EffectHost honesty; **1110** EffectHost-on defaults HZ_CODEMODE_EFFECT_HOST=1; **1109** shell_session close registry carve; **1108** code_mode EffectHost-admit under HZ_CODEMODE_EFFECT_HOST=1; **1107** agent EffectHost-admit + preview.stop OwnerLog; **1106** preview.start OwnerLog EXTENDED; **1105** MCP list_changed push-wake; **1104** MCP list_changed peer poll kick; **1103** docs/09 MCP list_changed honesty; **1102** McpManager.report listChangedGeneration; **1101** doctor/posture name MCP sticky generation; **1100** MCP list_changed sticky generation; **1099** LocalKernel+docs/11 policy-allow principal:policy parity; **1098** policy-allow citations stamp principal:policy; **1097** shell install -d UNKNOWN observe-settle evidence; **1096** MCP list_changed poll resolve without createRuntime apply; **1095** EffectHost-on defaults MCP list_changed poll 500ms; **1094** shell symlink ln -s UNKNOWN observe-settle evidence; **1093** shell install UNKNOWN observe-settle evidence; **1092** shell mv UNKNOWN observe-settle evidence; **1091** shell cp UNKNOWN observe-settle evidence; **1090** shell hardlink ln UNKNOWN observe-settle evidence; **1089** shell truncate UNKNOWN observe-settle evidence; **1088** ensure local key then default crypto mint; **1087** shell rmdir UNKNOWN observe-settle evidence; **1086** shell rm UNKNOWN observe-settle evidence; **1085** shell chmod UNKNOWN observe-settle evidence; **1084** crypto mint defaults whenever local key present; **1083** EffectHost-on defaults crypto mint when key present; **1082** humanSig mint gate under crypto flag; **1081** shell touch UNKNOWN observe-settle evidence; **1080** human crypto verifier honesty; **1079** LocalKernel JSONL .head Bun fence; **1078** LocalKernel write/edit expectedParent plan pin; **1077** LocalKernel batch overwrite plan-time leaf pin; **1076** LocalKernel delete/rename plan-time pins; **1075** LocalKernel edit/batch read-time leaf pin; **1074** MCP list_changed drainOnly + background poll; **1073** Bun LocalKernel atomic identity pins; **1072** legacy state migrate Bun fence; **1071** delete/rename race-hook evidence; **1070** kernel control-seal Bun fence; **1069** harness gitignore Bun fence; **1068** session-location Bun fence; **1067** kernel rename source/dest pins; **1066** kernel delete expected_leaf/expected_parent; **1065** kernel atomic write expected_leaf/expected_parent; **1064** kernel overwrite leaf `(dev,ino)` pin; **1063** kernel create-path raced-leaf refuse; **1062** expectedParent wired; **1061** writeAtomic expectedParent; **1060** Bun create-path raced-leaf refuse; **1059** grow/rewind expectedLeaf; **1058** apply_patch/ast_edit/undo expectedLeaf; **1057** edit expectedLeaf; **1056** writeAtomic/write expectedLeaf; **1055** undo create-reversal pin; **1054** apply_patch fence preimage recheck; **1053** parent pin; **1052** leaf pin; **1051** Bun writeAtomic symlink-leaf refuse; **1050**/**1051** Bun writeAtomic overwrite leaf pin + symlink-leaf refuse; **1049** share-replay Bun fence; **1048** oauth-credential-db/request-dump/ratchet Bun fence; **1047** env/history/export/grow-dream/eval-run Bun fence; **1046** TUI draft/handoff/prefs Bun fence; **1045** eval-seed/bench/head-to-head Bun fence; **1044** JSONL-.head/batch-runner Bun fence; **1043** catalog-cache/oauth-refresh.gen Bun fence; **1042** JSONL/shell-bg/CDP/replay/trust/human-keys/user-config Bun fence; **1041** onboarding/archive/review-fork/saved-allows.json/spill Bun fence; **1040** spend-ledger/session-goal/blobs/transcript/verification Bun fence; **1039** skills/memory Bun fence; **1038** codemode MCP materialize fence; **1037** repo-map/symbol-graph Bun fence; **1036** codemode-kv Bun fence; **1035** reduced shell FS observe-settle; **1034** batch rename symlink refuse; **1033** standalone symlink refuse; **1032** fs.batch symlink refuse; **1031** single mkdir created-delta; **1030** fs.batch parent pin; **1029** fs.edit/write parent pin; **1028** fs.delete parent pin window; **1027** spawn-path mkdir -p created-delta; **1026** delete parent pin; **1025** rename parent pin; **1024** atomic write parent pin; **1023** atomic write refuses symlink; **1022** rename refuses symlink; **1021** delete refuses symlink; **1020** fs.delete identity pin; **1019** shellPostimages created stamp; **1018** mkdir -p created-delta; **1017** in-kernel ln race recheck; **1016** in-kernel touch identity; **1015** in-kernel rmdir identity; **1014** in-kernel rm identity; **1013** chmod/truncate fd identity; **1012** install/cp dest race recheck; **1011** in-kernel mv identity recheck; **1010** SessionStore mutator Bun fences; **1009** appendMessage Bun fence; **1008** fs.rename dest parent/leaf (dev,ino) pin; **1007** SessionStore migrate Bun fence; **1006** fs.rename source (dev,ino) pin; **1005** install -d as MkdirParents; **1004** checkpoints Bun fence; **1003** nested observe depth/node budgets 12/256; **1002** saved-allows SQLite Bun fence; **1001** change-journal Bun fence; **1000** in-kernel atomic `cp` + reduced octal `chmod` + `fs.write` overwrite `(dev,ino)` pin; **999** fs.edit `(dev,ino)` read→commit pin; **998** MCP list_changed drain-on-RPC + poll-on-invoke refresh; **997** P0 spine reduce — NO_AMBIENT force, timeoutMs OwnerLog, ln/multi-path in-kernel, fs.batch write→edit settle, edit O_NOFOLLOW, TLS E2E when OpenSSL present; **996** kernel persistent MCP session; **995** interactive /mcp refresh; **994** TUI /mcp refresh; **993** Runtime.refreshMcp; **992** refreshKernelListed; **991** kernel oneshot McpToolCaller; **990** McpManager kernel listOnly register; **989** kernel MCP tools/list oneshot; **988** MCP config env/cwd into kernel oneshot; **987** product loop MCP config argv → kernel stdio; **986** kernel MCP stdio tools/call under EXTENDED + optional product `command`; **985** MCP metadata-admit on EffectHost refuse under EXTENDED; **984** hooks.json via kernel hook.exec + stdin under EXTENDED; **983** tryKernelMcpInvokeRoute; **982** tryKernelHookExecRoute; **981** EffectHost-on R172 keyed default; **980** pin-matching helpers + rate-limit flood harden; **979** R170-on widen rolled back; **978** EffectHost-on NO_AMBIENT default; **977** EXTENDED MCP ambient honesty; **976** EXTENDED hook-suppress honesty + WSL gate hang/latency; **975** no-ambient default under require; **974** R172 keyed default under EffectHost=require; **973** R170 SQLite barrier default under EffectHost=require; **972** scrubEnv GIT_CONFIG family + allowUntrusted×EffectHost + reconcile strict opt-in; **971** EffectHost UI/CLI ambient parity + cross-platform require + EXTENDED/code_mode refuse-by-default + in-kernel mkdir/rmdir/truncate; **970** reduced cp is in-kernel and does not follow a post-preflight symlink; **969** reduced shell paths that leave the sandbox are refused before spawn; **968** kernel shell.exec refuses unknown argv before spawn; **967** kernel shell.exec refuses unobserved arbitrary_fs and likely_net argv before spawn; **966** mixed-score apply_patch does not Bun-apply on a trusted kernel; **965** release kernel pin matches this tree's release build; **964** mkdir -p receipt rows name each resultant directory; **963** TS receipts observe rmdir, truncate, and install; **962** TS receipt postimage accepts plain rm; **961** plain one-path rm records an absent postimage; **960** structural calls count optional, newline, and template sites; **959** verified write rechecks ancestor directory identity; **958** unrouted simple shell and kernel transport errors are final; **957** timeoutMs shell refused under default/=1; **956** read-only MCP stays refused when the strict opt-out is set; **955** untrusted undo refuses local restore; **954** untrusted shell refuses ambient spawn; **953** untrusted write/edit/apply_patch refuse ambient Bun; **952** unrouted shape-eligible ast_edit refuses ambient Bun; **945** invalid-UTF-8 ast_edit refusal; **946** opt-in no-ambient refusal before untrusted local execution; **947** preserves explicit egress-veth CREATE-off; **948** records OpenSSL-gated TLS E2E skips; **949** adds bounded recursive mkdir resultant postimages; **950** binds rename recovery to source-preimage pins; **951** records live `runTurn` provider cache reads (128 tokens on two turns), with full default prompt/tool layout still unverified) (stop-of-day [`STOP-OF-DAY-2026-11-20.md`](STOP-OF-DAY-2026-11-20.md); honesty [`audit/deep-audit-2026-11-20.md`](audit/deep-audit-2026-11-20.md); viability [`audit/competitive-viability-audit-2026-11-20.md`](audit/competitive-viability-audit-2026-11-20.md)). Earlier latest: **744** interactive TTY model picker & command palette & prefix autocomplete & prompt queue combiner & goal driver; **743** Three-Layer Termination Gate & First-Time Auth Wizard & R170 settle expansion; **742** smart key auto-detection & interactive `/model` selector & fuzzy resolver & auth diagnostics; **741** G1 wire projection & TUI chat bar validation & 8/8 gates; **740** authority response & test stability; **739** docs-consistency P1/P2 closure; **738** cite/steal/GOAL honesty; **737** competitive viability; **736** doc honesty; **735** spend grant. P0 spine still OPEN — gates-green ≠ release |
| Research | `repo_take/little-coder` @ `89d4fa0…`, `repo_take/aider` @ `5dc9490…` (gitignored); full local clone set `repo_take/{grok-build @ 2bdd1d6, codex @ c0cc9fc, opencode @ 196a5ee, oh-my-pi @ 21f1188, plandex @ e2d7720, learn-harness-engineering @ a9342ff, claude-code-src, engram-mcp, codebase-memory-mcp, pi}` — several HEADs are newer than the pins in `research/upstream-pins.md` (see `30-steal-list.md` §9 provenance caveat). `learn-harness-engineering` added 2026-11-21 (cited in rulings **743**/**744**, previously missing from the source table). |
| Never claim | Shell-net **`enforced`** |
| WSL caveat | `kernel/tests/sandbox_exec.rs` may fail without CAP/Landlock |
| Defect register D-1…D-13 + follow-ons (2026-11-23) | Closed at the stated bar; rulings **889–925, 936, 938–948** in `28` §3 (Windows trusted launch, hook spawn admission, named MCP/hook refusals, read-only MCP default refusal, R170 subprocess coverage, reduced shell observe, live NVIDIA validation, 9th repo gate). Residuals named there (D-6 state-directory create-to-ACL interval, bare/current/root paths, and file persistence after ACL refusal, H-29 peer blocked by a Bun runtime crash, kernel-owned barrier). P0 done-bars still OPEN | `28` §3; `GOAL-PROGRESS.md` § Defect register |
| First action | `git status` / `git diff --stat` |

**Owner commit (2026-11-13):** when you say **commit** → one commit (docs + implementation), not docs-only.

> **2026-12-12 status note:** Ruling ceiling **1264** (**1264** sysctl read StreamOnly; **1263** ip/iptables LikelyNet; **1262** jsonl-chain-head ≠ OwnerLog pin; **1261** reconcile-latch ≠ OwnerLog pin; **1260** timeout/nice/nohup ArbitraryFs; **1259** sponge reduced FS + observe-settle; **1258** kill/pkill ArbitraryFs; **1257** stream-only ps/ss/lsof; **1256** stream-only bc/expr/numfmt; **1255** stream-only jq/yq/tidy; **1254** effect-ledger ≠ OwnerLog pin; **1253** jsonl-append ≠ OwnerLog pin; **1252** SessionStore ≠ OwnerLog posture pin; **1251** stream-only search/diff/uniq; **1250** MCP live push subscribe ≠ supported pin; **1249** Windows ConPTY ≠ OwnerLog pin; **1248** stream-only text filters; **1247** tee -i reduced FS + observe-settle; **1246** MCP tools subscribe honesty; **1245** stream-only df/printenv; **1244** stream-only date/cal; **1243** stream-only inspect; **1242** stream-only digest/codec; **1241** tee/MCP posture honesty; **1240** MCP prompts subscribe honesty; **1239** MCP resources subscribe honesty; **1238** multi-path tee observe-settle; **1237** tee -a observe-settle; **1236** shell tool stdin; **1235** multi-path tee; **1234** tee observe-settle; **1233** shell stdin ferry; **1232** reduced tee/tee -a; **1231** apply_patch first-hit; **1230** MCP catalog; **1229** Landlock stdin poll; **1228** SessionStore ≠ OwnerLog pin; **1227** code_mode OwnerLog close drains write-chain; **1226** code_mode runner OwnerLog materialize; **1225** code_mode OwnerLog write-chain; **1224** code_mode OwnerLog framed E2E; **1223** code_mode OwnerLog detach; **1222** process.spawn.read; **1221** process.spawn detach env; **1220** process.spawn detach/write/close; **1219** code_mode framed-IPC residual honesty; **1218** tryKernelProcessSpawnRoute; **1217** process.spawn OwnerLog EXTENDED; **1216** hermetic TLS CA refuse; **1215** kernel/ledger spine ≠ OwnerLog honesty; **1214** jsonl spine ≠ OwnerLog honesty; **1213** SessionStore Bun fence ≠ OwnerLog honesty; **1212** Bun ambient shell_session win32 piped honesty; **1211** MCP list_changed stamp mkdir skip; **1210** Windows shell_session piped honesty; **1147** tool-path preview.start OwnerLog; **1146** tool-path shell_session.start OwnerLog; **1145** tool-path shell_session.write OwnerLog; **1144** tool-path shell_session.resize OwnerLog; **1143** doctor/posture name MCP listKind evidence; **1142** shell_session registry PTY/SIGWINCH stamps; **1141** kernel prompts listKind cargo evidence; **1140** Bun mcp.invoke surfaces listKind; **1139** Bun shell_session.resize typed SIGWINCH; **1138** Bun shell_session.start sigwinchSent; **1137** prompts list_changed listKind parity; **1136** docs/09 shell_session SIGWINCH honesty; **1135** MCP listOnly listKind resources/prompts; **1134** MCP spawn/RPC listChangedMethod kind; **1133** doctor/posture name shell_session SIGWINCH; **1132** MCP list_changed method-gated tools refresh; **1131** Bun surfaces MCP listChangedMethod; **1130** MCP drainOnly listChangedMethod; **1129** docs/11 shell_session start SIGWINCH honesty; **1128** shell_session native start SIGWINCH; **1127** docs/09 MCP resources/prompts list_changed honesty; **1126** doctor/posture name MCP resources/prompts list_changed; **1125** MCP resources/prompts list_changed drain; **1124** shell_session.resize SIGWINCH; **1123** doctor/posture name shell_session.resize; **1122** shell_session.resize OwnerLog; **1121** loop/schema forward shell_session cols/rows; **1120** shell_session native PTY TIOCSWINSZ; **1119** shell_session native posix_openpt PTY; **1118** shell_session OwnerLog PTY via util-linux script; **1117** docs/11 shell_session OwnerLog honesty; **1116** shell_session start/write/close OwnerLog under EXTENDED; **1115** no-ambient-fallback registry-only args carve; **1114** best_of_n EffectHost-admit; **1113** docs/09 shell_session EffectHost honesty; **1112** doctor/posture name code_mode createRuntime default; **1111** docs/09 code_mode EffectHost honesty; **1110** EffectHost-on defaults HZ_CODEMODE_EFFECT_HOST=1; **1109** shell_session close registry carve; **1108** code_mode EffectHost-admit under HZ_CODEMODE_EFFECT_HOST=1; **1107** agent EffectHost-admit + preview.stop OwnerLog; **1106** preview.start OwnerLog EXTENDED; **1105** MCP list_changed push-wake; **1104** MCP list_changed peer poll kick; **1103** docs/09 MCP list_changed honesty; **1102** McpManager.report listChangedGeneration; **1101** doctor/posture name MCP sticky generation; **1100** MCP list_changed sticky generation; **1099** LocalKernel+docs/11 policy-allow principal:policy parity; **1098** policy-allow citations stamp principal:policy; **1097** shell install -d UNKNOWN observe-settle evidence; **1096** MCP list_changed poll resolve without createRuntime apply; **1095** EffectHost-on defaults MCP list_changed poll 500ms; **1094** shell symlink ln -s UNKNOWN observe-settle evidence; **1093** shell install UNKNOWN observe-settle evidence; **1092** shell mv UNKNOWN observe-settle evidence; **1091** shell cp UNKNOWN observe-settle evidence; **1090** shell hardlink ln UNKNOWN observe-settle evidence; **1089** shell truncate UNKNOWN observe-settle evidence; **1088** ensure local key then default crypto mint; **1087** shell rmdir UNKNOWN observe-settle evidence; **1086** shell rm UNKNOWN observe-settle evidence; **1085** shell chmod UNKNOWN observe-settle evidence; **1084** crypto mint defaults whenever local key present; **1083** EffectHost-on defaults crypto mint when key present; **1082** humanSig mint gate under crypto flag; **1081** shell touch UNKNOWN observe-settle evidence; **1080** human crypto verifier honesty; **1079** LocalKernel JSONL .head Bun fence; **1078** LocalKernel write/edit expectedParent plan pin; **1077** LocalKernel batch overwrite plan-time leaf pin; **1076** LocalKernel delete/rename plan-time pins; **1075** LocalKernel edit/batch read-time leaf pin; **1074** MCP list_changed drainOnly + background poll; **1073** Bun LocalKernel atomic identity pins; **1072** legacy state migrate Bun fence; **1071** delete/rename race-hook evidence; **1070** kernel control-seal Bun fence; **1069** harness gitignore Bun fence; **1068** session-location Bun fence; **1067** kernel rename source/dest pins; **1066** kernel delete expected_leaf/expected_parent; **1065** kernel atomic write expected_leaf/expected_parent; **1064** kernel overwrite leaf `(dev,ino)` pin; **1063** kernel create-path raced-leaf refuse; **1062** expectedParent wired; **1061** writeAtomic expectedParent; **1060** Bun create-path raced-leaf refuse; **1059** grow/rewind expectedLeaf; **1058** apply_patch/ast_edit/undo expectedLeaf; **1057** edit expectedLeaf; **1056** writeAtomic/write expectedLeaf; **1055** undo create-reversal pin; **1054** apply_patch fence preimage recheck; **1053** parent pin; **1052** leaf pin; **1051** Bun writeAtomic symlink-leaf refuse; **1050** overwrite leaf pin; **1049** share-replay; **1048** oauth-credential-db/request-dump/ratchet; **1047** env/history/export/grow-dream; **1046** TUI draft/handoff/prefs; **1045** eval-seed/bench/head-to-head; **1044** JSONL-.head/batch-runner; **1043** catalog-cache/oauth-refresh; **1042** JSONL/shell-bg/trust/human-keys; **1041** onboarding/archive/spill; **1040** spend-ledger/blobs/transcript; **1039** skills/memory; **1026** delete parent pin; **1025** rename parent pin; **1024** atomic write parent pin; **1023** atomic write refuses symlink; **1022** rename refuses symlink; **1021** delete refuses symlink; **1020** fs.delete identity pin; **1019** shellPostimages created stamp; **1018** mkdir -p created-delta; **1017** in-kernel ln race recheck; **1016** in-kernel touch identity; **1015** in-kernel rmdir identity; **1014** in-kernel rm identity; **1013** chmod/truncate fd identity; **1012** install/cp dest race recheck; **1011** in-kernel mv identity recheck; **1010** SessionStore mutator Bun fences; **1009** appendMessage; **1008** rename dest parent/leaf pin; **1007** session migrate fence; **1006** rename source pin; **1005** install -d; **1004** checkpoints Bun fence; **1003** nested observe budgets; **1002** saved-allows Bun fence; **1001** change-journal; **1000** in-kernel `cp`/`chmod` + write pin; **999** edit pin; **998** MCP list_changed drain/poll). P0 spine and release qualification remain OPEN — not `RELEASED`, root `LICENSE` absent, shell-net never `enforced`.

---

## Z. What to implement first (P0 order)

1. EffectHost: **343–348** strict facades, reduced edit parity and direct Rust OwnerLog; **349** adds transport-refusal finality, trusted-kernel R170 Bun guard preflight, preimage pins and *early refusal* of nonatomic multi-op apply_patch; **539** adds reduced OwnerLog `fs.batch` (exact write-ops only) for multi-file exact apply_patch. **OPEN:** universal kernel guard-authorize+execute, missing entrypoints, full atomic patch/edit/fuzz parity (not just exact writes), complete merge/fuzz, historic replay. **350** adds latest-state file replay (not historical snapshots or shell effects). **351** adds live Guard `allow` inside the same kernel OwnerLog lock and launch-time workspace binding for direct kernel mutations only; **352** adds a private controlling-parent credential for kernel lease/grant/allowlist and caller-receipt minting, refuses privileged fallback after trusted loss and in strict untrusted mode; it does NOT authenticate human approval or remove ambient Bun effects. **682**/**712** stamp `principal:"human"` for session-attested attribution; Wave A (§Z `Z-P0-6`) implemented Rust Ed25519 human-principal verification (`kernel/src/human_principal.rs`, `principalVerified: true`) and TS canonical signing (`human-principal-keys.ts`, `human-approval-principal.ts`) — default-on enforcement across all hosts remains OPEN.
2. R170: **344** opt-in TS latch; **348** default-on Rust direct-effect OwnerLog / cross-process flock; **349** versioned durable executing marker + *provable prepare-only crash release*, not general UNKNOWN release, and trusted-guard preflight; **695**/**699** reduced overlap gates (`(dev,ino)` + dangling-symlink chain fail-closed); **691**/**718** hook spawn refuse under reconcile latch/observe-pending (preTool + observation). **OPEN:** universal atomic Bun/TS admission, executing UNKNOWN recovery beyond prepare-only/attested abandon/**714**/**722**/**733** partial fs.write/edit/delete observe-settle (shell/`fs.batch`/`fs.rename` still OPEN), full alias-race TOCTOU, kernel-owned hooks OwnerLog / session lifecycle, full docs/13.
3. Egress: product netns path without `enforced`  
4. Wave 0: R172 verify + hz.* honesty; G1 wire (**719** trusted product default-on V2 projection; Wave B §Z `Z-P0-6` removed `"allow"` from `GuardDecisionValue` in `app/src/contracts.ts` and kernel/TS runtime in favor of `ask`+`leaseId`/`deny`; untrusted-path default-on + legacy raw mint residuals still OPEN)  
5. Then §7 OPEN rows (§C) by family; Wave E after spine moves  

Rulings ladder: [`28-implementation-status.md`](28-implementation-status.md) §3. Wave honesty: [`GOAL-PROGRESS.md`](GOAL-PROGRESS.md).

---

## Summary counts

| Source | OPEN | DONE | REJECTED | SKIP | TOTAL |
|---|---:|---:|---:|---:|---:|
| §7 steal rows (`30` §2) | **16** | 52 | 2 | 2 | **72** |
| §8 repo-take #1–18 | 16 | 0 | 0 | 1 | 18 |
| forge T-1–T-20 | 1 | 19 | 0 | 0 | 20 |
| second-wave §5 partial lines | 186 (index §V) | — | — | — | — |

> Count note: table above is a **2026-11-17 archive snapshot** (15 `OPEN` + `G-1` `PARTIAL` = 16; SKIP D-4, H-6). Prefer live PARTIAL/OPEN inventory in [`STOP-OF-DAY-2026-11-20.md`](STOP-OF-DAY-2026-11-20.md) §2 and §C / §R below (e.g. **F-4** is **PARTIAL — TESTED**, not CLOSED). Do not treat these header counts as current.

---

## A. P0 prototype trust spine (done bars not met)

| # | Area | Still open | Done bar | Docs / code |
|---:|---|---|---|---|
| 1 | Full EffectHost | **343–350** direct execution, OwnerLog, transport refusal and latest-file observe; **351** Guard under OwnerLog + workspace bind; **539**/**548**/**552**/**553**/**627**/**630**/**631**/**646** reduced `fs.batch` + `EDIT_REPAIR`; **649**–**653**/**702**/**721** require preflight + undo route + hooks suppress + compound shell refuse + never-routable refuse + MCP spawn refuse + mutating `mcp.invoke` fail-closed under EffectHost-on. Raw lease mint still untrusted as human proof; Bun first-hit fuzz; hooks.json kernel-routed under EXTENDED (**984**); MCP metadata-admit / stdio oneshot under EXTENDED (**985**–**989**) + McpManager kernel listOnly register (**990**) + kernel oneshot caller (**991**) + refreshKernelListed (**992**) + Runtime.refreshMcp (**993**) + TUI /mcp refresh (**994**) + interactive /mcp refresh (**995**) + kernel persistent MCP session (**996**) + list_changed drain/poll (**998** — ambient Bun spawn still refused **702**/**977**; push not live); read-only mcp.invoke refused under `=default`/`=1` (**956**); shape-ineligible write/edit/apply_patch/ast_edit refuse under EffectHost-on (**667**, **937**), rulings **945**–**946** refuse invalid-UTF-8 AST projection misses under default/opt-in and wire the opt-in no-ambient refusal before untrusted local execution; **952** refuses unrouted shape-eligible ast_edit under default/=1; **953** refuses write/edit/apply_patch when the Rust kernel is untrusted; **954** refuses shell when the Rust kernel is untrusted; **955** refuses undo when the Rust kernel is untrusted; **956** refuses read-only mcp.invoke under default/=1 even when HZ_EFFECT_HOST_MCP_READONLY_STRICT=0; **957** invalid timeoutMs refuse; **997** finite timeoutMs OwnerLog-eligible + NO_AMBIENT force (unprojected patches refuse ambient Bun); **958** unrouted simple shell / thrown kernel error final; mixed-score apply_patch does not Bun-apply (**966**) | Kernel owns or refuses every effect, full independent observe, `=require` kernel edit parity | `effect-host-runtime.ts`, `effect-host-posture.ts`, `effect-host-mcp-invoke.ts`, `loop.ts`, `mcp/` |
| 2 | Postimage / Rust observe | **348** direct receipt/result observe; **349** double-read preimage; **350** latest-file-state replay; **356** archives new direct-file postimages in 64-MiB bounded SHA-256 CAS with independent verification of *superseded* versions, fail-closed UNKNOWN on archive failure; **542** settled kernel `shell.exec` archives stdout/stderr as `streamEvidence` (streamChecked, not unsupportedEffects); **654** superseded CAS overwrite replay report (`historicalOverwriteReplayed` / `history.overwriteReplay`); **669**/**686** reduced shell argv `rm -f`/`touch`/`mkdir -p`/`cp`/`mv` records path postimages on settle (not arbitrary shell FS/net); **697** nested `childEffectIds` OwnerLog postimage/stream observe on `effect.owner.postimage.verify` + session verify (bounded; not full R172); **700** reduced absent-path reconstruction (`absenceReconstruct` + `history.absenceReplay` — explicit absence vs `identity_uncertain`, not byte CAS); **709** named `legacyClassify` on postimage verify (`legacy_unverifiable` rows, CAS backfill refused); **752**/**767** CAS deleted-byte reconstruction; **816** multi-version reconstruction (ALL superseded archived versions of a deleted path now reconstruct, not just last — `effect_history.rs::reconstruct_deleted_from_cas` per-path Vec); **940** incomplete bounded TypeScript workspace snapshots (depth/count cap or scan error) now yield unstable evidence; **943** exact one-path `rmdir` records a reduced absent-path postimage; **949** `mkdir -p` emits up to 64 resultant directory-component postimages (not creation deltas); the Unix owner integration passes under WSL Ubuntu 24.04. `arbitrary_fs`, `likely_net`, and `unknown` shell argv are refused before spawn (**967**/**968**). Reduced shell paths that resolve outside the sandbox are refused before spawn (**969**). Reduced `cp` is in-kernel `O_NOFOLLOW` (**970**); **1000** routes `cp` through atomic `in_kernel_cp` + reduced octal `chmod` observe/execute. **1003** raises nested observe budgets (12/256); **997** adds multi-path execute + `ln`/`ln -s` in-kernel observe/execute. Deep universal nested observe remains OPEN | Rust observes every effect class; complete historical replay tested | `effect_absent_reconstruct.rs`, `effect_legacy_unverifiable.rs`, `effect_host.rs`, `effect_history.rs`, `effect_nested_observe.rs`, `fs_delta_observe.rs`, `effect-absent-path-reconstruct.ts`, `effect-legacy-unverifiable.ts`, `receipt-postimage.ts`; `audit/p0-eight-requirements-2026-11-14.md` |
| 3 | Full R170 | **344/348/349** TS latch, kernel OS lock and narrow no-execute recovery; **351** Guard decision executes under the direct kernel OS lock, with hashed evidence for both rename permits; **655** attested executed-UNKNOWN abandon clear-release (not auto-settle); **714**/**722**/**733** partial executed-UNKNOWN observe-settle for kernel `fs.write`/`fs.edit`/`fs.delete` under OwnerLog flock + `argsDigest` replay; **749**/**750**/**766**/**771**/**777** `fs.rename`/`fs.batch`/read-only-shell observe-settle; **816** same-path write→rename in `fs.batch` now settles (both endpoints bound, destination bytes matched); **950** standalone rename recovery now requires a matching source-preimage digest, with `fs.batch` preserving that pin (partial); **997** same-path write→edit / edit→delete observe-settle + edit O_NOFOLLOW read (partial); **999** edit `(dev,ino)` pin; **1000** `fs.write`/batch write overwrite `(dev,ino)` pin (partial); **1001**/**1002**/**1004** journal/saved-allows/checkpoints Bun fence (advisory). ruling **935** adds a reduced in-run `shell_bg op=kill` refusal under UNKNOWN; **941** refuses command-name-unclassified `shell.exec` observe-settle before replay spawn; **942** rejects path-qualified executable names before basename-based effect classification; Bun/hook/MCP/extension cross-process atomic fencing, authenticated authorization principals, and full alias races OPEN | Kernel-owned mandatory barrier and independent execute/observe settlement | `13-tui.md`, `effect-reconcile-block.ts`, `effect-reconcile-latch-store.ts` |
| 4 | MITM / routed egress | **315–341** probe prototypes; **348** rejects unconfined raw kernel arbitrary shell and adds `ops/usernetns-direct-tcp-denial-smoke.sh` (disposable user+net namespace TCP denial only); **656** product-default CREATE hermetic prove path (opt-in; CAP/nsenter). Ruling **947** preserves explicit `HZ_SANDBOX_VETH_CREATE=0` during product env merge (not an isolation proof); **948** keeps OpenSSL-dependent TLS E2E cases skipped rather than falsely failing on placeholder PEM when OpenSSL is absent; **997** verified hermetic CONNECT terminate E2E when OpenSSL is present. Product shell/proxy/TLS E2E and default-on routing OPEN — never `enforced` | Product netns E2E; never `enforced` | `egress-*.ts`, `kernel/` |

## B. Wave 0 spine residuals

| Item | Open work | Rulings |
|---|---|---|
| RC-18 `hz.*` | **50/50** shipped rows mapped; **44/44** canonical names; **32** literal `hz.*` emitters; **0** canonical without emitters (**439**–**454**) | **174b**, **358**–**416**, **432**–**434**, **439**–**454** |
| R172 | **350** RC-7 owner-terminal subset; **357** verifies nested parent/child event hashes/anchors; **360** indexes child receipt links from one verified snapshot and marks legacy v1 IDs unbound; **361** adds backward-compatible v2 hashes covering effect/postimage/child sidecars across Rust/TS; **456** nested receipt-graph replay; **478** nested child event-stream replay; **657** `parentReceiptId`; **688** kernel `issuerStamp`; **725** TS chain verify + doctor keyed attestation. Full authenticated receipt issuer and universal keyed attestation still OPEN | **284**, **289**, **292**, **322**, **350**, **357**, **360**, **361**, **456**, **478**, **657**, **688**, **725** |
| kernel fs.edit | **345/347** reduced unique indented/trim/anchored repair; **349** optional SHA-256 preimage pin before prepare and immediately before kernel edit, without external CAS. General merge/fuzz, full line patch and universal strict routing remain OPEN | **335–339**, **345**, **347**, **349** |
| apply_patch | **349** prevents partial kernel writes; **353** single-file exact multi-hunk → ONE preimage-pinned atomic Rust `fs.write`; **539**/**548**/**552**/**553**/**630**/**631**/**646** multi-file exact Add/Update/Move/Delete + kernel-unique `EDIT_REPAIR` multi-hunk/batch via reduced OwnerLog `fs.batch`. Bun first-hit fuzz and ambiguous plans still refuse / Bun-only under `=require`. General kernel patch parity OPEN | **306**, **313**, **323**, **349**, **353**, **539**, **548**, **552**, **553**, **630**, **631**, **646** |
| **338** hydrate / owner | **343** reload, **348** direct Rust flock/duplicate/UNKNOWN, **349** v2 no-execute recovery + trusted Bun guard preflight; **351** Guard policy admission now under Rust owner lock for direct effects, not Bun/SQLite. Universal transactional session fencing and executed-UNKNOWN release OPEN | **338**, **343**, **348**, **349**, **351** |
| Batches 1–9 topic branch | **343–510** committed on `audit-remediation`; batches 10+ landed as rulings **485–522**. Verify commits/PR explicitly; no merge or release implied | §0 above |

### B.1 Queued (not formal §7 yet)

| ID | Item | Pointer |
|---|---|---|
| **E-5** | aider `watch.py` ai!/ai? | `30` §0.1.1 |
| **LC-*** | little-coder TAKE pack | §J + `research/steal-little-coder-aider.md` |

## C. §7 status mirror (execute non-DONE / PARTIAL residuals; DONE rows kept for traceability)

| ID | Title | Status (from `30-steal-list.md` §2) |
|---|---|---|
| **B-2** | Per-message relevance budget that expands when no files are in context + 3-step map fallback ladder | **done** (rulings **191**, **518**): `repo-map-context.ts` derives "no files in context" from the conversation (path mentions + session-scoped read/edit tracker); budget doubles, is capped at `contextWindow - 4096` (aider padding), honors `HZ_MAP_MULTIPLIER_NO_FILES`, and explicit `focus` still wins. Focus→repo→plain ladder preserved. |
| **B-4** | Cache layout as an explicit invariant (stable slabs first, 3 breakpoints, `cacheable_messages()` largest-prefix computation) + keep-alive pings during idle (`AIDER_CACHE_KEEPALIVE_DELAY`) | **partial — TESTED** (rulings **200**, **222**, **223**, **246** stub, **276**, **277**, **542**, **692**/**951**: product-default Anthropic breakpoints ON; doctor `provider.cache.hit` hermetic probe; `HZ_LIVE_CACHE=1` live test passed; controlled `runTurn` live sample reported 128 cache-read tokens on both turns; residual full default system/tool prefix + breakpoint/keep-alive validation) |
| **B-5** | Frozen fingerprinted prefix + append-only log; `syncMessages` truncates to longest byte-stable prefix on rewrite; per-provider gate from data (`auto`) | **done** (rulings **27**, **470**, **482**, **489**): frozen sha256 `StablePrefix` (system+tools), full `AppendOnlyLog` with drift rebuild, and a per-provider `auto` gate from committed local capabilities. Residual notes in 489 are empirical (measured KV-cache) rather than missing mechanisms. |
| **B-7** | Structural read summaries + line/byte caps with spill-to-artifact; shell minimiser default-on | **done** (rulings **499**, **518**): spills emit a stable `hz://artifact/<sha256>` URI alongside the raw path (file + blob CAS), and `read` resolves it with a bare-64-hex allowlist, containment and a size cap; malformed/unknown ids fail closed. |
| **C-5** | Check budgets **before** the call; `0 = unlimited` uniformly; separate non-liftable wall-clock limit; global lock-guarded spend ceiling for batch runs | **done** (rulings **15**, **508**, **514**): `runBatchCli` constructs one workspace `SpendLedger` from `HZ_SPEND_LIMIT_USD` and passes it to every row; `0 = unlimited` preserved. Live per-row cost settlement into the shared ledger remains a named residual. |
| **C-7** | Auto-background long commands (default on, 60 s threshold) racing a steering signal | **partial — TESTED** (rulings **191**, **490**): the auto-background↔steer race is closed with a live-pid notice; residual: the real Responses `response.steer` WebSocket wire (C-9). |
| **C-8** | Re-execute an unpaired tool-call tail before the next model call (pairing invariant preserved) | **done (scope closed by owner, ruling 513)** (ruling **364**): re-execution of an unpaired tool-call tail before the next provider call is implemented behind `HZ_REEXECUTE_UNPAIRED_TOOL_TAIL=1`. Default-on was declined: replaying a possibly-executed side effect is worse than a visible `UNKNOWN`. |
| **C-9** | Live steering into the in-flight stream; refusal path for image-bearing messages | **partial — TESTED** (rulings **457**, **512**, **538**, **697**): hermetic Responses WS wire + `HZ_RESPONSES_STEER=1` OpenAI product wrap + doctor `provider.responses.steer` hermetic probe. Residual: live OpenAI GPT-6 session with keys; chat-completions still lacks `response.created` id until Responses stream path. |
| **C-10** | Loop guards as one prompt file per failure class, emitted in a `<system-interrupt reason>` wrapper | **done** (rulings **201**, **217**, **372**, **458**, **481**, **491**, **518**): guard-prompt family plus an `empty-response` guard with a pure detector, bounded soft-nudge → hard stop, wired to the loop no-tool branch; genuine end/abort completions are excluded. |
| **C-11** | Thinking effort routed by cheap difficulty judgment; auto ceiling one tier below max; explicit `ultrathink` to reach the top | **partial — TESTED** (rulings **199**, **216**, **464**, **493**, **541**, **551**, **694**: default-on heuristic ≤`high`; `HZ_THINKING_CALIBRATED=1` + session features; opt-in `HZ_THINKING_LIVE_JUDGE=1` weak-model tier with fail-closed local fallback; empirical corpus fit still open) |
| **C-12** | Owner/worker split: per-turn worker over a framed pipe with identity handshake before any work is reserved; closed versioned bootstrap frame | **partial — TESTED** (rulings **22**, **471**, **492**, **522**, **704**): `owner-worker-spawn.ts` drives publish → hello/identity → FIFO reserve over a real `Bun.spawn` NDJSON pipe with Linux `/proc` ancestor check, reduced macOS `ps` ppid walk, fail-closed Windows honesty (preflight + doctor), and an opt-in product path. Residual: Windows parent-walk prove, full R170 cross-process atomicity and live D-6 events over the pipe. |
| **C-13** | Durable per-session admission FIFO with `unknown` as a first-class state that halts followers | **partial — TESTED** (rulings **22**, **359**, **363**, **522**, **529**): parent `admissionId` propagates into subagent turns; batch admit/settle are all-or-nothing SQLite transactions now fenced by a workspace-scoped cross-process lock (WAL enforced by SessionStore), failing closed on lock timeout. Residual: full kernel-owned R170 mandatory barrier — do not call this atomic R170. |
| **D-3** | Boot-relative process births surviving NTP steps and VM resume; spawn ledger with quarantine-on-corruption | **partial — TESTED** (rulings **22**, **473**, **707**, **805**: Linux boot-id tokens when `/proc/stat` btime available; macOS reduced `lstart` legacy births only (no boot-id); Windows fail-closed. **805** adds a pure, unwired `core/monotonic-birth-anchor.ts` re-anchor decision helper (refuse on boot-id/startTicks change, re-anchor on clock divergence with stable identity). Residual: adopt the verdict into `verifyIdentity` fail-closed; quarantine-on-corruption already shipped in `owned-spawn.ts`) |
| **D-5** | Stateless per-action subprocess execution (fresh process per step); kill the whole process group on timeout keeping partial output; uniform 4-key observation contract across environments | **done** (rulings **511**): the uniform 4-key `ObservationV1` (`output`, `returncode`, `exception_info`, optional `extra`) is on every shell ToolResult — success, non-zero exit, abort, timeout, background and pre-execution refusal — while `ToolResult` stays the tool-facing view. Fresh process per step and process-group kill with partial output were already shipped. |
| **D-6** | Turn frames (`delta`/`tool.start`/`approval`/`clarify`/`result`/`finished`), not filesystem diffs - the structural source of near-zero lag | **done** (rulings **492**, **522**): typed `approval` / `clarify` RuntimeEvents emitted from the guard-ask path and a final assistant question, mapped in `session.frame` alongside the legacy notice projection. No wire-format break. |
| **E-1** | Dirty-commit-before-edit, then a separate commit for lint fixes (independently revertible units) | **done** (rulings **191**, **460**, **479**, **496**, **511**): dirty pre-edit checkpoint is default-on in any git repo with `HZ_GIT_DIRTY_COMMIT_BEFORE_EDIT=0` as the explicit opt-out; the separate lint-fix commit stays opt-in on all three edit tools. Owner decision (ruling 513): default-on chosen as the automatic undo path. |
| **E-2** | Commit attribution as a configurable, documented truth table (`--attribute-*`); env-scoped implementation | **done** (rulings **202**, **497**): documented five-cell env/CLI truth table for coauthor / signed-off-by / reviewed-by with CLI precedence and conflict notices; the reduced `--attribute-*` path is byte-identical. |
| **E-3** | LLM commit messages from diff **plus conversation context**, Conventional Commits, weak-model-first with token-limit fallback | **done** (rulings **459**, **475**, **480**, **498**): capped conversation excerpt + staged diff, Conventional Commits normalization, packaged default weak-model map with `HZ_WEAK_MODEL` override and token-limit fallback. |
| **E-4** | Continuous Markdown chat transcript + parser (resume, post-mortem, support at ~zero cost) | **TESTED + VERIFIED** (rulings **80**, **467**, **476**, **485**: `/export` on demand; default-on continuous append under `<state>/transcripts/` (0600 file / 0700 dir, `HZ_MARKDOWN_TRANSCRIPT=0` opt-out); `parseMarkdownTranscript` + `resumeMessagesFromMarkdownTranscript`; `hzcode --restore [path]` → `RuntimeOptions.restoreFromTranscript` → SessionStore seed, fail-closed on missing/corrupt; per-event `appendMarkdownTranscriptEvent` via the central onEvent tap with a cursor shared with `syncMarkdownTranscript`; round-trip parse + resume verified) |
| **F-1** | Narrow the lint signal to compiler-grade errors; render failures as marked tree-sitter excerpts | **done (scope closed by owner, ruling 513)** (rulings **204**, **462**, **486**): errors-only LSP plus marked line/structural (balanced-delimiter/dedent) excerpt windows and user lint commands ship. Grammar-aware tree-sitter ERROR-node windows are formally out of scope under the zero-runtime-dependency rule (decided once for B-1 and F-1). |
| **F-2** | Tell the model what the harness already does for it (pre-commit lint list) | **done** (ruling **191**): `.pre-commit-config.yaml` hook ids are rendered into the main system prompt via `harnessAutomationSection`. |
| **F-3** | User-supplied per-language lint command with catch-all fallback and `filename:line` parsing | **done** (rulings **210**, **462**, **486**): user lint commands, deterministic last-wins catch-all with an ambiguity diagnostic, shell-inert `{file}`, and Windows/ANSI/multi-finding `path:line` parsing with a 200 cap. Grammar-aware tree-sitter excerpts are F-1's clause and remain open there. |
| **F-4** | Evals built from post-mortems; evals that measure cost/latency, not just pass/fail | **partial — TESTED** (rulings **28**, **487**, **519**): per-case usage/cost now flows from a `provider.usage` event with explicit source (`none|harness-estimate|reported`); a pure `cost-reconciliation.ts` compares JSON/CSV invoices, and an opt-in live NVIDIA eval passed. Residual: live invoice truth and shell-net egress. |
| **G-1** | Post-turn background-review fork inheriting the parent's cached prefix byte-for-byte (~26 % measured cost cut), persistence-isolated (`_persist_disabled`, `_session_db = None`) | **partial — TESTED** (rulings **488**, **522**, **531**): detached review-fork worker + `--review-fork`, spend reservation, and a crash-durable content-addressed JSONL journal with idempotent explicit recovery. Residual: live-provider cost capture and invoice reconciliation. |
| **G-4** | Curator: archive-as-maximum (never delete) + pre-run snapshots + pins | **done** (rulings **500**, **515**, **532**): durable NDJSON append log with content-addressed ids and a hash chain, 0700/0600, cross-process lock, bounded read, legacy snapshot migration, and automatic pre-run snapshots/pins/refusals from `curate`. Never deletes history. |
| **G-5** | `/learn` as a prompt, not an engine; knowledge-base layout (lean index + per-chapter references), read one unit at a time | **done** (ruling **198**): `/learn` reads `<state>/learn/index.json`, lists chapter ids with `seeAlso`, and returns one chapter body at a time (12k cap); prompt material only, no engine/graph by design. |
| **G-6** | Untrusted-source hygiene: strip zero-width/bidi characters before distilling (Trojan-Source vector) | **done** (rulings **55**, **66**, **501**): invisible/bidi format controls are stripped at both distill boundaries (curator + review), with shell-side refusal and completion masking already shipped; ANSI/homoglyphs are out of scope. |
| **G-7** | Visible growth surface (learning graph render) | **done** (rulings **502**, **518**): `agent-graph.ts` builds a bounded whole-agent graph (session/tool/skill/proposal nodes, typed edges, hard caps, deterministic cycle-safe render) exposed via `/graph agent`; default views byte-identical. |
| **G-8** | Eval hillclimb gates in the host (approval freshness by content hash, frozen split, held-out-leakage check) | **done** (rulings **503**, **519**, **532**): frozen-split keep/revert with append-only decision log plus `--ratchet-auto`/`HZ_RATCHET_AUTO` post-run feed that consumes `--metrics-out`, idempotent replay and keep-overwrite refusal. |
| **G-9** | Benchmark ground truth computed locally; stimuli encode so paraphrase cannot help; every trial derived from an index | **partial — TESTED** (rulings **211**, **510**, **519**): `--bench-corpus` derives index-graded cases from JSONL with a committed fixture corpus. Residual: the full external if-bench corpus. |
| **H-1** | Model capability/settings as declarative YAML with user overrides + `accepts_settings` negotiation (unsupported param = warning, not 400) | **done (scope closed by owner, ruling 513)** (catalog seam + ruling **472**): capability/accepts_settings negotiation strips unsupported `reasoning_effort` with a notice; config remains JSON with `CONFIG_UNSET` layering. Declarative YAML and user override layers are formally won't-do under the app zero-runtime-dependency rule. |
| **H-2** | Cost accounting distinguishing cache-write/cache-hit with provider multipliers | **partial — TESTED** (rulings **191**, **455**: `Usage.cache*InputTokens` + `usage-cost.ts`; `hz.usage.recorded` carries harness `costMicroUsd`/`currency`/`priceTableRevision`; OpenAI/Anthropic adapters parse when present; loop notice; **OPEN**: live billing truth) |
| **H-3** | Config keys naming the class (short name or import path); `UNSET` sentinel merge for layered config | **done (scope closed by owner, ruling 513)** (rulings **198**, **484**): closed short-name→module maps plus documented import-path resolution and `CONFIG_UNSET` layering ship. Dynamic import of arbitrary paths / a plugin registry is a refused trust posture, not a pending gap. |
| **H-4** | Model class owns `format_message`/`format_observation_messages` (dialect switch = config change) | **done** (rulings **494**, **517**, **530**): `formatMessageClass` resolves on `HzConfig` and is consumed by Anthropic, OpenAI, OpenAI-compatible, Google and Ollama adapters; `formatObservationMessages` is applied through the shared tool-result helper. Default rendering is byte-identical. |
| **H-5** | Provider-shape repair in tiny single-purpose utils; never in the loop | **done** (rulings **495**, **517**, **530**): adapter-local parse/repair in Anthropic/Google/Ollama/OpenAI routes through pure utils; final assembled tool arguments are validated and malformed ones emit a structured `tool_input_error` instead of a broken tool_call. No loop-level branching. |
| **H-6** | Provider compat as compiled data (KDL cascade, ranked resolver, ambiguity = CI failure) | **deferred (SKIP, owner-confirmed ruling 513)** (ruling **244**): JSON `provider-quirks.compat.json` host→quirk table loaded by `quirks.ts` ships; transform bodies stay code. Full KDL cascade, ranked resolver and ambiguity-as-CI are formally won't-do. |
| **H-7** | Metric contract (Metric / Anchor / Population / Excludes) attached to every published numb | **partial — TESTED** (rulings **505**, **510**, **519**, **530**, **544**–**620**, **804**: grow/effect-reconcile/swebench/session+list+verify+receipt+config-check+models-refresh+list-models+TUI+unknown export/batch selection + `hzcode h2h` counts; residual misc CLI notice producers: verify-artifact/commit counts, review-fork CLI emission) |
| **I-2** | `/tokens`-style per-chunk context cost table with `$` and a remediation hint per row | **partial — TESTED** (rulings **461**, **516**): `/tokens` cross-checks the compaction summary against the durable elision ledger, failing closed on missing/mismatched records. Residual: live provider invoice truth. |
| **I-4** | Observability flags externalising internal state (`--show-repo-map`, `/settings`, local-only analytics log) | **done** (rulings **506**, **522**): local-only analytics catalogue emits `provider.usage`, `guard.decision` and `config.invalid` from real call sites in addition to `session.*`/`cli.flag`; allowlist and no-network enforced by tests. |
| **I-5** | Batch "is it broken or just slow?": per-status histogram + ETA + running cost; Ctrl-C drains in-flight work; Ctrl-C in interactive = user input | **done** (rulings **206**, **483**, **508**, **514**): running cost/ETA plus a pure `interruptAction()` in the TUI — first busy Ctrl-C cancels/steers (draft preserved), second exits, approval Ctrl-C denies; non-TTY surfaces unchanged. |
| **I-7** | Configuration errors self-documenting: fix + doc link + escape hatch inside the exception  | **done** (rulings **507**, **517**, **543**, **545**: self-documenting diagnostics + `$schema` + regenerated schema/CONFIG_KEYS + snake_case class-key aliases known to config check) |
| **I-8** | Onboarding: OAuth-style setup, fuzzy `--list-models`, did-you-mean for unknown models | **done** (rulings **509**, **518**): `--list-models`, did-you-mean, first-run TTY notice, and a seeded fullscreen startup notice with a persisted 0600 seen-once marker; `HZ_NO_ONBOARDING=1` opts out. |
| **J-1** | Standardised prediction schema (`preds.json`) with zero runtime dependency on the benchmark harness | **partial — TESTED** (rulings **191**, **519**, **533**): `preds.json` writer, `--submit`/`--submit-cmd`, and an official SWE-bench argv adapter (`--harness swebench-official`) that invokes the harness through guarded spawn and fails closed. Residual: official harness source, dataset and credentials are external. |
| **J-2** | Resumable batch runs purging stale entries; `--shuffle`/`--slice`/`--filter`; resumable long runs from runner-config snapshot | **done** (rulings **207**, **346**, **466**, **508**, **514**): resumable rows, filter/shuffle/slice, runner-config snapshots, bounded `--concurrency` (max 32), fail-closed terminals, transition persistence and SIGINT drain of in-flight rows. |
| **J-3** | Default-deny network in the agent container - and prove it with a test against a real container | **partial — TESTED** (rulings **43**, **44**, **533**): egress decider, fail-closed sandbox ladder, real-container default-deny proof harness, and a bounded advisory CONNECT proxy (`HZ_EGRESS_PROXY_BIND`) with per-origin deny and content-free audit. Residual: OS-enforced routing through the proxy and a real `CAP_NET_ADMIN` container proof. |
| **J-4** | Own the benchmark manager: typed metric definitions, arms grouped by job prefix, resume without re-specifying | **partial — TESTED** (rulings **466**, **508**, **519**, **533**): typed omp adapters, metrics and resume now map arms to batch rows and reuse `executeBatchJob` with an injected guarded runtime. Residual: full upstream omp metaharness and live benchmark run. |
| **J-5** | Analyse your own session corpus to tune your own tools (read optimiser scripts over real transcripts) | **done** (rulings **213**, **504**, **515**, **531**): full-corpus optimiser reads the real session DB and Markdown transcripts read-only; corrupt post-mortems are skipped and counted without rename or delete, with deterministic bounded output. |

## R. §7 COMPLETE mirror (all A–J rows)

| ID | Bucket | Title | Status |
|---|---|---|---|
| **A-1** | DONE | Escalating edit-application ladder: literal → 3-way-merge → line-level patch, each retried | **done** (wave 3, docs/28 ruling 16; the escalating ladder lives in `app/src/tools/edit.ts`, extended by PR #7, docs/28 ruling 41) |
| **A-2** | DONE | Relative-indent normalisation before matching edit blocks | **done** (docs/28 ruling 16: relative-indent normalisation rung) |
| **A-3** | DONE | Structured, diff-shaped failure feedback: failing block + "did you mean these actual lines | **done** (docs/28 ruling 16 and PR #7 docs/28 ruling 41: diff-shaped failure with closest lines, similarity %, REPLACE-already-present, up to 5 candidate previe |
| **A-4** | DONE | Bounded reflection loop: one `reflected_message` slot + `max_reflections` hard stop | **done** (docs/28 ruling 16: `max_reflections=1` per session and file) |
| **A-5** | DONE | Edit engine shipped with cross-implementation parity fixtures and byte-identical error str | **done** (docs/28 ruling 16: byte-identical fixtures in `app/tests/tools/edit-ladder.test.ts`) |
| **B-1** | DONE | Repo map: tree-sitter def/ref graph + personalised PageRank + token-budget binary search;  | **done** (wave 5, docs/28 ruling 19: reduced lexical form (no tree-sitter), personalised PageRank, binary-search budget; tree-sitter def/ref capture DEFERRED: z |
| **B-2** | DONE | Per-message relevance budget that expands when no files are in context + 3-step map fallba | **done** (rulings **191**, **518**): `repo-map-context.ts` derives "no files in context" from the conversation (path mentions + session-scoped read/edit tracker); budget doubles, is capped at `contextWindow - 4096` (aider padding), honors `HZ_MAP_MULTIPLIER_NO_FILES`, and explicit `focus` still wins. Focus→repo→plain ladder preserved. |
| **B-3** | REJECTED | Synthetic "assistant ack" turns after context slabs to mark injected context settled | **rejected** (ruling **203**: system-rail context slabs (ruling 9a) make synthetic assistant ack turns redundant; not adopting aider's ack-after-slab pattern) |
| **B-4** | OPEN | Cache layout as an explicit invariant (stable slabs first, 3 breakpoints, `cacheable_messages()` largest-prefix + keep-alive) | **partial — TESTED** (rulings **200**, **222**, **223**, **246**, **276**, **277**, **542**, **692**/**951**: doctor `provider.cache.hit`; live probe `HZ_LIVE_CACHE=1` passed; controlled `runTurn` reported 128 provider cache-read tokens on both turns; residual shipped default system/tool prefix + three-breakpoint/keep-alive validation) |
| **B-5** | DONE | Frozen fingerprinted prefix + append-only log; `syncMessages` truncates to longest byte-st | **done** (rulings **27**, **470**, **482**, **489**): frozen sha256 `StablePrefix` (system+tools), full `AppendOnlyLog` with drift rebuild, and a per-provider `auto` gate from committed local capabilities. Residual notes in 489 are empirical (measured KV-cache) rather than missing mechanisms. |
| **B-6** | DONE | Fit output cap to remaining window per request: usage-anchored prompt-size estimate, frami | **done** (wave 4, docs/28 ruling 18: output cap fitted from the usage anchor with a 16-token framing charge per message (constants differ from omp: headway 4,09 |
| **B-7** | DONE | Structural read summaries + line/byte caps with spill-to-artifact; shell minimiser default | **done** (rulings **499**, **518**): spills emit a stable `hz://artifact/<sha256>` URI alongside the raw path (file + blob CAS), and `read` resolves it with a bare-64-hex allowlist, containment and a size cap; malformed/unknown ids fail closed. |
| **B-8** | DONE | Budget countdown rendered into the prompt via template vars (steps left, seconds left) | **done** (docs/28 ruling 15: live budget countdown (steps, tokens, seconds left) rendered into the run) |
| **B-9** | DONE | Truncation with head/tail + `elided_chars` + remediation advice; 10 K guard in the observa | **done** (docs/28 ruling 18: head/tail truncation with a remediation note and a 16 KiB / 4,000 token per-result cap) |
| **C-1** | REJECTED | Hard simplicity floor on the core loop (~200 LOC); policy in config and prompts, not code | **rejected** (as a literal LOC floor: `app/src/core/loop.ts` is about 2,580 lines because budgets, rails, hooks, admission and receipts live there; kept as a pr |
| **C-2** | DONE | Terminate on a single sentinel (`role == "exit"`); exceptions carry their messages; new ex | **done** (docs/28 ruling 15: one sentinel budget check; terminal vocabulary RC-7; new exit reasons need no loop change) |
| **C-3** | DONE | Persist the trajectory inside the loop on every step (`finally: save()`); trajectory forma | **done** (the hash-chained event log is appended on every event (docs/28 ruling 31: an append failure fails the run); trajectory format is the versioned event e |
| **C-4** | DONE | Format-error continuation: corrective message in-context; **consecutive**-error cap (reset | **done** (docs/28 ruling 15: corrective message, 3-strike consecutive format-error cap with its own exit status, charged failed turns; PR #5 docs/28 ruling 40 a |
| **C-5** | DONE | Check budgets **before** the call; `0 = unlimited` uniformly; separate non-liftable wall-c | **done** (rulings **15**, **508**, **514**): `runBatchCli` constructs one workspace `SpendLedger` from `HZ_SPEND_LIMIT_USD` and passes it to every row; `0 = unlimited` preserved. Live per-row cost settlement into the shared ledger remains a named residual. |
| **C-6** | DONE | Per-tool concurrency declaration (default shared, `exclusive` opt-out) + parallel batch wi | **done** (wave 1, docs/28 ruling 14: `shared` default, `exclusive` opt-out, last-exclusive barrier) |
| **C-7** | OPEN | Auto-background long commands (default on, 60 s threshold) racing a steering signal | **partial — TESTED** (rulings **191**, **490**): the auto-background↔steer race is closed with a live-pid notice; residual: the real Responses `response.steer` WebSocket wire (C-9). |
| **C-8** | DONE | Re-execute an unpaired tool-call tail before the next model call (pairing invariant preser | **done (scope closed by owner, ruling 513)** (ruling **364**): re-execution of an unpaired tool-call tail before the next provider call is implemented behind `HZ_REEXECUTE_UNPAIRED_TOOL_TAIL=1`. Default-on was declined: replaying a possibly-executed side effect is worse than a visible `UNKNOWN`. |
| **C-9** | OPEN | Live steering into the in-flight stream; refusal path for image-bearing messages | **partial — TESTED** (rulings **457**, **512**, **538**, **697**): doctor `provider.responses.steer` hermetic probe + product `HZ_RESPONSES_STEER=1`; residual live GPT-6 session + Responses stream id. |
| **C-10** | DONE | Loop guards as one prompt file per failure class, emitted in a `<system-interrupt reason>` | **done** (rulings **201**, **217**, **372**, **458**, **481**, **491**, **518**): guard-prompt family plus an `empty-response` guard with a pure detector, bounded soft-nudge → hard stop, wired to the loop no-tool branch; genuine end/abort completions are excluded. |
| **C-11** | OPEN | Thinking effort routed by cheap difficulty judgment; auto ceiling one tier below max; expl | **partial — TESTED** (rulings **199**, **216**, **464**, **493**, **541**, **551**, **694**: heuristic + calibrated + opt-in live judge; empirical corpus fit open) |
| **C-12** | OPEN | Owner/worker split: per-turn worker over a framed pipe with identity handshake before any  | **partial — TESTED** (rulings **22**, **471**, **492**, **522**, **704**): `owner-worker-spawn.ts` drives publish → hello/identity → FIFO reserve over a real `Bun.spawn` NDJSON pipe with Linux `/proc` ancestor check, reduced macOS `ps` ppid walk, fail-closed Windows honesty (preflight + doctor), and an opt-in product path. Residual: Windows parent-walk prove, full R170 cross-process atomicity and live D-6 events over the pipe. |
| **C-13** | OPEN | Durable per-session admission FIFO with `unknown` as a first-class state that halts follow | **partial — TESTED** (rulings **22**, **359**, **363**, **522**, **529**): parent `admissionId` propagates into subagent turns; batch admit/settle are all-or-nothing SQLite transactions now fenced by a workspace-scoped cross-process lock (WAL enforced by SessionStore), failing closed on lock timeout. Residual: full kernel-owned R170 mandatory barrier — do not call this atomic R170. |
| **D-1** | DONE | `spawn_owned` as the single sanctioned spawn path, enforced by an AST lint with reason-req | **done** (docs/28 ruling 22: one `spawnOwned` site, spawn lint test with required reasons (`app/tests/core/spawn-lint.test.ts`); lint is a test, not an AST lint |
| **D-2** | DONE | Owner-death supervisor in POSIX `sh` (~0.5 MB, EOF-driven, killpg on SIGKILL/OOM) | **done** (docs/28 ruling 22: owner-death supervisor, live SIGKILL test; implemented in TypeScript (`app/src/core/supervisor.ts`), not as a POSIX `sh` script) |
| **D-3** | OPEN | Boot-relative process births surviving NTP steps and VM resume; spawn ledger with quaranti | **partial — TESTED** (rulings **22**, **473**, **707**: Linux boot-id; macOS reduced lstart; Windows unavailable; monotonic sleep-wake re-anchor open) |
| **D-4** | SKIP | At-most-once scheduling: advance `next_run_at` before dispatch, stamp the slot in the same | **deferred (SKIP)** (goal F: no scheduler/cron runner — at-most-once `next_run_at` has nothing to attach to; do not queue) |
| **D-5** | DONE | Stateless per-action subprocess execution (fresh process per step); kill the whole process | **done** (rulings **511**): the uniform 4-key `ObservationV1` (`output`, `returncode`, `exception_info`, optional `extra`) is on every shell ToolResult — success, non-zero exit, abort, timeout, background and pre-execution refusal — while `ToolResult` stays the tool-facing view. Fresh process per step and process-group kill with partial output were already shipped. |
| **D-6** | DONE | Turn frames (`delta`/`tool.start`/`approval`/`clarify`/`result`/`finished`), not filesyste | **done** (rulings **492**, **522**): typed `approval` / `clarify` RuntimeEvents emitted from the guard-ask path and a final assistant question, mapped in `session.frame` alongside the legacy notice projection. No wire-format break. |
| **E-1** | DONE | Dirty-commit-before-edit, then a separate commit for lint fixes (independently revertible  | **done** (rulings **191**, **460**, **479**, **496**, **511**): dirty pre-edit checkpoint is default-on in any git repo with `HZ_GIT_DIRTY_COMMIT_BEFORE_EDIT=0` as the explicit opt-out; the separate lint-fix commit stays opt-in on all three edit tools. Owner decision (ruling 513): default-on chosen as the automatic undo path. |
| **E-2** | DONE | Commit attribution as a configurable, documented truth table (`--attribute-*`); env-scoped | **done** (rulings **202**, **497**): documented five-cell env/CLI truth table for coauthor / signed-off-by / reviewed-by with CLI precedence and conflict notices; the reduced `--attribute-*` path is byte-identical. |
| **E-3** | DONE | LLM commit messages from diff **plus conversation context**, Conventional Commits, weak-mo | **done** (rulings **459**, **475**, **480**, **498**): capped conversation excerpt + staged diff, Conventional Commits normalization, packaged default weak-model map with `HZ_WEAK_MODEL` override and token-limit fallback. |
| **E-4** | CLOSED | Continuous Markdown chat transcript + parser (resume, post-mortem, support at ~zero cost) | **TESTED + VERIFIED** (rulings **80**, **467**, **476**, **485**: default-on per-event transcript with 0600/0700 hardening; `--restore` runtime wire with fail-closed notice; per-event append + parse/resume round-trip; full suite 3225/2 skip/0 fail) |
| **F-1** | DONE | Narrow the lint signal to compiler-grade errors; render failures as marked tree-sitter exc | **done (scope closed by owner, ruling 513)** (rulings **204**, **462**, **486**): errors-only LSP plus marked line/structural (balanced-delimiter/dedent) excerpt windows and user lint commands ship. Grammar-aware tree-sitter ERROR-node windows are formally out of scope under the zero-runtime-dependency rule (decided once for B-1 and F-1). |
| **F-2** | DONE | Tell the model what the harness already does for it (pre-commit lint list) | **done** (ruling **191**): `.pre-commit-config.yaml` hook ids are rendered into the main system prompt via `harnessAutomationSection`. |
| **F-3** | DONE | User-supplied per-language lint command with catch-all fallback and `filename:line` parsin | **done** (rulings **210**, **462**, **486**): user lint commands, deterministic last-wins catch-all with an ambiguity diagnostic, shell-inert `{file}`, and Windows/ANSI/multi-finding `path:line` parsing with a 200 cap. Grammar-aware tree-sitter excerpts are F-1's clause and remain open there. |
| **F-4** | PARTIAL — TESTED | Evals built from post-mortems; evals that measure cost/latency, not just pass/fail | **partial — TESTED** (rulings **28**, **487**, **519**): per-case usage/cost now flows from a `provider.usage` event with explicit source (`none|harness-estimate|reported`); a pure `cost-reconciliation.ts` compares JSON/CSV invoices, and an opt-in live NVIDIA eval passed. Residual: live invoice truth — **run** under spend grant **735**; shell-net egress never `enforced`. |
| **F-5** | DONE | Hostile-input fixtures for the read path (lockfile tarpit, 600 KB line, FIFO, lying extens | **done** (wave 6a: hostile-read fixtures and read-tool hardening (`app/tests/tools/`)) |
| **G-1** | PARTIAL | Post-turn background-review fork inheriting the parent's cached prefix byte-for-byte (~26  | **partial — TESTED** (rulings **488**, **522**, **531**): detached review-fork worker + `--review-fork`, spend reservation, and a crash-durable content-addressed JSONL journal with idempotent explicit recovery. Residual: live-provider cost capture and invoice reconciliation. |
| **G-2** | DONE | Editorial standard for what may be written down (forbids capturing unresolved failures and | **done** (docs/28 ruling 27: editorial standard as one function in `app/src/core/review.ts`) |
| **G-3** | DONE | Read-before-write enforcement on self-edits; 60-char test-enforced description budget tied | **done** (docs/28 ruling 27: read-before-write and title/body budgets enforced in code) |
| **G-4** | DONE | Curator: archive-as-maximum (never delete) + pre-run snapshots + pins | **done** (rulings **500**, **515**, **532**): durable NDJSON append log with content-addressed ids and a hash chain, 0700/0600, cross-process lock, bounded read, legacy snapshot migration, and automatic pre-run snapshots/pins/refusals from `curate`. Never deletes history. |
| **G-5** | DONE | `/learn` as a prompt, not an engine; knowledge-base layout (lean index + per-chapter refer | **done** (ruling **198**): `/learn` reads `<state>/learn/index.json`, lists chapter ids with `seeAlso`, and returns one chapter body at a time (12k cap); prompt material only, no engine/graph by design. |
| **G-6** | DONE | Untrusted-source hygiene: strip zero-width/bidi characters before distilling (Trojan-Sourc | **done** (rulings **55**, **66**, **501**): invisible/bidi format controls are stripped at both distill boundaries (curator + review), with shell-side refusal and completion masking already shipped; ANSI/homoglyphs are out of scope. |
| **G-7** | DONE | Visible growth surface (learning graph render) | **done** (rulings **502**, **518**): `agent-graph.ts` builds a bounded whole-agent graph (session/tool/skill/proposal nodes, typed edges, hard caps, deterministic cycle-safe render) exposed via `/graph agent`; default views byte-identical. |
| **G-8** | DONE | Eval hillclimb gates in the host (approval freshness by content hash, frozen split, held-o | **done** (rulings **503**, **519**, **532**): frozen-split keep/revert with append-only decision log plus `--ratchet-auto`/`HZ_RATCHET_AUTO` post-run feed that consumes `--metrics-out`, idempotent replay and keep-overwrite refusal. |
| **G-9** | OPEN | Benchmark ground truth computed locally; stimuli encode so paraphrase cannot help; every t | **partial — TESTED** (rulings **211**, **510**, **519**): `--bench-corpus` derives index-graded cases from JSONL with a committed fixture corpus. Residual: the full external if-bench corpus. |
| **H-1** | DONE | Model capability/settings as declarative YAML with user overrides + `accepts_settings` neg | **done (scope closed by owner, ruling 513)** (catalog seam + ruling **472**): capability/accepts_settings negotiation strips unsupported `reasoning_effort` with a notice; config remains JSON with `CONFIG_UNSET` layering. Declarative YAML and user override layers are formally won't-do under the app zero-runtime-dependency rule. |
| **H-2** | OPEN | Cost accounting distinguishing cache-write/cache-hit with provider multipliers | **partial — TESTED** (rulings **191**, **455**: cache fields + harness `costMicroUsd` on `hz.usage.recorded`; live billi |
| **H-3** | DONE | Config keys naming the class (short name or import path); `UNSET` sentinel merge for layer | **done (scope closed by owner, ruling 513)** (rulings **198**, **484**): closed short-name→module maps plus documented import-path resolution and `CONFIG_UNSET` layering ship. Dynamic import of arbitrary paths / a plugin registry is a refused trust posture, not a pending gap. |
| **H-4** | DONE | Model class owns `format_message`/`format_observation_messages` (dialect switch = config c | **done** (rulings **494**, **517**, **530**): `formatMessageClass` resolves on `HzConfig` and is consumed by Anthropic, OpenAI, OpenAI-compatible, Google and Ollama adapters; `formatObservationMessages` is applied through the shared tool-result helper. Default rendering is byte-identical. |
| **H-5** | DONE | Provider-shape repair in tiny single-purpose utils; never in the loop | **done** (rulings **495**, **517**, **530**): adapter-local parse/repair in Anthropic/Google/Ollama/OpenAI routes through pure utils; final assembled tool arguments are validated and malformed ones emit a structured `tool_input_error` instead of a broken tool_call. No loop-level branching. |
| **H-6** | SKIP | Provider compat as compiled data (KDL cascade, ranked resolver, ambiguity = CI failure) | **deferred (SKIP, owner-confirmed ruling 513)** (ruling **244**): JSON `provider-quirks.compat.json` host→quirk table loaded by `quirks.ts` ships; transform bodies stay code. Full KDL cascade, ranked resolver and ambiguity-as-CI are formally won't-do. |
| **H-7** | OPEN | Metric contract (Metric / Anchor / Population / Excludes) attached to every published numb | **partial — TESTED** (rulings **505**, **510**, **519**, **530**, **544**, **546**, **547**, **555**–**559**, **568**, **570**, **574**, **578**, **590**–**592**, **595**, **598**, **602**, **606**, **608**, **613**, **615**–**620**: residual misc CLI outside contracted surfaces) |
| **I-1** | DONE | `--show-prompts`: dump the exact rendered message list and exit, no API call | **done** (2026-11-12, docs/28 ruling 187: `hzcode --show-prompts` via `core/show-prompts.ts`; synthetic `Hello!` + `ProviderRequest` JSON, no API) |
| **I-2** | OPEN | `/tokens`-style per-chunk context cost table with `$` and a remediation hint per row | **partial — TESTED** (rulings **461**, **516**): `/tokens` cross-checks the compaction summary against the durable elision ledger, failing closed on missing/mismatched records. Residual: live provider invoice truth. |
| **I-3** | DONE | Cache versioned by extractor provenance; rebuild-then-fallback on corruption; two-API shim | **done** (wave 14b: `repo_map` persistent identifier cache (`app/src/tools/repo-map-cache.ts`)) |
| **I-4** | DONE | Observability flags externalising internal state (`--show-repo-map`, `/settings`, local-on | **done** (rulings **506**, **522**): local-only analytics catalogue emits `provider.usage`, `guard.decision` and `config.invalid` from real call sites in addition to `session.*`/`cli.flag`; allowlist and no-network enforced by tests. |
| **I-5** | DONE | Batch "is it broken or just slow?": per-status histogram + ETA + running cost; Ctrl-C drai | **done** (rulings **206**, **483**, **508**, **514**): running cost/ETA plus a pure `interruptAction()` in the TUI — first busy Ctrl-C cancels/steers (draft preserved), second exits, approval Ctrl-C denies; non-TTY surfaces unchanged. |
| **I-6** | DONE | Never prompt without a tty; unattended runs degrade to a saved `LimitsExceeded` trajectory | **done** (headless approvals fail closed (docs/28 section 1 item 5) and a budget stop exits with a distinct status (exit 5)) |
| **I-7** | DONE | Configuration errors self-documenting: fix + doc link + escape hatch inside the exception | **done** (rulings **507**, **517**, **543**, **545**: schema/CONFIG_KEYS + snake_case aliases) |
| **I-8** | DONE | Onboarding: OAuth-style setup, fuzzy `--list-models`, did-you-mean for unknown models | **done** (rulings **509**, **518**): `--list-models`, did-you-mean, first-run TTY notice, and a seeded fullscreen startup notice with a persisted 0600 seen-once marker; `HZ_NO_ONBOARDING=1` opts out. |
| **I-9** | DONE | Deterministic test model inside the library (with scriptable pseudo-actions `/sleep`, `/wa | **done** (`app/src/core/providers/scripted.ts` and the mock provider; `bun run eval` uses the scripted model in-library; the `/sleep` and `{"raise"}` pseudo-act |
| **J-1** | OPEN | Standardised prediction schema (`preds.json`) with zero runtime dependency on the benchmar | **partial — TESTED** (rulings **191**, **519**, **533**): `preds.json` writer, `--submit`/`--submit-cmd`, and an official SWE-bench argv adapter (`--harness swebench-official`) that invokes the harness through guarded spawn and fails closed. Residual: official harness source, dataset and credentials are external. |
| **J-2** | DONE | Resumable batch runs purging stale entries; `--shuffle`/`--slice`/`--filter`; resumable lo | **done** (rulings **207**, **346**, **466**, **508**, **514**): resumable rows, filter/shuffle/slice, runner-config snapshots, bounded `--concurrency` (max 32), fail-closed terminals, transition persistence and SIGINT drain of in-flight rows. |
| **J-3** | OPEN | Default-deny network in the agent container - and prove it with a test against a real cont | **partial — TESTED** (rulings **43**, **44**, **533**): egress decider, fail-closed sandbox ladder, real-container default-deny proof harness, and a bounded advisory CONNECT proxy (`HZ_EGRESS_PROXY_BIND`) with per-origin deny and content-free audit. Residual: OS-enforced routing through the proxy and a real `CAP_NET_ADMIN` container proof. |
| **J-4** | OPEN | Own the benchmark manager: typed metric definitions, arms grouped by job prefix, resume wi | **partial — TESTED** (rulings **466**, **508**, **519**, **533**): typed omp adapters, metrics and resume now map arms to batch rows and reuse `executeBatchJob` with an injected guarded runtime. Residual: full upstream omp metaharness and live benchmark run. |
| **J-5** | DONE | Analyse your own session corpus to tune your own tools (read optimiser scripts over real t | **done** (rulings **213**, **504**, **515**, **531**): full-corpus optimiser reads the real session DB and Markdown transcripts read-only; corrupt post-mortems are skipped and counted without rename or delete, with deterministic bounded output. |

## D. `30-steal-list.md` §8 — repo-take wave #1–#18

| # | Steal | Landing | Bucket | Status |
|---:|---|---|:---:|---|
| **1** | Session FTS + resume list/search | `app/src/core/session-search.ts`; `SessionStore.re | OPEN | **partial — TESTED** (rulings **167**, **196**, **249**, **262**): FTS + scrollback list + picker; user-turn snippet; picker rows show relative time + message count; fork hint on p |
| **2** | Egress / MITM shell-net close | docs/33 §5.2; `kernel/src/egress.rs`, `kernel/src/ | OPEN | **partial — TESTED** (rulings **178**, **195**, **208**, **218**, **231**, **234**, **253**, **947**, explicit CREATE-off merge only; **947**): doctor honesty + TS decider + optional forward; netns CONNECT denial (**218**); TLS MI |
| **3** | Engram-style handoffs | native or MCP `handoff_*`; `.hz/state/handoffs.db` | OPEN | **partial — TESTED** (rulings **366**–**425**): durable todos + branch auto-merge; residual embeddings |
| **4** | remember/recall (+ banks) | extend `app/src/core/memory/`; `memory_search` | OPEN | **partial — TESTED** (rulings **170**, **238**, **242**, **367**, **375**, **391**, **429**): FTS banks + tool `limit`/`diversify`; residual embeddings / graph/triples |
| **5** | Credential store + OAuth refresh lock | `app/src/core/auth/` | OPEN | **partial — TESTED** (rulings **173**, **194**, **274**, **379**, **401**): flock + `auth.oauth_refresh_gen` doctor; residual real IdP e2e |
| **6** | Permission presentation + saved allows + unattended | `app/src/tui/approval*.ts` | OPEN | **partial — TESTED** (rulings **173**, **370**, **388**–**398**, **427**–**431**, **436**–**437**, **563**, **577**): grant tick + SQL `saved_allows` + `guard.grant.query` + `{action,resource}` + multi-resource fold/presenter + single-decision ask batch; residual atomic multi-resource leases |
| **7** | Doom-loop tiers + truncate-fail-all-tools | `app/src/core/guards/` + `loop.ts` | OPEN | **partial — TESTED** (rulings **171**, **372**, **404**, **408**, **417**, **435**): stationarity reset; max_tokens partial dispatch; search tools in tight tier |
| **8** | Interjection / mid-turn steer | `app/src/core/interjection.ts`; `Runtime.interject | OPEN | **partial — TESTED** (rulings **172**, **369**, **373**, **377**, **389**, **457**): steer cut + live-steer channel + OpenAI assembly-cancel; residual Responses WebSocket `response.steer` |
| **9** | Sandbox deepen (child_net / hook write deny) | `hz-sandbox-exec` residuals; hooks | OPEN | **partial — TESTED** (ruling **173**, **197**, **201**): `HZ_SANDBOX_FS_RO_PATHS` Landlock deny; `HZ_SANDBOX_CHILD_NET=off` wired from env/config → netns network-off on wrapped chi |
| **10** | Two-step MEMORY (index + topic files) + caps | `.hz/state/MEMORY.md` index + `.hz/state/memory/*. | OPEN | **partial — TESTED** (rulings **180**, **368**, **381**, **402**): rank + prefetch + doctor topic summary; residual embeddings / full memdir attach |
| **11** | Subagent nested session + isolation / Never | `agent` tool + profiles | OPEN | **partial — TESTED** (rulings **175**, **385**): `never` preset + durable `hz.agent.*` on parent stream; child prompt delegation-scope copy |
| **12** | Provider failure codes + retry budgets | `contracts.ts` union + `providers/retry.ts` | OPEN | **partial — TESTED** (rulings **175**, **403**–**406**, **409**, **410**): classify + UI + `run.complete`; residual receipt chip |
| **13** | Repo map / CBM paging | `repo_map` + MCP proxy | OPEN | **partial — TESTED** (rulings **180**, **239**, **263**): `fileCursor` / `nextFileCursor` + `symbolCursor` / `nextSymbolCursor`; MCP `tools/list` `nextCursor` passthrough (`list-pa |
| **14** | Autonomy / AutoMode ladder | config presets beside permission modes | OPEN | **partial — TESTED** (rulings **175**, **230**): `autonomy-presets.ts` + config `autonomy` → `permissionMode`; TUI `/autonomy` + bare `/mode` scrollback ladder |
| **15** | Tool result paging (`cursor`, max_output) | heavy tools / MCP | OPEN | **partial — TESTED** (rulings **175**, **239**): `planToolOutputFromOffset` + loop/MCP `outputOffset` arg wired) |
| **16** | LSP/DAP op breadth | docs/33 §5.1 | OPEN | **partial — TESTED** (ruling **182** hermetic TCP e2e; real dlv open) |
| **17** | Foreign session import | migrator | SKIP | **deferred (SKIP)** (goal F: until memory spine #1–#4; do not queue) |
| **18** | Collab-web / desktop session-ui | docs/14 | OTHER | **SKIP** (goal F: collab-web / desktop session-ui until memory spine #1–#4; do not queue) |

## E. `33-handoff.md` §5 deferred entries

| § | Topic | Pri | Open / residual |
|---|---|:---:|---|
| **5.1** | DAP debug tool | P3 | Hermetic TCP **182**; real dlv open |
| **5.2** | MITM egress (staged) | P2 | Production netns + TLS intercept |
| **5.3** | OS confinement backend | P1 | Landlock/seccomp/netns product |
| **5.4** | Memory + dream | P1 | Embeddings, full tiers |
| **5.5** | toolconv dialects | P2 | Beyond T-18 XML base |
| **5.6** | OAuth acquisition | P2 | Full onboarding UX |
| **5.7** | models.dev full snapshot | P2 |  |
| **5.8** | models.dev live refresh | P3 | In-memory reload on poll |
| **5.9** | Speculation + guardian LLM | opt-in wire **670**; prep-discard + doctor **730** | **OPEN** (hooks/segments/default-on) |
| **5.10** | forge T-8 quirks depth | P2 |  |
| **5.11** | T-9 debug requests | P3 | Maintain eval pack |
| **5.12** | T-15 worktree | — | Pool **266** partial |
| **5.13** | T-17 status line | P3 |  |
| **5.14** | T-18 toolconv | P2 |  |
| **5.15** | T-20 JSON schema | P3 | Nested shapes descriptive |
| **5.16** | suggest | P3 | TESTED |
| **5.17** | Grok fullscreen R1–R12 | P2 | R2,R4,R9–R12 |
| **5.18** | TUI part 3 gaps | P2 | D6, overlay, /verbose |
| **5.19** | Keymap/mouse/palette | P3 |  |
| **5.20** | §8 repo-take wave | P0–P3 | §D + `superpowers/plans/2026-11-12-repo-take-steal-wave.md` |

## F. `33-handoff.md` §6 — known gaps (full)

1. **Root skips 8 chmod tests.** Expected: see above. Use `setpriv --reuid=1000 ...` to run as non-root when you need the full count.
2. **Build the kernel before app tests.** `cd kernel && cargo build --release --locked`. Tests that need `hz-kernel` will fail or fall back otherwise.
3. **`CARGO_HOME`.** If `~/.cargo` is read-only, set `CARGO_HOME=/projects/sandbox/.scratch/cargo-home` (already populated) for every cargo command.
4. **Never commit `app/bun.lock`.** `bun install` rewrites it. After any `bun install`, run `git checkout -- app/bun.lock`. Before every commit, check `git status` for it and stage files by name (never `git add -A` or `git add .`).
5. **Background cargo builds die between tool calls.** In the agent sandbox a `cargo build &` is killed when the call returns. Run cargo in the foreground in one call (give it a long timeout).
6. **`/tmp` is wiped between calls** in the agent sandbox. Put scratch files, caches and generated artefacts under `/projects/sandbox/.scratch/` (or any path inside the workspace). `ops/gates.sh` itself uses `${TMPDIR:-/tmp}` for a throwaway directory and removes it on exit; that is fine because it lives within one call.
7. **No network in some sandboxes.** `bun install` and `cargo` need registries unless already cached. The caches in `.scratch/` exist for this reason. Keyed provider runs need real API keys and were never possible there (this is why several quality items are deferred).
8. **Run the gates in one call.** `bash ops/gates.sh` takes roughly 10 minutes locally (full 9-gate suite); it is fail-fast and prints a summary table.
9. **Do not run `bun test` while another bun process holds the same state directory.** Tests create temp dirs, but file-lock tests are timing sensitive on a loaded machine.
10. **`gh` GraphQL does not work; use REST.** GraphQL-backed `gh` subcommands (`gh pr create`, `gh pr list`, `gh pr merge`) are unsupported. Use `gh api` REST calls as in known gap 7, and do not assume a sub-agent sandbox has `gh` access.
1. **Zero runtime dependencies in `app/`.** `package.json` may only carry `devDependencies` (types, compiler). No parser-combinator, no TUI framework, no HTTP client. The Rust kernel uses std plus serde; adding the first async runtime or TLS crate is an owner decision (see section 5.2).
2. **`app/src/contracts.ts` is ADDITIVE ONLY.** New optional fields and new union variants are allowed with an in-comment justification and a docs/28 note in the same commit. Never rename, remove or retype an existing member. Existing additive examples: `Tool.exposure`, `Tool.searchInfo` (ruling 45), `subagent.event` (ruling 54), `assistant.thinking` (C3, ruling 87), `subagent.start` and `subagent.end` (C2, ruling 88), `ApprovalRequest.guardian` (ruling 60).
3. **`kernel/src/canon.rs` is unchanged.** Canonical JSON and hashing are frozen and mirrored by `app/src/core/canon.ts`; a change would invalidate every existing log. Docs/05 D40 fixes the number rules.
4. **Docs are updated in the same commit as the code.** A behaviour change must land with its docs/28 ruling or level update, its docs/30 Status cell, and the affected design-doc Provenance or deferral note. A feature without a doc update is not done.
5. **No em dashes (the long dash character) in new prose.** Use a hyphen, a comma, a colon or parentheses. The research notes were cleaned the same way.
6. **CI workflow edits only through a pull request.** The automation token lacks the `workflow` scope. Edit `ops/ci/github-actions.yml`, run `bash ops/install-ci.sh`, and have a human with the scope push `.github/workflows/ci.yml` via a PR.
7. **No direct pushes to `main`.** Work on a branch, open a pull request. Never force-push.
8. **Honest sandbox reporting.** `kernel_applied_mechanisms()` reflects what **`hz-sandbox-exec` actually applies** (process/resources/network/filesystem when enabled — rulings 140–150). `sandbox.report` must never say `enforced` unless the mechanism is applied and denial-tested (rulings 44, 51). `hostCapabilities.available` must never be converted into `enforced` by itself. A git worktree is not a sandbox. The egress decider governs the `net.fetch` guard kind only, not the traffic of a shell child (MITM still open).
9. **No yolo or bypass permission mode.** The modes are `default`, `plan`, `accept-edits`, `read-only` (ruling 58). Hooks are deny-only. A model verdict (guardian) never grants. Unattended runs never auto-approve.
10. **The status ladder lives only in `docs/28`.** Other documents say DESIGNED or DESIGN ONLY or quote docs/28; they never invent a level. Do not mark anything VERIFIED without a measured run recorded in docs/28; nothing is RELEASED.
11. **Every executed tool call is guarded, approved if asked, and receipted.** This includes calls parsed from text (a future T-18) and calls from code mode. The loop refuses an unmapped registered tool fail-closed (`guardActionFor`, ruling 49).
12. **Prompt text from files cannot carry authority.** Instruction files, skills, commands and plan files are text only; the readers refuse symlinks (ruling 79). Terminal output from model text goes through `sanitizeText`.
13. **Secrets are masked** (`maskSecrets`) in every export, dump or summary. Request dumps (T-9) must follow the same rule.
14. **Do not weaken a test to pass.** If a test fails, find the cause; if you must change an assertion, say why in the commit and in docs/28.
1. **LICENSE / NOTICE (§6 hygiene).** **Partial — TESTED (ruling 233):** root `NOTICE` + `docs/LICENSE-STATUS.md` + doctor `repo.license` WARN when no root `LICENSE`; README points here. **Still open:** owner-chosen root `LICENSE` (do not invent); release-grade NOTICE keyed to full Provenance tables.
2. **Hook trust gate (docs/15 H1, design rule H7/D31).** **Partial — TESTED (2026-11-11):** list gate + `trust.json` digest binding for `hooks.json`, workspace **skills**, **agent presets**, **`mcp.json`**, and **`providers.json`** (`skillsDigest` / `agentsDigest` / `mcpDigest` / `providersDigest`); `ensureWorkspaceHookTrust` re-prompt + `hook.trust` receipt at `send()`; project skills gated in `listSkills`; workspace agent presets gated in `loadPresets` (`agents-trust.test.ts`); untrusted workspace MCP/providers notices (`mcp-trust.test.ts`); **trusted** workspace **`mcp.json` / `providers.json` merge at `createRuntime`** (`workspace-config-trust.test.ts`, ruling **113**). **Still open:** Grok [`trust.rs`](https://github.com/xai-org/grok-build/blob/2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8/crates/codegen/xai-grok-hooks/src/trust.rs) parity.
3. **Event type names versus the `hz.*` catalogue (docs/06 J4).** **TESTED (2026-11-15):** `event-catalogue.ts` — **50** shipped / **32/44** literal / **44/44** mapped (**454** closes RC-18 canonical map; many literals reduced). Doctor **`session.kernel`** (**416**). **Still open:** full EffectHost (**243**); full payload parity for reduced emitters.
4. **Stale module header in `app/src/core/checkpoints.ts`.** **Partial (2026-11-10):** header fixed; `recordCheckpoint` retries append once and calls `onAppendFailure` (wired from runtime `note`). Memory-only tail on double failure remains by design.
5. **JSONL appends fsync by default (2026-11-12, dir fsync 2026-11-13).** SQLite commits remain `synchronous=FULL`; file replacements use temp+fsync+rename. Kernel (`eventlog`/`receipts` via `jsonl_append.rs`, ruling **251**) and TypeScript JSONL appends (events, receipts, spawn ledger, change journal, checkpoints+undo-journal+curator-proposals+consume-tombstone+bench-job, curator) now `fsync`/`sync_data` after each append via `jsonl-append.ts` / Rust helpers; both stacks best-effort fsync the parent directory on Unix (ruling **249** TS). Disable with `HZ_JSONL_FSYNC=0` (fast/test; doctor warns). **432** advisory `ops/jsonl-fsync-contract-probe.sh` re-runs contract unit tests (not power-loss). **Still open:** measured power-loss matrix (docs/12 F10); torn final line still skipped by readers.
6. **PR numbers, titles and merge commits for #25 to #28 are verified** (GitHub API, 2026-11-10; see section 4). Nothing is left to check there.
7. **Publishing.** The orchestrating agent publishes through `gh api` REST (GraphQL-backed `gh` subcommands are unsupported). Create a PR: `gh api repos/sarv-projects/HorizonCode/pulls -f title=... -f head=<branch> -f base=main -f body=...`. Merge: `gh api -X PUT repos/sarv-projects/HorizonCode/pulls/N/merge -f merge_method=merge -f sha=<head sha>`. CI status: `gh api repos/sarv-projects/HorizonCode/commits/<sha>/check-runs`, looking for the check named `gates`. Sub-agent sandboxes may not have `gh` access at all, so a sub-agent commits locally and the orchestrator pushes. Do not push to `main` directly.
8. **Prompt golden, tool-schema snapshot and plain-output golden are tests that read docs and fixtures** (section 2.5). A "docs only" change to those places can fail `bun test`.
9. **Event log and receipts are tamper-evident, not tamper-proof.** Without `HZ_ANCHOR_KEY`, anyone who can write the files can rewrite the whole chain (README and docs/11 say so). Keep that wording.
10. **Subagents.** Delegation depth is 1; the generic child holds only the base seven tools. **Delegation-scope + return guidance TESTED (2026-11-12):** `CHILD_PROMPT_SECTIONS` state scope cannot widen, denied ops must not be retried, and the parent gets only the final report (docs/08 Provenance / DeepSeek adapt).
11. **Markdown tables in docs:** a pipe inside a cell must be written `\ / ` (GFM), or the row breaks. Several rows in docs/30 use it.
12. **Two repositories' evidence is second-hand.** aider, mini-swe-agent, hermes-agent, OpenHands, SWE-agent, wshobson-agents, DeepSeek-Reasonix and opencode-v2 were not cloned in the sandbox; their findings come from `docs/audit/pass2` and `pass3` and no file path can be verified. The claude-code pin holds docs, examples and plugins, not the agent source (`research/upstream-pins.md`). Treat unverified claims as leads.

## G. docs/12 §11 session infra (F-items)

| ID | Slice | Status |
|---|---|---|
| **F1** | Snapshot refuse | TESTED **270** |
| **F3** | Fork/meet + permission_mode | Reduced **273** |
| **F4** | .hzs export | **268** |
| **F5** | Migration stub | **269** |
| **F6** | Admission/FIFO | Reduced **269** |
| **F7** | Blob CAS | **271** |
| **F8** | Session FTS | **273** |
| **F9** | Workspace mount WARN | **266** |
| **F10** | JSONL fsync | **251**, **432** contract probe; power-loss matrix gate open |
| **F11** | Worktree pool | Reduced **266**; Best-of-N racing **681**/**701**/**728** partial (live add/delegate-in-slot/loser remove) |

## H. Waves A–D / E headlines

- Speculation opt-in wired (**670**, **730**, **879**; default-off)
- Live DAP e2e (§5.1)
- toolconv per-dialect (§5.5)
- Wave C durable grants + bash AST depth
- §8 #11–#15 (see §D)
- MCP beyond **263/264**
- Memory embeddings/banks **238/242**
- Grok R1–R12 (**5.17**)
- cellbuffer/escape-writer **176/183**
- fullscreen **193–317** reduced

## I. forgecode T-1–T-20 (full)

| ID | Take | Bucket | Status |
|---|---|:---:|---|
| **T-1** | Tool-argument JSON repair and schema coercion | DONE | **done** (PR #25, commit 493573d, docs/28 ruling 67; follow-ups docs/28 ruling 73, docs/28 ruling 74 (truncation repairs |
| **T-2** | Tool-schema snapshot test | DONE | **done** (PR #25, commit 5e66459, docs/28 ruling 68; the max-description-length half of the idea is part of the same tes |
| **T-3** | Re-open the loop when todos are pending | DONE | **done** (PR #25, commit a666cd1, docs/28 ruling 69; refined by docs/28 ruling 75 (fires only for a list this run modifi |
| **T-4** | Attempts remaining on failed tool results | DONE | **done** (PR #25, commit 0763c14, docs/28 ruling 70; the optional reflect-on-the-error partial is not adopted) |
| **T-5** | Streaming markdown renderer for the chat | DONE | **done** (PR #23 (feat/tui-polish), commit f6402fd; docs/13 'Part 2'. Verified in code: `createMarkdownStream` handles h |
| **T-6** | Spinner with elapsed time and a cancel hint | DONE | **done** (PR #23, commits 5b782dc and d1838f8. Verified in code: braille spinner (ASCII fallback), `formatElapsed`, and  |
| **T-7** | Structured deterministic compaction summary | DONE | **done** (PR #26, commit 165c3ca, docs/28 ruling 76; commands are masked in the summary (docs/28 ruling 79)) |
| **T-8** | Provider quirk table | OPEN | **partial** (2026-11-11, docs/33 §5.10 / ruling 151): shipped quirks on the OpenAI wire + provider `quirks` event; remai |
| **T-9** | Behavioural eval pack that asserts on the outgoing request | DONE | **done** (2026-11-11, docs/33 §5.11 / ruling 130): request dump + hygiene pack 8 scenarios TESTED; keep `.env` `HZ_MODEL |
| **T-10** | `hzcode doctor` | DONE | **done** (PR #25, commit 4884146, docs/28 ruling 71) |
| **T-11** | Startup latency CI gate | DONE | **done** (PR #25, commit 2057837, docs/28 ruling 72: eighth gate `startup-latency`, medians of 5 runs with 5x ceilings) |
| **T-12** | Conversation management verbs | DONE | **done** (PR #27, commit 484b713, docs/28 ruling 80: `/rename`, `/retry`, `/stats`, `/export [json\ / html]`, `/copy`; t |
| **T-13** | Custom commands as files | DONE | **done** (PR #26, commit 8bdf2d6, docs/28 ruling 77; symlinks refused (docs/28 ruling 79); `/name args` in the TUI, `hzc |
| **T-14** | Skill folders with bundled resources | DONE | **done** (PR #26, commit 9b3ec75, docs/28 ruling 78; symlinks refused (docs/28 ruling 79)) |
| **T-15** | Git worktree isolation flag | DONE | **done** (2026-11-10, docs/33 §5.12): `runGuardedShell` + re-exec; `worktree.test.ts` + `worktree-e2e.test.ts` |
| **T-16** | `hzcode commit` and `suggest` | DONE | **done** (commit half: PR #27 ruling 83; `suggest` half: 2026-11-10 docs/33 §5.16 TESTED) |
| **T-17** | Status line with a JSON-on-stdin script contract | DONE | **done** (2026-11-12, docs/33 §5.13 / rulings 152, 163): user-config `statusLine` + `used/window` polish; workspace `sta |
| **T-18** | Request transformer for models without native tools | DONE | **done** (2026-11-10, docs/33 §5.14): XML wire + catalog `tools:false` default; further dialects live under §5.5 residua |
| **T-19** | Plan-file convention and `execute-plan` skill | DONE | **done** (PR #27, commit 165715e, docs/28 ruling 82: `.hz/plans/<date>-<slug>-vN.md`, built-in `execute-plan` skill (`BU |
| **T-20** | Config diagnostics: unknown-key report and generated JSON schema | DONE | **done** (check half: PR #27 ruling 81; schema half: 2026-11-10 docs/33 §5.15 TESTED — nested MCP/LSP/provider shapes re |

## J. Grok TUI §5.12 rows (full)

| Item | HC implementation | Bucket | Status |
|---|---|:---:|---|
| Bracketed paste collapsed to one input | `app/src/tui/paste.ts` | DONE | **done** (TUI part 3, ruling 84; commit b62c8a2) |
| Single-key bordered approval card | `app/src/tui/approval-card.ts`, `approva | DONE | **done** (TUI part 3, rulings 85 and 91; commits 0e2668b, 9f9448d) |
| Diff gutters with line numbers | `app/src/tui/diff.ts` | DONE | **done** (TUI part 3, ruling 86; commit 6b150fe) |
| Thinking display | provider `thinking`, runtime `assistant. | DONE | **done** (TUI part 3, ruling 87; commit 669dcb0) |
| Subagent boundary events | `subagent.start`/`subagent.end` (C2), `c | DONE | **done** (TUI part 3, ruling 88; commit 344045a) |
| Tab completion and ghost text | `app/src/tui/completion.ts` | OPEN | **partial** (TUI part 3, rulings 89 and 91; commits 134a888, 6c9902d: Tab completion and ghost text  |
| `/theme` | `app/src/tui/style.ts`, `interactive.ts` | DONE | **done** (TUI part 3 ruling 90 + 2026-11-10 `persistThemeMode`; docs/33 §5.18) |

## K. little-coder TAKE (implement)

- [x] Ollama `num_ctx` (`app/src/core/providers/ollama.ts`; LM Studio-specific n_ctx still open)
- [ ] mid-run compact ~80%
- [x] Ollama `/api/tags` reconcile (`app/src/core/providers/ollama.ts`)
- [ ] tail skill/knowledge
- [x] read trim + read-before-edit (`app/src/tools/read-ledger.ts`, `output-budget.ts`, wired in `edit.ts`/`apply-patch.ts`/`ast-edit.ts`)
- [ ] quality steer
- [x] output-parser repair (`app/src/core/json-repair.ts`, `providers/replay-args.ts`, `tool-call-assembly.ts`)
- [ ] eval profiles
- [x] subagent serial-default (`app/src/tools/agent.ts` `concurrencyClass: "exclusive"`, shared only for read-only presets ruling **663**)
- [ ] shell wake_on

## L. aider TAKE (implement)

- [x] E-1 dirty-checkpoint wired & default-on (`git-dirty-checkpoint.ts`, ruling **513**; opt-out `HZ_GIT_DIRTY_COMMIT_BEFORE_EDIT=0`)
- [x] E-2 env author truth table (**497**)
- [x] E-3 weak-model-first token-limit fallback + packaged default weak-model map (rulings **459**/**475**/**480**/**498**)
- [ ] E-5 ai!/ai? watch
- [x] `/diff` base shipped (`slash-registry.ts`, `vcs-line-diff.ts`; optional explicit `HEAD` ref arg polish remains)

## M. Verification / CI

- [ ] `bash ops/gates.sh` — record fresh ruling
- [ ] `sandbox_exec.rs` host-class note
- [ ] Live cache/provider benches (keys)

## N. Explicit SKIP (do not queue)

- Wave F: D-4 scheduler, hosted tools, external subagents, collab UI
- §8 #17 foreign import, #18 collab/desktop
- Rust TUI, Effect-TS, Kitty, vendored memory MCP
- forge hosted search, spoofed OAuth
- Full H-6 KDL cascade (incl. oh-my-pi `AmbiguousOverlapError` compiled rule tree — mechanism real, owner-confirmed ruling **513** won't-do; JSON compat map is the shipped form)
- pi substrate; aider auto-commit undo; bash allowlist trust
- Speculation wire without ruling
- Dynamic plugin registry / arbitrary-path import (ruling **513**)
- Telegram / Gist bridges; root `LICENSE` (deferred — `LICENSE-STATUS.md`, do not invent); semantic dedup for retrieval (lexical/Jaccard only)
- (Reconciled 2026-11-21 against `30-steal-list.md` §9.2; these are owner-only, not OPEN.)

## V. Second-wave §5 partial index (by section)

> Full prose + upstream links: `30-steal-list.md` §5.1–5.12. Below: every partial row label.

### 1. The oh-my-pi claim check (asked explicitly) (1 partial)

- Fewest tokens and tool calls

### 3. Register candidates (adopted by RC-15) (2 partial)

- **NF-071**
- **NF-075**

### 4. What to do — the action queue (3 partial)

- 6
- 7
- 8

### 5.1 opencode (`externals/opencode`) (8 partial)

- Interpolate concrete OS/shell into the shell tool description at request time...
- Invalid-tool-JSON replay: synthesise a paired tool result carrying the byte-f...
- Cache-breakpoint planner: up to 4 breakpoints (`BREAKPOINT_CAP`), tail advanc...
- Hold-then-swap background compaction keyed to remaining cache TTL: summarise ...
- Debounced MCP reconcile on a tools-changed event (100 ms) + binary-resource s...
- Typed decision helper (`predicate`/`choice`/`score` with calibrated probabili...
- Rope / order-statistic indexing for large-file paging + negative-offset tail ...
- Per-parsed-command shell permission + durable resource-scoped grants (`{actio...

### 5.11 Specialised agent presets (Kiro CLI, Freebuff (1 partial)

- Cheap model for context gathering

### 5.12 Third TUI wave: Grok Build minimal-mode behav (1 partial)

- Tab completion and ghost text

### 5.2 cline (`externals/cline`) (6 partial)

- Batch-tolerant `read` with a union input schema + per-item result/error array...
- Harden clarify/terminal tools: refuse to fabricate a dismissed answer; eviden...
- Command-guard for a read-only/plan lane: data-masking (heredocs/quotes/commen...
- User provider registry: register `{ name, baseURL, apiKey, protocol, models[] \
- Typed hook taxonomy (`beforeRun`/`afterRun`/`beforeModel`/`afterModel`/`befor...
- Uniform `restrictToCwd` / `..`-escape rejection across every write-capable to...

### 5.3 codex (`externals/codex`) (4 partial)

- Self-documenting provider-removal errors: `WireApi` deserialization rejects r...
- OS-level sandbox layering for shell/codemode: `no_new_privs` + seccomp networ...
- Streaming retry with server-advised backoff that cannot extend configured lim...
- Guardian-style action classifier reviewing proposed actions against instructions

### 5.4 oh-my-pi (re-verified, NEW findings only) (`ex (5 partial)

- Cross-check and align output-budget constants against the verified source: `M...
- Bash PTY selection + interactive bash: decide per command whether to run unde...
- Cross-process locking + mutation queue + concurrent-edit conflict detection
- Speculative execution across turns: a dependency-graphed candidate scheduler ...
- DAP (debugger) tool: full launch/attach, breakpoints (line/function/data/inst...

### 5.5 grok-build (xai-org) (`externals/grok-build`) (5 partial)

- Bash command splitting + per-sub-command risk scoring: split a compound shell...
- Multi-dialect tool compatibility: optional `codex`/`opencode`/`claude` tool-n...
- Folder-trust + source-identity gating: a program named by a workspace stays o...
- Egress proxy with per-origin `Allow\
- Memory retrieval + background "dream" consolidation: embeddings + BM25 + MMR ...

### 5.6 Claude Code SDK/docs (`externals/claude-code`) (6 partial)

- Subagent description token budget: warn when non-built-in subagent descriptio...
- Exit-code hook contract: exit 2 blocks the tool and shows stderr to the model...
- Richer hook lifecycle: add `SessionStart/End`, `PreCompact/PostCompact`, `Sub...
- Permission modes (`default`/`acceptEdits`/`plan`/`auto`/`bypassPermissions`) ...
- Bash network allowlist shape: `sandbox.network` with `allowedDomains`, `allow...
- Agent SDK / headless `-p --output-format json` surface so non-TS callers driv...

### 5.7 DeepSeek harness (`dsh`) (`externals/deepseek- (10 partial)

- `systemPromptUpdate: 'in-history'`: when the model reads the latest `system` ...
- Stable provider failure codes + route-on-code (`NO_ADAPTER`, `MISSING_CREDENT...
- Subagent delegation-scope statement + return guidance injected into every chi...
- PTC tool-call allowance tied to timeout (`floor(timeoutMs/60000 x maxSubCalls...
- Fail-closed sandbox with a per-call escalation ladder: `SandboxPolicy` rides ...
- Four-stage tool pipeline (`tools/pre-execute` allow/deny/ask -> monotonic `gu...
- Compaction split: a tool-result pruner that trims oversized outputs BEFORE su...
- Deliverables recorder: a `present` tool declaring final files + a per-turn ch...
- Capability-seam discipline (Service Definition / Provider / Consumer) applied...
- Configurable providers activated from config without restart (`LlmConfigurabl...

### 5.8 Consolidated tiers across the second wave (9 partial)

- Stable provider failure codes, route-on-code
- Per-request OS/shell in the shell tool description
- Fail-closed sandbox + per-call escalation ladder + enforcement-completeness (...
- Richer typed hook / tool-pipeline lifecycle (pre/post, allow/ask/deny)
- KV-cache-preserving prompt/tool updates (append, do not rewrite the prefix)
- Per-call network egress authority (ask/allow/deny, parked connections, observ...
- Multi-dialect / provider-neutral tool + model layer
- Server mode + daemon recovery / Agent SDK surface
- Memory retrieval + background consolidation

### 6. Fourth steal wave: forgecode, takes T-1 to T-20 (1 partial)

- T-8

### 7. Open-work register: every deferred or partial r (108 partial)

- B. Repo map and context selection
- B. Repo map and context selection
- B. Repo map and context selection
- B. Repo map and context selection
- C. Loop mechanics and velocity
- C. Loop mechanics and velocity
- C. Loop mechanics and velocity
- C. Loop mechanics and velocity
- C. Loop mechanics and velocity
- C. Loop mechanics and velocity
- C. Loop mechanics and velocity
- C. Loop mechanics and velocity
- D. Process ownership and runtime safety
- D. Process ownership and runtime safety
- D. Process ownership and runtime safety
- E. Git and change control
- E. Git and change control
- E. Git and change control
- E. Git and change control
- F. Lint, verification and reflection
- F. Lint, verification and reflection
- F. Lint, verification and reflection
- F. Lint, verification and reflection
- G. Growth, memory and skills
- G. Growth, memory and skills
- G. Growth, memory and skills
- G. Growth, memory and skills
- G. Growth, memory and skills
- G. Growth, memory and skills
- G. Growth, memory and skills
- H. Model/provider layer
- H. Model/provider layer
- H. Model/provider layer
- H. Model/provider layer
- H. Model/provider layer
- H. Model/provider layer
- H. Model/provider layer
- I. UX, observability and developer surface
- I. UX, observability and developer surface
- I. UX, observability and developer surface
- I. UX, observability and developer surface
- I. UX, observability and developer surface
- J. Benchmarks and batch operations
- J. Benchmarks and batch operations
- J. Benchmarks and batch operations
- J. Benchmarks and batch operations
- J. Benchmarks and batch operations
- 3. Register candidates
- 3. Register candidates
- 4. What to do - the action queue
- 4. What to do - the action queue
- 4. What to do - the action queue
- 5.1 opencode
- 5.1 opencode
- 5.1 opencode
- 5.1 opencode
- 5.1 opencode
- 5.1 opencode
- 5.1 opencode
- 5.1 opencode
- 5.2 cline
- 5.2 cline
- 5.2 cline
- 5.2 cline
- 5.2 cline
- 5.2 cline
- 5.3 codex
- 5.3 codex
- 5.3 codex
- 5.3 codex
- 5.4 oh-my-pi
- 5.4 oh-my-pi
- 5.4 oh-my-pi
- 5.4 oh-my-pi
- 5.4 oh-my-pi
- 5.5 grok-build
- 5.5 grok-build
- 5.5 grok-build
- 5.5 grok-build
- 5.5 grok-build
- 5.6 Claude Code SDK/docs
- 5.6 Claude Code SDK/docs
- 5.6 Claude Code SDK/docs
- 5.6 Claude Code SDK/docs
- 5.6 Claude Code SDK/docs
- 5.6 Claude Code SDK/docs
- 5.7 DeepSeek harness
- 5.7 DeepSeek harness
- 5.7 DeepSeek harness
- 5.7 DeepSeek harness
- 5.7 DeepSeek harness
- 5.7 DeepSeek harness
- 5.7 DeepSeek harness
- 5.7 DeepSeek harness
- 5.7 DeepSeek harness
- 5.7 DeepSeek harness
- 5.8 Consolidated tiers across the second wave
- 5.8 Consolidated tiers across the second wave
- 5.8 Consolidated tiers across the second wave
- 5.8 Consolidated tiers across the second wave
- 5.8 Consolidated tiers across the second wave
- 5.8 Consolidated tiers across the second wave
- 5.8 Consolidated tiers across the second wave
- 5.8 Consolidated tiers across the second wave
- 5.8 Consolidated tiers across the second wave
- 5.11 Specialised agent presets
- 5.12 Third TUI wave: Grok Build minimal-mode beh
- 6.1 Worth taking: T-1 to T-20

### 8. Repo-take steal wave (2026-11-12): learn from c (16 partial)

- 1
- 2
- 3
- 4
- 5
- 6
- 7
- 8
- 9
- 10
- 11
- 12
- 13
- 14
- 15
- 16


## W. Related plans and audits

| Doc | Role |
|---|---|
| `docs/superpowers/plans/2026-11-12-repo-take-steal-wave.md` | §8 implementation plan |
| `docs/29-final-audit.md` | Twelve-repo audit |
| `docs/audit/pass3/*` | aider 35, mini 41, hermes 38, omp 28 |
| `repo_take/notes/99-SYNTHESIS.md` | Competitive ordering (gitignored) |
| `docs/27-implementation-plan.md` | Build plan |
| `docs/MASTER-BACKLOG-ALL.md` | Wave summary (not duplicate of this file) |

## Y. Fifth-wave verified candidate index (2026-11-21)

> Read-only re-verification of an exhaustively-ranked `repo_take/` candidate list against the actual tree. Full evidence, pinned/local provenance, verify-by pointers, SKIP dispositions and the UNVERIFIED section are in `30-steal-list.md` §9. **Nothing here is implementation** — new/split mechanisms are `DESIGNED`/`OPEN`, existing slices are `PARTIAL` with their file. This is an index only; do not treat it as a status-ladder level (those live in `docs/28` §3).

| ID | Candidate (short) | Upstream (code-verified) | HorizonCode state | Status |
|---|---|---|---|---|
| V-1 | Typed retry policy `Never\|ServerDirected\|Backoff\|FallBackToHttp` + terminal denylist + `retry_after` | codex `protocol/src/error.rs` | `providers/typed-retry-policy.ts` wired in `providers/retry.ts` | IMPLEMENTED / TESTED |
| V-2 | Sticky routing token + WS prewarm + session WS→HTTP fallback latch | codex `core/src/client.rs` | `ws-fallback-latch.ts` wired in `providers/index.ts` (§Z `Z-P2-1`); `responses-steer-wire.ts` response-id only | PARTIAL (WS→HTTP fallback latch WIRED/TESTED; sticky token & WS prewarm OPEN) |
| V-3 | Durable `Drain` steering + deferred tool dispatch + preserved response id | opencode AGENTS.md + codex client.rs | interjection/live-steering partial | DESIGNED/OPEN (PARTIAL) |
| V-4 | Compaction generation identity + waiters | codex `history.rs`/`compact_*.rs` | `compaction-generation.ts` wired in `compaction.ts` (§Z `Z-P2-1`); `compaction-journal.ts` | PARTIAL (generation identity WIRED/TESTED; full waiters tuple OPEN) |
| V-5 | VM graph snapshot codec (cyclic, two-phase decode, codecShape) | opencode `vm/snapshot/{codec,snapshot}.ts` | `core/vm-snapshot-codec.ts` wired in `core/code-mode-execution.ts` | IMPLEMENTED / TESTED |
| V-6 | Signed-sidecar fail-closed gate + tamper-vs-blip | grok `signed_policy.rs` (pin) | `trust.ts` digest gate | DESIGNED/OPEN (PARTIAL) |
| V-7 | Subagent delivery slice AgentId/AttemptId + Pending→Projecting→Delivered | grok `xai-message-delivery-core` (pin) | `subagent-delivery.ts` wired in `subagent.ts` (§Z `Z-P2-1`) | IMPLEMENTED / TESTED |
| V-8 | Cancellation-safe circuit breaker `is_open_fast` + half-open CAS | grok `xai-circuit-breaker` (pin) | `providers/circuit-breaker.ts` wired in `providers/retry.ts` | IMPLEMENTED / TESTED |
| V-9 | Context-shrink ladder `[0.85,0.7,0.5,0.35]` + progressive transcript | opencode `compaction.ts` | `compaction-context-window.ts` wired in `loop.ts` + `compaction-transcript-ladder.ts` wired in `compaction.ts` (§Z `Z-P2-1`) | IMPLEMENTED / TESTED |
| V-10 | Write-ahead claim + bounded resume (max 10) | opencode `execution/restart.ts` | no TS restart sweeper | DESIGNED/OPEN (MISSING) |
| V-11 | Structured plan model with per-subtask `Uses:` + step-scoped context | plandex `parse/subtasks.go` | `structured-plan.ts` wired in `plan.ts` (§Z `Z-P2-1`) | IMPLEMENTED / TESTED |
| V-12 | Typed durable event store + projection fold (projection_watermark stub) | opencode AGENTS.md | `session-projection.ts` wired in `session.ts` (§Z `Z-P2-1`); effect-ledger | PARTIAL (session projection fold WIRED/TESTED; full durable store OPEN) |
| V-13 | Descriptor + provider facade + wire codec; capability reads | opencode `packages/ai` | closed adapters + model-id conditionals | DESIGNED/OPEN (PARTIAL) |
| V-14 | Tagged LLMEvent + Usage invariant (`nonCached+cacheRead+cacheWrite=input`) | opencode `schema/events.ts` | `providers/usage-invariant.ts` wired in `loop.ts` (ruling **913**); tagged `LLMEvent` union still open | PARTIAL (usage invariant DONE) |
| V-15 | Vendor tool-ID normalization (Mistral 9-char verified) | opencode `mistral-tool-id.ts` | `providers/tool-call-id.ts` wired in `openai-compatible.ts` (ruling **926**) | IMPLEMENTED / TESTED |
| V-16 | `PartialJSON` vs `MalformedJSON` distinction | opencode `partial-json.ts` | `json-repair.ts` + `loop.ts` truncation tolerance (ruling **927**) | IMPLEMENTED / TESTED |
| V-17 | `replayableToolCallArguments` + bounded `__parseError` | oh-my-pi `tool-call-arguments.ts` (not at pin) | `providers/replay-args.ts` wired in `tool-call-assembly.ts` (ruling **932**) | IMPLEMENTED / TESTED |
| V-18 | Thinking-loop word-trigram Jaccard 0.8 + lex-stall novelty 0.2/run-8 | oh-my-pi `thinking-loop.ts` (not at pin) | `guards/thinking-loop.ts` + `thinking-loop-guard.ts` wired in `loop.ts` | IMPLEMENTED / TESTED |
| V-19 | Credential pin hash over provider+account identity | oh-my-pi `auth/types.ts` (not at pin) | §8 #5 store; ruling **934** hashes persisted identity and extracts optional JWT account claims in PKCE/device/refresh; refresh refuses a changed known identity | DESIGNED/OPEN (PARTIAL: claims unverified; opaque tokens lack identity; pin has no downstream affinity consumer) |
| V-20 | Memory retrieval science (RRF k=60, decay, supersession, model-version fingerprint, indexWatermark) | grok mmr.rs + omp mnemopi | `core/memory/{rrf,decay,supersession,store}.ts` (rulings **928-931**; stale-watermark auto-refusal advisory) | IMPLEMENTED / TESTED |

SKIPs preserved in §N; UNVERIFIED claims enumerated in `30-steal-list.md` §9.3. Corrections in this pass: `24-feature-catalog.md` A.3 grok occurrence-journal path (fixed); §5.7 "no OS enforcement backend" (fixed to Linux `hz-sandbox-exec` rulings **140–150**); §0 `learn-harness-engineering` provenance (added); stale audit citation `docs/audit/pass2/grok-build-report.md:215` (`xai-grok-crash-handler` → `xai-crash-handler`) noted for owner follow-up because audit files are out of scope.

---

## X. Design-only (no row = not queued)

`31-design-summary.md`, `14-surfaces.md`: web, desktop, IDE bridge, marketplace, collab, voice, SDK packages.

---

*Regenerate: extract from `30-steal-list.md` + `33-handoff.md`. Update after §7 status edits or ruling **343+**.*
---

## Z. Fresh-Eyes Release Audit Backlog (2026-11-26)

> Zero-assumptions full-codebase and full-markdown audit (2026-11-26), followed by 5-track remediation (Tracks 1–5) + Wave 2 kernel rebuild/sealing. **Status:** All actionable engineering P0/P1/P2 defects below are **CLOSED in code**; remaining open items are strictly owner-decision / external-environment / deep P0-1…P0-4 architectural bars.

### P0 — Release Blockers

- [ ] **Z-P0-1 Packaging, License & Launcher (PARTIAL — launchers & `bin` DONE; legal items OPEN):** `[x]` `bin/hzcode.cmd` + `bin/hzcode.ps1` (`--no-env-file`), `app/package.json` `"bin"` + cross-platform `check`, dynamic `VERSION` in `main.ts`. `[ ]` Owner-chosen root `LICENSE`, `models-dev.snapshot.json` redistribution legal review, and v1.0 version bump / `"private": false` when ready to publish.
- [x] **Z-P0-2 `hz-sandbox-exec` Linux 6.7+ TCP breakage, ARM64 Landlock & macOS compile fix:** Fixed `handled_access_net_for_abi` in `kernel/src/bin/hz_sandbox_exec/unix_impl.rs` (only sets `HANDLED_ACCESS_NET` when child net is denied), added ARM64 Landlock syscalls (`444`/`445`/`446`) + seccomp `pivot_root`/`open_by_handle_at`/`io_uring_setup`, and gated `unix_impl` on `#[cfg(target_os = "linux")]` with macOS compile-clean fallback in `main.rs` (`cargo test --locked`: 366 passed). *(Note: Windows `hz-sandbox-exec` remains an honest exit-2 stub — Windows OS sandboxing is a separate architecture track.)*
- [x] **Z-P0-3 `--worktree` drops `--no-env-file`:** Fixed `reexecInWorkspace` (`buildReexecArgs` in `app/src/main.ts`) to preserve `["--no-env-file", "run", ...]` (tested in `cli-track5.test.ts`).
- [x] **Z-P0-4 Auto-allowed `git-read.ts` RCE:** Hardened `app/src/tools/git-read.ts` with `SAFE_GIT_CONFIG` (`core.fsmonitor=false`, `core.hooksPath=/dev/null`, `diff.external=`, `core.pager=cat`, `protocol.ext.allow=never`), `GIT_CONFIG_NOSYSTEM=1`, and `sandboxWrap: "auto"` (`read-only`) (tested in `track3-hardening.test.ts`).
- [x] **Z-P0-5 Windows/macOS CI + `ops/gates.sh` `.exe` + stale `app/kernel.sha256`:** Added `windows-latest` and `macos-latest` matrix jobs + `--frozen-lockfile` to `ops/ci/github-actions.yml` and `.github/workflows/ci.yml`; fixed `ops/gates.sh` `.exe` detection; rebuilt & sealed Linux (`900ac087aa17bfb321325d9957208e3b523c30bd1840d22dac3ff5bda710ea3a`) and Windows (`c97fb9a1bf46ae70c882b24fd222ee59ef0228d294c6402bc5c5f502bac97b06`) release kernels and synced `app/kernel.sha256` to `kernel/kernel.sha256`. *(Working tree commit/PR remains owner action.)*
- [ ] **Z-P0-6 Existing Trust Spine & MCP Code Mode (PARTIAL — Waves A–C DONE; default-on OS confinement OPEN):**
  - `[x]` **Phase 1 (Wave A):** Rust `ring = "0.17.14"` Ed25519 verification (`kernel/src/human_principal.rs`, `guard.rs`, `protocol.rs`, 4096-entry replay-nonce cache, `principalVerified: true`) + TS canonical signing (`human-principal-keys.ts`, `human-approval-principal.ts`); reversible `PiiVault` (`app/src/core/pii-vault.ts`) wired into `mcp/registry.ts` & `mcp/index.ts`; Anthropic 6-pillar MCP Code Mode (`codemode-mcp-fs.ts`, deferred MCP specs + `tool_search`, `codemode.ts` RPC Guard/Approve/Receipt + stderr fencing, host-gated `saveVerifiedSkill()` in `skills.ts`); TUI Trust Spine surfaces (Ed25519 badge, `eh:`/`egress:advisory`/`pii:` chips, `code_mode` verb, `/reconcile`, row-1 fullscreen `UNKNOWN` latch banner, `/skill save`).
  - `[x]` **Phase 2 (Wave B):** Owner-approved G1 breaking removal of `"allow"` from `GuardDecisionValue` (`app/src/contracts.ts`, `kernel/src/{guard,effect_owner}.rs`, TS runtime & tests); P0-2 `kernel/src/fs_delta_observe.rs` (`openat`/`unlinkat`/`renameat`/`O_NOFOLLOW` in-kernel `touch`/`rm`/`mv`/`install`, AppArmor `userns`+`overlayfs` probe, SHA-256 `WorkspaceSnapshot` + `compute_fs_delta`); P0-4 `kernel/src/egress_tls_{terminate,intercept}.rs` (`EphemeralCa`, 128-entry leaf LRU, live `rustls` handshake, fail-closed `CredentialBroker`, `probe_unprivileged_netns_egress()`).
  - `[x]` **Phase 3 (Wave C):** `kernel/src/main.rs` `selftest()` G1 assertions (40/40 OK); `effect_host.rs` `HZ_EFFECT_HOST_IN_KERNEL_FS=1` / `HZ_EFFECT_HOST_FS_DELTA=1` / opt-in `HZ_EFFECT_HOST_KERNEL_EXTENDED=1` (`mcp.invoke`/`hook.exec`); P0-3 `effect_owner::check_reconcile_barrier` + `"reconcile.gate"` RPC + TS `HZ_R170_SQLITE_BARRIER=1` (`HZ_R170_LATCH_BLOCKED`) & `HZ_CODEMODE_EFFECT_HOST=1`.
  - `[ ]` **Remaining architectural residuals (honesty **971**):** `HZ_EFFECT_HOST_KERNEL_EXTENDED` is refuse-by-default (opt-in `=1` only — mcp.invoke/hook.exec); `HZ_CODEMODE_EFFECT_HOST` defaults `=1` under EffectHost-on when unset (**1110**; admit **1108**; Bun sandbox spawn, not OwnerLog; `=0` opts out); `HZ_EFFECT_HOST_IN_KERNEL_FS` / `HZ_EFFECT_HOST_FS_DELTA` stay default-on with `=0` opt-out; `HZ_R170_SQLITE_BARRIER` still opt-in; trusted kernel now auto-`=require` on **every** platform (not Linux-only). `kernel_terminate_owns_connect()` still defaults `false` and shell-net routed egress & TLS MITM remain advisory/opt-in (never claim shell-net `enforced`). P0-1…4 done-bars still OPEN.

### P1 — High-Priority Security, Crash, TUI & CLI Bugs (All 18 Closed in Tracks 1–5)

- [x] **Z-P1-1** `kernel/src/guard.rs` `is_memory_manifest_write` symlink resolution (`track1_hardening_tests`).
- [x] **Z-P1-2** `LocalKernel` (`app/src/core/kernel.ts`) & `guard.rs` sensitive-write parity + build/container/IDE files.
- [x] **Z-P1-3** Windows case-insensitive, drive-path, quoted & globbed `kernel-state-protected` in both `guard.rs` and `kernel.ts`.
- [x] **Z-P1-4** `app/src/core/command-guard.ts` GNU `sed 'wout.txt'` detection & Plan-mode `/tmp` redirect removal (`command-guard.test.ts`).
- [x] **Z-P1-5** Rust `egress_connect.rs` (`Proxy-Authorization`, private-IP filter, DNS pinning, `egress.json` reload, bounded reader, 64-conn cap) + TS `egress-connect-proxy.ts` (`refuseNonPublic: true` default) + `egress-tls-terminate.ts` (`\r\n\r\n` header buffering & `Connection: close`).
- [x] **Z-P1-6** `kernel/src/permm.rs` `%SystemRoot%\System32\icacls.exe` + `app/src/core/config.ts` Win32 `loadUserEnvFile` ACL/symlink check.
- [x] **Z-P1-7** `/tasks` infinite recursion fixed in `app/src/tui/interactive.ts`, `fullscreen-slash.ts`, `slash-dispatch.ts` (`track4-tui-fixes.test.ts`).
- [x] **Z-P1-8** Double-`readline` modal suspension (`withExclusiveStdin`) across 4 modals + alt-screen `runArrowModelPicker` (`interactive-model-picker.ts`).
- [x] **Z-P1-9** `app/src/tools/interactive-exec.ts` `ownerSessionId`, `rawForSpill` cap, exited-session pruning/timer cleanup, and `shellCompoundRefusal`.
- [x] **Z-P1-10** `web-fetch.ts` & `web-search.ts` pre-fetch DNS lookup + CGNAT/multicast/NAT64/IPv4-mapped IPv6 SSRF blocks.
- [x] **Z-P1-11** Broadened `scrubEnv()` in `app/src/tools/helpers.ts` & wired `scrubEnv()` into `app/src/tui/status-line.ts`.
- [x] **Z-P1-12** `app/src/eval-run.ts` `--ratchet-auto` exits `1` on `revert` (`eval-ratchet-auto.test.ts`).
- [x] **Z-P1-13** `app/src/tools/debug.ts` bounded `proc.stderr` drain & live-session reuse before requiring `command`/`adapter`.
- [x] **Z-P1-14** `ask-user.ts` + `tui/ask-user.ts` + `interactive.ts`/`fullscreen-chat.ts` `AbortSignal` propagation clearing `answerWaiter`/`approvalResolve`.
- [x] **Z-P1-15** `app/src/tui/fullscreen-chat.ts` `Ctrl+C` handling in all 4 modal overlays + line-mode `approvalResolve` unlock.
- [x] **Z-P1-16** CLI fixes in `app/src/main.ts`: `--provider`, `logout` no-args usage exit `2`, `runTasksCommand` ESM + flag validation, `runH2hCommand`/`runVerifyArtifactCommand` validation, `runAcp` persistent session + `isAcpCwdContained`.
- [x] **Z-P1-17** `apply-patch.ts`, `edit.ts`, `ast-edit.ts`, `ast-search.ts` TOCTOU/lock re-check, `wsBinding`, deferred pre-approval reads, and per-file `lstatSync`/`--`/`sandboxWrap`.
- [x] **Z-P1-18** `code-mode-vm.ts` (`localCount <= 1024` + `1 MiB` `Op.ADD` runtime & static string cap), `codemode-kv.ts` (null-prototype + pre-mutation size check), `codemode.ts` batch `paths`.

### P2 — Hardening, Concurrency, Unwired Modules & Release Hygiene

- [x] **Z-P2-1 Unwired modules wired & tested:** `ws-fallback-latch.ts` (`providers/index.ts`), `compaction-generation.ts` + `compaction-transcript-ladder.ts` (`compaction.ts`), `subagent-delivery.ts` (`subagent.ts`), `structured-plan.ts` (`plan.ts`), `session-projection.ts` + `clean-state-scanner.ts` (`session.ts` + `clean-state-scanner.test.ts`).
- [x] **Z-P2-2 Kernel & Core hardening:** `allowlist.json`/`egress.json` `nlink > 1` checks, `socket_serve.rs` 2 MiB line cap & 64-conn cap, `effect_host.rs` `split_paths`, `main.rs` `USERPROFILE`, `subagent.ts` `createScopedEffectHost`, `is_sensitive_write` & `DENY_SYSCALLS` additions, `SECURITY.md` & `CONTRIBUTING.md`. *(Remaining OS-specific items: Windows `SetFileSecurityW` native DACL `D-6` and Bun 1.3.14 Windows named-pipe client panic `H-29`/`H-30`.)*
- [x] **Z-P2-3 Tools, TUI & CLI polish:** `read.ts` batch cap (`<= 20` / `200 KiB`), `shell.ts` `AbortSignal` cleanup, bounded Map eviction (`edit`/`lsp`/`lint`/`web-search`), `grep.ts` timeout/`--`, `glob.ts` Win32 `\` + `.hz`/`.hzcode`, `preview.ts` abort & 8-preview cap, `lint.ts` `exclusive` + invisible-Unicode check, `interactive.ts` Ctrl-C exit `130` & `reconcileBlockLatch?.()`, `tui relaunch`/`models refresh` `--workspace`, CI `--frozen-lockfile`. *(Remaining external/doc items: live Anthropic/OpenAI provider checks beyond NVIDIA NIM; formal owner ruling on `docs/13-tui.md` R40/R45 `Esc`/`Ctrl+C`.)*

### Wave 1–3 End-to-End Audit Remediation & Bleeding-Edge Upgrades (2026-11-26)

- [x] **Wave 1 — Full P0/P1/P2 Audit Closure (6 tracks):**
  - **Rust Kernel (12 files):** Classified `hook.exec`/`mcp.invoke` as mutating in `effect_owner.rs`/`protocol.rs`/`effect_host.rs`; hardened `CredentialBroker::rewrite_http1_request` against HTTP/1.1 smuggling & chunked mutations; hardened `human_principal.rs` (delimiter rejection, pinned strict pubkey, +/-5m freshness); hardened `hz_sandbox_exec` (`O_PATH|O_NOFOLLOW`, removed broad `/tmp` RW, seccomp `io_uring_*`/`unshare`/`clone(CLONE_NEWUSER)`, mandatory RO `.git/hooks`/`.git/config`/`.mcp.json`/`.vscode`, `aarch64` Landlock ABI, AppArmor `userns`); fixed `peer_auth.rs` macOS/BSD portability; fixed `egress_connect.rs` `Arc<ConnectionPermit>` lifetime, IPv6 brackets, NAT64/site-local/discard/doc ranges & DNS-after-allow; hardened `fs_delta_observe.rs`, `guard.rs`, `effect_owner.rs`, `time.rs`.
  - **TS Core, Tools, Providers & CLI (48 files):** Forwarded all 5 Ed25519 fields + `intentDigest` over RPC (`contracts.ts`, `human-approval-principal.ts`, `human-principal-keys.ts`, `kernel.ts`); wired `HZ_R170_SQLITE_BARRIER=1` across `SessionStore` + 12 SQLite writers; fixed G1 `"ask"` caller regressions (`catalog-poll`, `mcp/*`, `lsp/client`, `core/index`, `loop`, `grow`, `read`), `apply-patch.ts` preimage TOCTOU + Move op, `interactive-exec.ts`, `main.ts` `--provider` & `gitWorktreePorcelain`; hardened `pii-vault.ts` (keys, DAG traversal, linear `EMAIL_RE`), `skills.ts` dynamic fences, `egress-decider.ts`, `vm-snapshot-codec.ts`, `codemode-mcp-fs.ts` reserved keywords, and provider header/retry/circuit-breaker/stream bounds; added **Exact Prompt-Cache Prefix Freeze** (`tools/index.ts`).
  - **TUI, Ops, Hygiene, Tests & Docs:** Fixed `/skill save` & fullscreen dispatch, `egress:netns+tls`/Ed25519 honesty, `SIGTERM`/`SIGHUP`, row-1 `UNKNOWN` banner & hit-test, ANSI sanitization across all inspectors/pickers, `status-line.ts` >64 KiB deadlock, and `print`/`pty` tests; ignored `app/.config/`, `.code-intelligence/`, `.playwright-mcp/` (untracking `.code-intelligence/` & `.playwright-mcp/` via `git rm --cached`); removed `source .env` & injection in `ops/`; fixed Windows CI `shell: bash`, `bin/hzcode` symlink, `gen-config-schema.ts`, 14 stale `"allow"` tests, and 9 docs (`doc-ruling-consistency.test.ts` 9/9 PASS).
- [x] **Wave 2 — Bleeding-Edge Architecture & TUI Upgrades:**
  - **4-Phase Auto-Dream Consolidation (`app/src/core/memory/auto-dream.ts`, `store.ts`, `core/index.ts`):** Dual-gate trigger (`>=24h` AND `>=5` sessions, `HZ_AUTO_DREAM=0` opt-out), exclusive lockfile with stale-PID recovery, ISO-8601 date normalization, `git ls-files` dead-path pruning, atomic itemized SQLite `UPSERT`/`SUPERSEDE`/`DELETE` deltas (respecting `HZ_R170_SQLITE_BARRIER=1`), `<=200`-line startup map, and non-blocking `unref()` idle hook (`auto-dream.test.ts`: 12/12 pass).
  - **Verified Selection Edit Interface & Post-Edit LSP Diagnostics (`app/src/tools/verified-selection.ts`, `edit.ts`):** Boundary-quote verification, unique `±3` line shift absorption, `@@refA-B@@` pre-edit copy expansion, bottom-up multi-edit + overlap refusal, and bounded 500ms post-edit LSP diagnostics hook (`HZ_POST_EDIT_LSP`).
  - **Stateless MCP `2026-07-28`, `input_examples` & Lazy Boot (`app/src/core/mcp/stateless-http.ts`, `codemode-mcp-fs.ts`, `codemode-stubs.ts`, `app/src/core/lazy-boot.ts`):** `Mcp-Method`/`Mcp-Name` headers, `ttlMs`/`cacheScope`, deterministic alphabetical catalog sorting, sanitized `@example` JSDoc stubs, and concurrency-safe `LazyResource<T>` (`verified-selection.test.ts`: 12/12 pass).
  - **Bleeding-Edge TUI (`app/src/tui/`):** DEC Mode 2026 (`DECRQM` probe + synchronized flush + `HORIZON_FULL_REPAINT=1` ConPTY fallback + `[` scrollback dump), OSC 7501 Program Status (`osc7501.ts`), Explicit Steer vs. FIFO Queue (`turn-queue.ts`), Prompt-Cache Health Meter + fixed-width `t/s` + true `REDUCED_MOTION`/`NO_COLOR`, `/focus`, `/btw`, and `Esc+Esc` unified `/reconcile`+rewind.
- [x] **Wave 3 — Final Verification (2026-11-26):** `cargo test --locked`: **399 pass, 0 fail**; `hz-kernel --selftest`: **40/40 OK**; `bun run typecheck`: **0 errors**; 33-file regression + Wave 2 suite: **389 pass, 0 fail** (`2,583 expect()` calls); `doc-ruling-consistency.test.ts`: **9/9 PASS**.
