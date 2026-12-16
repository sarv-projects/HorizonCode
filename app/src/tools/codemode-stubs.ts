/**
 * Code Mode 2.0 typed stubs (ruling 641) — inputSchema + outputSchema.
 *
 * Declared return shapes swing Code Mode accuracy on small/open models
 * (Beyond Plain MCP / Cloudflare Code Mode evidence). Stubs are generated
 * from ToolSpec parameters plus a closed per-tool outputSchema table.
 * Does **not** yet persist session KV or crystallize skills.
 */

import type { ToolSpec } from "../contracts";

/** JSON-schema-ish object used for both input and output declarations. */
export type StubSchema = {
  type?: string;
  description?: string;
  properties?: Record<string, StubSchema>;
  required?: string[];
  items?: StubSchema;
  additionalProperties?: boolean | StubSchema;
};

/** Closed output schemas for builtins (additive; unknown tools get ToolResult). */
export const CODEMODE_OUTPUT_SCHEMAS: Readonly<Record<string, StubSchema>> = {
  read: {
    type: "object",
    required: ["ok", "output"],
    properties: {
      ok: { type: "boolean" },
      output: { type: "string", description: "File contents or error text" },
      error: { type: "string" },
    },
  },
  write: {
    type: "object",
    required: ["ok", "output"],
    properties: {
      ok: { type: "boolean" },
      output: { type: "string" },
      error: { type: "string" },
    },
  },
  edit: {
    type: "object",
    required: ["ok", "output"],
    properties: {
      ok: { type: "boolean" },
      output: { type: "string" },
      error: { type: "string" },
    },
  },
  grep: {
    type: "object",
    required: ["ok", "output"],
    properties: {
      ok: { type: "boolean" },
      output: { type: "string", description: "Match lines" },
      error: { type: "string" },
    },
  },
  glob: {
    type: "object",
    required: ["ok", "output"],
    properties: {
      ok: { type: "boolean" },
      output: { type: "string", description: "Newline-separated paths" },
      error: { type: "string" },
    },
  },
  shell: {
    type: "object",
    required: ["ok", "output"],
    properties: {
      ok: { type: "boolean" },
      output: { type: "string" },
      error: { type: "string" },
      exitCode: { type: "number" },
    },
  },
  todo: {
    type: "object",
    required: ["ok", "output"],
    properties: {
      ok: { type: "boolean" },
      output: { type: "string" },
      error: { type: "string" },
    },
  },
  repo_map: {
    type: "object",
    required: ["ok", "output"],
    properties: {
      ok: { type: "boolean" },
      output: { type: "string", description: "Ranked symbol map of repository files" },
      error: { type: "string" },
    },
  },
  code_navigate: {
    type: "object",
    required: ["ok", "output"],
    properties: {
      ok: { type: "boolean" },
      output: { type: "string", description: "Symbol definition, references, or outline" },
      error: { type: "string" },
    },
  },
  ast_search: {
    type: "object",
    required: ["ok", "output"],
    properties: {
      ok: { type: "boolean" },
      output: { type: "string", description: "AST-matched code spans" },
      error: { type: "string" },
    },
  },
  lsp: {
    type: "object",
    required: ["ok", "output"],
    properties: {
      ok: { type: "boolean" },
      output: { type: "string", description: "LSP diagnostics, hover, definition, or references" },
      error: { type: "string" },
    },
  },
  git_status: {
    type: "object",
    required: ["ok", "output"],
    properties: {
      ok: { type: "boolean" },
      output: { type: "string", description: "Porcelain git working tree status" },
      error: { type: "string" },
    },
  },
  git_diff: {
    type: "object",
    required: ["ok", "output"],
    properties: {
      ok: { type: "boolean" },
      output: { type: "string", description: "Unified git diff output" },
      error: { type: "string" },
    },
  },
  git_log: {
    type: "object",
    required: ["ok", "output"],
    properties: {
      ok: { type: "boolean" },
      output: { type: "string", description: "Commit history lines" },
      error: { type: "string" },
    },
  },
  git_blame: {
    type: "object",
    required: ["ok", "output"],
    properties: {
      ok: { type: "boolean" },
      output: { type: "string", description: "Line-by-line git blame attribution" },
      error: { type: "string" },
    },
  },
  jj_status: {
    type: "object",
    required: ["ok", "output"],
    properties: {
      ok: { type: "boolean" },
      output: { type: "string", description: "Jujutsu working-copy status" },
      error: { type: "string" },
    },
  },
  jj_diff: {
    type: "object",
    required: ["ok", "output"],
    properties: {
      ok: { type: "boolean" },
      output: { type: "string", description: "Jujutsu diff output" },
      error: { type: "string" },
    },
  },
  jj_log: {
    type: "object",
    required: ["ok", "output"],
    properties: {
      ok: { type: "boolean" },
      output: { type: "string", description: "Jujutsu revision graph log" },
      error: { type: "string" },
    },
  },
};

