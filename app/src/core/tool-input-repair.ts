/**
 * tool-input-repair.ts — schema-driven deterministic tool-input coercion & alias
 * repair (per HorizonCode `plugin/tool-input-repair.ts`).
 *
 * Zero runtime deps. Repairs apply ONLY when the tool's JSON Schema unambiguously
 * supports them, and strictly BEFORE kernel guard admission so the kernel always
 * authorizes and digests the exact canonical arguments that will execute:
 *  - Cross-harness tool aliases (e.g. `bash` / `Bash` -> `shell`) when target exists
 *  - Stringified root or nested JSON objects/arrays (`'{"limit":"20"}'` -> `{ limit: 20 }`)
 *  - Numeric/integer strings (`"20"` -> `20`) and boolean strings (`"false"` -> `false`)
 *  - Optional `null` placeholders dropped when field is not required
 *  - Single scalar wrapped into a 1-element array when schema expects `array`
 *  - Closed-object (`additionalProperties: false`) extra key stripping
 *  - Prepends a compact `<tool-repair>` feedback note on aliased calls so the model
 *    uses the canonical tool name on subsequent turns.
 */

export interface RepairJsonSchema {
  type?: string | readonly string[];
  properties?: Readonly<Record<string, RepairJsonSchema>>;
  required?: readonly string[];
  items?: RepairJsonSchema | readonly RepairJsonSchema[];
  additionalProperties?: boolean | RepairJsonSchema;
}

export interface ToolInputRepairResult {
  tool: string;
  input: Record<string, unknown>;
  repaired: boolean;
  aliased: boolean;
  originalTool: string;
  changes: string[];
  note?: string;
}

const MAX_REPAIR_DEPTH = 6;
export const MAX_HEAL_DISTANCE = 3;

const XML_ARG_PAIR_RE = /<arg_key>\s*([^<]+?)\s*<\/arg_key>\s*<arg_value>([\s\S]*?)<\/arg_value>/gi;

/** Extract spilled `<arg_key>k</arg_key><arg_value>v</arg_value>` pairs emitted by reasoning models. */
export function extractXmlArgKeySpill(raw: string): Record<string, string> | undefined {
  if (!raw.includes("<arg_key>")) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const match of raw.matchAll(XML_ARG_PAIR_RE)) {
    const key = match[1]?.trim();
    if (!key) continue;
    out[key] = (match[2] ?? "").trim();
    count += 1;
  }
  return count > 0 ? out : undefined;
}

/** Bounded Levenshtein edit distance for unique-match parameter key healing. */
export function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  const prev = new Array<number>(b.length + 1);
  const curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j += 1) prev[j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
    }
    for (let j = 0; j <= b.length; j += 1) prev[j] = curr[j]!;
  }
  return prev[b.length]!;
}

function healMisspelledKey(
  key: string,
  props: Readonly<Record<string, RepairJsonSchema>>,
  presentKeys: ReadonlySet<string>,
): string | undefined {
  if (key.length < 3) return undefined;
  const lower = key.toLowerCase();
  let bestKey: string | undefined;
  let bestDist = MAX_HEAL_DISTANCE + 1;
  let tie = false;
  for (const candidate of Object.keys(props)) {
    if (presentKeys.has(candidate)) continue;
    const d = levenshteinDistance(lower, candidate.toLowerCase());
    if (d <= MAX_HEAL_DISTANCE) {
      if (d < bestDist) {
        bestDist = d;
        bestKey = candidate;
        tie = false;
      } else if (d === bestDist) {
        tie = true;
      }
    }
  }
  return tie ? undefined : bestKey;
}

const DEFAULT_TOOL_ALIASES: Readonly<Record<string, string>> = {
  bash: "shell",
  Bash: "shell",
  execute_bash: "shell",
  run_shell: "shell",
  read_file: "read",
  write_file: "write",
  edit_file: "edit",
  list_files: "glob",
  search_files: "grep",
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = text.trim();
  if (trimmed === "") return { ok: false };
  const first = trimmed[0];
  if (first !== "{" && first !== "[") return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false };
  }
}

