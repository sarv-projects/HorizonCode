/**
 * json-schema-validator.ts — zero-dependency JSON Schema validator (Draft-7 /
 * 2019-09 / 2020-12 core + local $ref resolution), provider schema sanitizer,
 * and single-tool quarantine (Passes 22 & 27).
 */

export interface SchemaValidationError {
  path: string;
  message: string;
}

export interface SchemaValidationResult {
  valid: boolean;
  errors: SchemaValidationError[];
}

export type SchemaProviderTarget = "anthropic" | "openai" | "google" | "vertex" | "generic";

function resolveJsonPointer(root: Record<string, unknown>, pointer: string): Record<string, unknown> | null {
  if (!pointer.startsWith("#/")) return null;
  const parts = pointer
    .slice(2)
    .split("/")
    .map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
  let cur: unknown = root;
  for (const part of parts) {
    if (cur === null || typeof cur !== "object" || !(part in (cur as Record<string, unknown>))) {
      return null;
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur !== null && typeof cur === "object" && !Array.isArray(cur)
    ? (cur as Record<string, unknown>)
    : null;
}

function matchesType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    default:
      return true;
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const ka = Object.keys(a as Record<string, unknown>);
  const kb = Object.keys(b as Record<string, unknown>);
  if (ka.length !== kb.length) return false;
  for (const k of ka) {
    if (!(k in (b as Record<string, unknown>))) return false;
    if (!deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
  }
  return true;
}

function validateNode(
  value: unknown,
  schema: Record<string, unknown>,
  root: Record<string, unknown>,
  loc: string,
  errors: SchemaValidationError[],
  seenRefs: Set<string>,
  depth: number,
): void {
  if (depth > 32) {
    errors.push({ path: loc, message: "max schema recursion depth exceeded" });
    return;
  }

  if (typeof schema.$ref === "string") {
    const ref = schema.$ref;
    if (seenRefs.has(ref)) return;
    const target = resolveJsonPointer(root, ref);
    if (!target) {
      errors.push({ path: loc, message: `unresolved local $ref: ${ref}` });
      return;
    }
    const nextSeen = new Set(seenRefs);
    nextSeen.add(ref);
    validateNode(value, target, root, loc, errors, nextSeen, depth + 1);
    return;
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const ok = types.some((t) => typeof t === "string" && matchesType(value, t));
    if (!ok) {
      errors.push({ path: loc, message: `expected type ${types.join(" | ")}` });
      return;
    }
  }

  if ("const" in schema && !deepEqual(value, schema.const)) {
    errors.push({ path: loc, message: `value must equal const ${JSON.stringify(schema.const)}` });
  }

  if (Array.isArray(schema.enum)) {
    if (!schema.enum.some((item) => deepEqual(value, item))) {
      errors.push({ path: loc, message: `value not in enum [${schema.enum.map((x) => JSON.stringify(x)).join(", ")}]` });
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      errors.push({ path: loc, message: `string length ${value.length} < minLength ${schema.minLength}` });
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      errors.push({ path: loc, message: `string length ${value.length} > maxLength ${schema.maxLength}` });
    }
    if (typeof schema.pattern === "string") {
      try {
        if (!new RegExp(schema.pattern).test(value)) {
          errors.push({ path: loc, message: `string does not match pattern ${schema.pattern}` });
        }
      } catch {
        // Ignore invalid regex in untrusted schema
      }
    }
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push({ path: loc, message: `${value} < minimum ${schema.minimum}` });
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push({ path: loc, message: `${value} > maximum ${schema.maximum}` });
    }
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
      errors.push({ path: loc, message: `${value} <= exclusiveMinimum ${schema.exclusiveMinimum}` });
    }
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) {
      errors.push({ path: loc, message: `${value} >= exclusiveMaximum ${schema.exclusiveMaximum}` });
    }
    if (typeof schema.multipleOf === "number" && schema.multipleOf > 0) {
      const rem = Math.abs(value % schema.multipleOf);
      if (rem > 1e-9 && Math.abs(rem - schema.multipleOf) > 1e-9) {
        errors.push({ path: loc, message: `${value} is not a multiple of ${schema.multipleOf}` });
      }
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push({ path: loc, message: `array length ${value.length} < minItems ${schema.minItems}` });
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      errors.push({ path: loc, message: `array length ${value.length} > maxItems ${schema.maxItems}` });
    }
    if (Array.isArray(schema.prefixItems)) {
      for (let i = 0; i < Math.min(value.length, schema.prefixItems.length); i += 1) {
        const sub = schema.prefixItems[i];
        if (sub && typeof sub === "object" && !Array.isArray(sub)) {
          validateNode(value[i], sub as Record<string, unknown>, root, `${loc}[${i}]`, errors, seenRefs, depth + 1);
        }
      }
    }
    if (schema.items && typeof schema.items === "object" && !Array.isArray(schema.items)) {
      const start = Array.isArray(schema.prefixItems) ? schema.prefixItems.length : 0;
      for (let i = start; i < value.length; i += 1) {
        validateNode(value[i], schema.items as Record<string, unknown>, root, `${loc}[${i}]`, errors, seenRefs, depth + 1);
      }
    }
  }

  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (typeof req === "string" && !(req in obj)) {
          errors.push({ path: loc ? `${loc}.${req}` : req, message: `missing required property "${req}"` });
        }
      }
    }
    const props =
      schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, unknown>)
        : {};
    for (const [k, v] of Object.entries(obj)) {
      const propPath = loc ? `${loc}.${k}` : k;
      if (k in props) {
        const sub = props[k];
        if (sub && typeof sub === "object" && !Array.isArray(sub)) {
          validateNode(v, sub as Record<string, unknown>, root, propPath, errors, seenRefs, depth + 1);
        }
      } else if (schema.additionalProperties === false) {
        errors.push({ path: propPath, message: `unexpected additional property "${k}"` });
      } else if (
        schema.additionalProperties &&
        typeof schema.additionalProperties === "object" &&
        !Array.isArray(schema.additionalProperties)
      ) {
        validateNode(
          v,
          schema.additionalProperties as Record<string, unknown>,
          root,
          propPath,
          errors,
          seenRefs,
          depth + 1,
        );
      }
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      if (sub && typeof sub === "object" && !Array.isArray(sub)) {
        validateNode(value, sub as Record<string, unknown>, root, loc, errors, seenRefs, depth + 1);
      }
    }
  }

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const matched = schema.anyOf.some((sub) => {
      if (!sub || typeof sub !== "object" || Array.isArray(sub)) return false;
      const probe: SchemaValidationError[] = [];
      validateNode(value, sub as Record<string, unknown>, root, loc, probe, seenRefs, depth + 1);
      return probe.length === 0;
    });
    if (!matched) {
      errors.push({ path: loc, message: "value did not satisfy any branch of anyOf" });
    }
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    let matches = 0;
    for (const sub of schema.oneOf) {
      if (!sub || typeof sub !== "object" || Array.isArray(sub)) continue;
      const probe: SchemaValidationError[] = [];
      validateNode(value, sub as Record<string, unknown>, root, loc, probe, seenRefs, depth + 1);
      if (probe.length === 0) matches += 1;
    }
    if (matches !== 1) {
      errors.push({ path: loc, message: `value matched ${matches} branches of oneOf (expected 1)` });
    }
  }

  if (schema.not && typeof schema.not === "object" && !Array.isArray(schema.not)) {
    const probe: SchemaValidationError[] = [];
    validateNode(value, schema.not as Record<string, unknown>, root, loc, probe, seenRefs, depth + 1);
    if (probe.length === 0) {
      errors.push({ path: loc, message: "value must not satisfy 'not' schema" });
    }
  }
}