const DEFAULT_OUTPUT: StubSchema = {
  type: "object",
  required: ["ok", "output"],
  properties: {
    ok: { type: "boolean" },
    output: { type: "string" },
    error: { type: "string" },
  },
};

function schemaToTs(schema: StubSchema | undefined, indent: string): string {
  if (!schema) return "unknown";
  if (schema.type === "string") return "string";
  if (schema.type === "number" || schema.type === "integer") return "number";
  if (schema.type === "boolean") return "boolean";
  if (schema.type === "array") {
    return `Array<${schemaToTs(schema.items, indent)}>`;
  }
  if (schema.type === "object" || schema.properties) {
    const props = schema.properties ?? {};
    const required = new Set(schema.required ?? []);
    const lines = Object.entries(props).map(([key, child]) => {
      const opt = required.has(key) ? "" : "?";
      return `${indent}  ${JSON.stringify(key)}${opt}: ${schemaToTs(child, indent + "  ")};`;
    });
    if (lines.length === 0) return "Record<string, unknown>";
    return `{\n${lines.join("\n")}\n${indent}}`;
  }
  return "unknown";
}

export type CodemodeStub = {
  name: string;
  inputSchema: StubSchema;
  outputSchema: StubSchema;
  dts: string;
};

const JS_RESERVED_KEYWORDS = new Set([
  "await", "break", "case", "catch", "class", "const", "continue", "debugger",
  "default", "delete", "do", "else", "enum", "export", "extends", "false",
  "finally", "for", "function", "if", "implements", "import", "in", "instanceof",
  "interface", "let", "new", "null", "package", "private", "protected", "public",
  "return", "static", "super", "switch", "this", "throw", "true", "try",
  "typeof", "var", "void", "while", "with", "yield", "arguments", "eval",
]);