function schemaTypes(schema: RepairJsonSchema | undefined): ReadonlySet<string> {
  if (!schema || schema.type === undefined) return new Set();
  if (typeof schema.type === "string") return new Set([schema.type]);
  return new Set(schema.type);
}

function repairValue(
  value: unknown,
  schema: RepairJsonSchema | undefined,
  path: string,
  depth: number,
  changes: string[],
): unknown {
  if (!schema || depth > MAX_REPAIR_DEPTH) return value;
  const types = schemaTypes(schema);

  // Number / integer coercion from numeric string
  if ((types.has("number") || types.has("integer")) && !types.has("string") && typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed !== "" && /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (Number.isFinite(n) && (!types.has("integer") || Number.isInteger(n))) {
        changes.push(`${path}: string->number`);
        return n;
      }
    }
    return value;
  }

  // Boolean coercion from "true" / "false"
  if (types.has("boolean") && !types.has("string") && typeof value === "string") {
    const lower = value.trim().toLowerCase();
    if (lower === "true") {
      changes.push(`${path}: string->boolean`);
      return true;
    }
    if (lower === "false") {
      changes.push(`${path}: string->boolean`);
      return false;
    }
    return value;
  }

  // Array coercion: stringified JSON array or single compatible scalar
  if (types.has("array")) {
    let arr: unknown[] | undefined;
    if (Array.isArray(value)) {
      arr = value;
    } else if (typeof value === "string") {
      const parsed = tryParseJson(value);
      if (parsed.ok && Array.isArray(parsed.value)) {
        changes.push(`${path}: json-string->array`);
        arr = parsed.value;
      }
    }
    if (arr === undefined && !types.has("string") && !types.has("object") && value !== null && value !== undefined) {
      if (schema.items && !Array.isArray(schema.items)) {
        changes.push(`${path}: scalar->array`);
        arr = [value];
      }
    }
    if (arr !== undefined) {
      if (Array.isArray(schema.items)) {
        return arr.map((item, idx) =>
          repairValue(item, schema.items && Array.isArray(schema.items) ? schema.items[idx] : undefined, `${path}[${idx}]`, depth + 1, changes),
        );
      }
      const itemSchema = schema.items as RepairJsonSchema | undefined;
      return arr.map((item, idx) => repairValue(item, itemSchema, `${path}[${idx}]`, depth + 1, changes));
    }
    return value;
  }

  // Object coercion: stringified JSON object, optional null removal, closed-object stripping
  if (types.has("object") || schema.properties !== undefined) {
    let obj: Record<string, unknown> | undefined;
    if (isPlainObject(value)) {
      obj = value;
    } else if (typeof value === "string") {
      const parsed = tryParseJson(value);
      if (parsed.ok && isPlainObject(parsed.value)) {
        changes.push(`${path}: json-string->object`);
        obj = parsed.value;
      }
    }
    if (obj !== undefined) {
      const props = schema.properties ?? {};
      const required = new Set(schema.required ?? []);
      const closed = schema.additionalProperties === false;
      const extraSchema = isPlainObject(schema.additionalProperties)
        ? (schema.additionalProperties as RepairJsonSchema)
        : undefined;
      const out: Record<string, unknown> = {};
      const presentKeys = new Set(Object.keys(obj));
      for (const [k, v] of Object.entries(obj)) {
        let targetKey = k;
        let fieldSchema = props[k];
        if (fieldSchema === undefined) {
          const healed = healMisspelledKey(k, props, presentKeys);
          if (healed !== undefined && !(healed in out)) {
            targetKey = healed;
            fieldSchema = props[healed];
            presentKeys.add(healed);
            changes.push(`${path}.${k}->${healed}: healed-key`);
          } else if (closed) {
            changes.push(`${path}.${k}: stripped-extra`);
            continue;
          } else {
            out[k] = extraSchema ? repairValue(v, extraSchema, `${path}.${k}`, depth + 1, changes) : v;
            continue;
          }
        }
        // Drop optional null placeholder when schema does not allow null
        if (v === null && !required.has(targetKey) && !schemaTypes(fieldSchema).has("null")) {
          changes.push(`${path}.${targetKey}: dropped-optional-null`);
          continue;
        }
        out[targetKey] = repairValue(v, fieldSchema, `${path}.${targetKey}`, depth + 1, changes);
      }
      return out;
    }
  }

  return value;
}