export function validateJsonSchema(value: unknown, schema: Record<string, unknown>): SchemaValidationResult {
  const errors: SchemaValidationError[] = [];
  validateNode(value, schema, schema, "$", errors, new Set(), 0);
  return { valid: errors.length === 0, errors };
}

const STRIP_ALWAYS = new Set(["$schema", "$id", "$comment", "examples"]);
const STRIP_GOOGLE = new Set(["additionalProperties", "$defs", "definitions", "default", "minLength", "maxLength"]);

function sanitizeNode(node: unknown, provider: SchemaProviderTarget, depth: number): unknown {
  if (depth > 24 || node === null || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map((item) => sanitizeNode(item, provider, depth + 1));

  const src = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const isGoogle = provider === "google" || provider === "vertex";

  for (const [k, v] of Object.entries(src)) {
    if (STRIP_ALWAYS.has(k)) continue;
    if (isGoogle && STRIP_GOOGLE.has(k)) continue;
    if (isGoogle && k === "const") {
      out.enum = [v];
      continue;
    }
    out[k] = sanitizeNode(v, provider, depth + 1);
  }
  return out;
}

/**
 * Normalize a tool parameter JSON Schema for the target provider so
 * provider-specific schema rejections (e.g. Google `const`/`additionalProperties`,
 * missing root `type: "object"`) do not fail the whole request.
 */
export function sanitizeToolSchemaForProvider(
  schema: unknown,
  provider: SchemaProviderTarget = "generic",
): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "object", properties: {} };
  }
  const cleaned = sanitizeNode(schema, provider, 0) as Record<string, unknown>;
  if (cleaned.type !== "object") {
    cleaned.type = "object";
  }
  if (!cleaned.properties || typeof cleaned.properties !== "object" || Array.isArray(cleaned.properties)) {
    cleaned.properties = {};
  }
  return cleaned;
}

export interface ToolSchemaLike {
  name: string;
  parameters?: unknown;
}

export interface QuarantineResult<T extends ToolSchemaLike> {
  accepted: T[];
  quarantined: Array<{ name: string; reason: string }>;
}

/**
 * Validate and sanitize tool schemas individually so one malformed tool (e.g.
 * an external MCP server emitting a non-object schema or unresolved $ref) is
 * quarantined rather than causing a 400 across all tools.
 */
export function quarantineBadToolSchemas<T extends ToolSchemaLike>(
  tools: readonly T[],
  provider: SchemaProviderTarget = "generic",
): QuarantineResult<T> {
  const accepted: T[] = [];
  const quarantined: Array<{ name: string; reason: string }> = [];

  for (const tool of tools) {
    if (!tool.name || !/^[a-zA-Z0-9_.-]{1,64}$/.test(tool.name)) {
      quarantined.push({ name: tool.name || "<unnamed>", reason: "invalid tool name format or length > 64" });
      continue;
    }
    if (tool.parameters !== undefined && (tool.parameters === null || typeof tool.parameters !== "object" || Array.isArray(tool.parameters))) {
      quarantined.push({ name: tool.name, reason: "tool parameters must be a JSON Schema object" });
      continue;
    }
    const sanitized = sanitizeToolSchemaForProvider(tool.parameters ?? { type: "object", properties: {} }, provider);
    accepted.push({ ...tool, parameters: sanitized });
  }
  return { accepted, quarantined };
}