function stripInvisibleForStub(text: string): string {
  return text
    .replace(/[\u{E0000}-\u{E007F}]/gu, "")
    .replace(/[\u061C\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/g, "");
}

function escapeJsDoc(text: string): string {
  return stripInvisibleForStub(text)
    .replace(/\*\//g, "*\\/")
    .replace(/\s+/g, " ")
    .trim();
}

export type ToolSpecWithExamples = ToolSpec & {
  input_examples?: ReadonlyArray<Record<string, unknown>>;
};

const MAX_STUB_EXAMPLES = 3;

function synthesizeStubExampleValue(schema: StubSchema | undefined, key: string): unknown {
  if (!schema || typeof schema !== "object") return `<${key}>`;
  if (schema.type === "string") return `<${key}>`;
  if (schema.type === "number" || schema.type === "integer") return 0;
  if (schema.type === "boolean") return false;
  if (schema.type === "array") return [];
  if (schema.type === "object" || schema.properties) return {};
  return `<${key}>`;
}

function collectStubExamples(spec: ToolSpecWithExamples, inputSchema: StubSchema): Array<Record<string, unknown>> {
  const raw = Array.isArray(spec.input_examples)
    ? spec.input_examples
    : Array.isArray((spec.parameters as { examples?: unknown[] } | undefined)?.examples)
      ? ((spec.parameters as { examples: unknown[] }).examples)
      : [];
  const valid = raw.filter(
    (item): item is Record<string, unknown> => item !== null && typeof item === "object" && !Array.isArray(item),
  );
  if (valid.length > 0) return valid.slice(0, MAX_STUB_EXAMPLES);
  const props = inputSchema.properties ?? {};
  const required = Array.isArray(inputSchema.required) ? inputSchema.required : [];
  const minimal: Record<string, unknown> = {};
  for (const key of required) {
    minimal[key] = synthesizeStubExampleValue(props[key], key);
  }
  return [minimal];
}

/** Format sanitized `@example` JSDoc lines for a Code Mode stub. */
export function buildStubJsDocExamples(fnName: string, spec: ToolSpecWithExamples): string[] {
  const inputSchema = (spec.parameters ?? { type: "object" }) as StubSchema;
  const examples = collectStubExamples(spec, inputSchema);
  const lines: string[] = [];
  for (const ex of examples) {
    let serialized: string;
    try {
      serialized = JSON.stringify(ex) ?? "{}";
    } catch {
      serialized = "{}";
    }
    lines.push(" * @example");
    lines.push(` * await ${fnName}(${escapeJsDoc(serialized)});`);
  }
  return lines;
}

/** Build one typed stub for a ToolSpec (input from parameters, output from table). */
export function buildCodemodeStub(spec: ToolSpecWithExamples): CodemodeStub {
  const inputSchema = (spec.parameters ?? { type: "object" }) as StubSchema;
  const outputSchema = CODEMODE_OUTPUT_SCHEMAS[spec.name] ?? DEFAULT_OUTPUT;
  const inTs = schemaToTs(inputSchema, "");
  const outTs = schemaToTs(outputSchema, "");
  const fnName = safeIdent(spec.name);
  const exampleLines = buildStubJsDocExamples(fnName, spec);
  const dts = [
    "/**",
    ` * ${escapeJsDoc(spec.description ?? spec.name)}`,
    ...exampleLines,
    " */",
    `declare function ${fnName}(args: ${inTs}): Promise<${outTs}>;`,
    `// outputSchema: ${JSON.stringify(outputSchema)}`,
    `// inputSchema: ${JSON.stringify(inputSchema)}`,
  ].join("\n");
  return { name: spec.name, inputSchema, outputSchema, dts };
}

function safeIdent(name: string): string {
  const cleaned = stripInvisibleForStub(name).replace(/[^A-Za-z0-9_]/g, "_");
  const ident = cleaned === "" ? "tool_unnamed" : /^[A-Za-z_]/.test(cleaned) ? cleaned : `tool_${cleaned}`;
  return JS_RESERVED_KEYWORDS.has(ident) ? `${ident}_` : ident;
}

/** Compact arg signature from a ToolSpec parameters object (no description prose). */
export function compactArgsSignature(spec: ToolSpec): string {
  const params = (spec.parameters ?? {}) as StubSchema;
  const props = params.properties ?? {};
  const required = new Set(params.required ?? []);
  const parts = Object.keys(props).map((key) => (required.has(key) ? key : `${key}?`));
  return `{${parts.join(",")}}`;
}

/**
 * Compact one-line stubs for the `code_mode` tool description (≤1024 budget).
 * Full `.d.ts` + JSON schemas stay available via `renderCodemodeTypedStubs`
 * for on-demand/system-rail use — never paste those into every-turn schemas.
 */
export function renderCodemodeCompactStubs(specs: readonly ToolSpec[]): string {
  const lines = specs.map((s) => {
    const out = CODEMODE_OUTPUT_SCHEMAS[s.name] ?? DEFAULT_OUTPUT;
    const outKeys = Object.keys(out.properties ?? {});
    return `${s.name}(${compactArgsSignature(s)})→{${outKeys.join(",")}}`;
  });
  return [
    "Typed stubs (ruling 641; HZ_CODEMODE_TYPED_STUBS=0 disables):",
    "tools.call(name,args); tools.kv.get/set; calls return Promise<{ok,output,error?}>.",
    ...lines,
  ].join(" ");
}

/** Render a .d.ts-style preamble for Code Mode programs (not for tool.description). */
export function renderCodemodeTypedStubs(specs: readonly ToolSpec[]): string {
  const header = [
    "// HorizonCode Code Mode typed stubs (ruling 641) — inputSchema + outputSchema",
    "// Use: await tools.call(\"name\", args) — stubs document declared return shapes.",
    "declare const tools: {",
    "  call(name: string, args: Record<string, unknown>): Promise<{ ok: boolean; output: string; error?: string }>;",
    "  kv: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> };",
    "};",
    "",
  ];
  const body = specs.map((s) => buildCodemodeStub(s).dts);
  return [...header, ...body, ""].join("\n");
}

/**
 * Render compact on-demand stubs for MCP tools (Pillar 1/3) without bloating
 * the static `code_mode` tool description.
 */
export function renderMcpCodemodeStubs(mcpSpecs: readonly ToolSpec[]): string {
  if (mcpSpecs.length === 0) return "";
  const lines = mcpSpecs.map((s) => `${s.name}(${compactArgsSignature(s)})→{ok,output,error?}`);
  return `MCP tools via tools.call: ${lines.join(" ")}`;
}

/** True when typed stubs should be injected (default ON; set 0 to disable). */
export function codemodeTypedStubsEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.HZ_CODEMODE_TYPED_STUBS?.trim().toLowerCase();
  if (raw === undefined || raw === "") return true;
  return raw === "1" || raw === "true" || raw === "yes";
}

/**
 * Feedback notice returned when a Code Mode snippet produces neither console
 * output nor a non-undefined return value (digested from OpenCode codemode/repl.ts).
 */
export const CODEMODE_REPL_EMPTY_NOTICE =
  "(no output — print with console.log(...) or return a value from your Code Mode snippet)";

/**
 * Erase TypeScript syntax (type annotations, interfaces, `as` casts) from a
 * Code Mode snippet so JS-only sandboxes execute TS cleanly without extra deps.
 */
export function eraseTypeScriptForCodemode(source: string): string {
  const trimmed = source.trim();
  if (trimmed === "") return source;
  try {
    if (typeof Bun !== "undefined" && typeof Bun.Transpiler === "function") {
      const transpiler = new Bun.Transpiler({ loader: "ts" });
      return transpiler.transformSync(source);
    }
  } catch {
    // Fall through to returning original source so syntax errors surface cleanly.
  }
  return source;
}

export type CodemodeCatalogDiff = {
  added: string[];
  removed: string[];
  changed: boolean;
};

export type CodemodeCatalogSnapshot = {
  revision: number;
  digest: string;
  toolNames: readonly string[];
  stubs: Readonly<Record<string, CodemodeStub>>;
  hasTool(name: string): boolean;
  diff(previous: CodemodeCatalogSnapshot | null | undefined): CodemodeCatalogDiff;
};

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * Build a revisioned, canonicalized Code Mode tool catalog snapshot
 * (digested from Codex `tool_catalog.rs` catalog admission model).
 */
export function createCodemodeCatalogSnapshot(
  specs: readonly ToolSpecWithExamples[],
  revision = 1,
): CodemodeCatalogSnapshot {
  const sorted = [...specs].sort((a, b) => a.name.localeCompare(b.name));
  const stubs: Record<string, CodemodeStub> = {};
  const toolNames: string[] = [];
  const digestParts: string[] = [];
  for (const spec of sorted) {
    if (stubs[spec.name]) continue;
    const stub = buildCodemodeStub(spec);
    stubs[spec.name] = stub;
    toolNames.push(spec.name);
    digestParts.push(`${spec.name}:${stub.dts}`);
  }
  const digest = fnv1aHex(digestParts.join("\n"));
  const nameSet = new Set(toolNames);
  return {
    revision,
    digest,
    toolNames,
    stubs,
    hasTool(name: string): boolean {
      return nameSet.has(name);
    },
    diff(previous: CodemodeCatalogSnapshot | null | undefined): CodemodeCatalogDiff {
      if (!previous) {
        return { added: [...toolNames], removed: [], changed: toolNames.length > 0 };
      }
      const prevSet = new Set(previous.toolNames);
      const added = toolNames.filter((n) => !prevSet.has(n));
      const removed = previous.toolNames.filter((n) => !nameSet.has(n));
      return {
        added,
        removed,
        changed: added.length > 0 || removed.length > 0 || previous.digest !== digest,
      };
    },
  };
}