/**
 * Resolve cross-harness tool aliases and deterministically repair `rawInput`
 * against `schema`. Never throws; returns original input on unparseable values.
 */
export function repairToolInput(opts: {
  tool: string;
  input: unknown;
  schema?: RepairJsonSchema;
  availableTools?: ReadonlySet<string>;
  aliases?: Readonly<Record<string, string>>;
}): ToolInputRepairResult {
  const aliases = opts.aliases ?? DEFAULT_TOOL_ALIASES;
  const originalTool = opts.tool;
  let resolvedTool = originalTool;
  let aliased = false;

  if (
    (opts.availableTools === undefined || !opts.availableTools.has(originalTool)) &&
    Object.prototype.hasOwnProperty.call(aliases, originalTool)
  ) {
    const mapped = aliases[originalTool]!;
    if (opts.availableTools === undefined || opts.availableTools.has(mapped)) {
      resolvedTool = mapped;
      aliased = true;
    }
  }

  const changes: string[] = [];
  let baseInput: Record<string, unknown>;
  if (isPlainObject(opts.input)) {
    baseInput = opts.input;
  } else if (typeof opts.input === "string") {
    const parsed = tryParseJson(opts.input);
    if (parsed.ok && isPlainObject(parsed.value)) {
      baseInput = parsed.value;
      changes.push("root: json-string->object");
    } else {
      const xmlSpill = extractXmlArgKeySpill(opts.input);
      if (xmlSpill !== undefined) {
        baseInput = xmlSpill;
        changes.push("root: xml-arg-spill->object");
      } else {
        baseInput = {};
      }
    }
  } else {
    baseInput = {};
  }

  // Common cross-harness shell cwd alias: `workdir` -> `cwd`
  if (resolvedTool === "shell" && "workdir" in baseInput && !("cwd" in baseInput)) {
    const { workdir, ...rest } = baseInput;
    baseInput = { ...rest, cwd: workdir };
    changes.push("root.workdir->cwd");
  }

  const repairedObj =
    opts.schema !== undefined
      ? (repairValue(baseInput, opts.schema, "root", 0, changes) as Record<string, unknown>)
      : baseInput;

  const note = aliased
    ? `<tool-repair>\nThere is no "${originalTool}" tool, so this ran as "${resolvedTool}". Call "${resolvedTool}" next time.\n</tool-repair>`
    : undefined;

  return {
    tool: resolvedTool,
    input: isPlainObject(repairedObj) ? repairedObj : baseInput,
    repaired: changes.length > 0 || aliased,
    aliased,
    originalTool,
    changes,
    ...(note !== undefined ? { note } : {}),
  };
}

/** Prepend `<tool-repair>` feedback note to tool output so it survives output truncation. */
export function prependToolRepairNote(output: string, note: string | undefined): string {
  if (!note) return output;
  return output === "" ? note : `${note}\n\n${output}`;
}

/**
 * Return a clear retry hint when tool-input validation fails on a deferred tool
 * whose schema has not been discovered/sent to the model yet. Returns `undefined`
 * when the tool is already in `discoveredTools`.
 */
export function buildSchemaNotSentHint(
  toolName: string,
  discoveredTools?: ReadonlySet<string> | readonly string[],
): string | undefined {
  const name = toolName.trim();
  if (name === "") return undefined;
  if (discoveredTools !== undefined) {
    const has =
      discoveredTools instanceof Set
        ? discoveredTools.has(name)
        : Array.isArray(discoveredTools)
          ? discoveredTools.includes(name)
          : false;
    if (has) return undefined;
  }
  return (
    `The full input schema for deferred tool "${name}" has not been sent to you yet. ` +
    `Discover and load the schema for "${name}" (for example via tool_search) first, ` +
    `then retry calling "${name}" with arguments matching its schema.`
  );
}
