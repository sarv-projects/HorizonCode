/**
 * markdown-math.ts — Zero-dependency terminal Unicode LaTeX math renderer.
 *
 * Inspired by OpenCode's `packages/latex` terminal math rendering. Converts
 * inline `$...$` and display `$$...$$` TeX expressions into crisp Unicode math
 * (Greek letters, operators, relations, arrows, `\frac`, `\sqrt`, superscripts,
 * and subscripts) while leaving currency amounts like `$19.99` untouched.
 */

const SYMBOLS: Readonly<Record<string, string>> = {
  // Lowercase Greek
  alpha: "α",
  beta: "β",
  gamma: "γ",
  delta: "δ",
  epsilon: "ε",
  varepsilon: "ε",
  zeta: "ζ",
  eta: "η",
  theta: "θ",
  vartheta: "ϑ",
  iota: "ι",
  kappa: "κ",
  lambda: "λ",
  mu: "μ",
  nu: "ν",
  xi: "ξ",
  pi: "π",
  rho: "ρ",
  sigma: "σ",
  tau: "τ",
  upsilon: "υ",
  phi: "φ",
  varphi: "φ",
  chi: "χ",
  psi: "ψ",
  omega: "ω",
  // Uppercase Greek
  Gamma: "Γ",
  Delta: "Δ",
  Theta: "Θ",
  Lambda: "Λ",
  Xi: "Ξ",
  Pi: "Π",
  Sigma: "Σ",
  Upsilon: "Υ",
  Phi: "Φ",
  Psi: "Ψ",
  Omega: "Ω",
  // Operators & relations
  times: "×",
  cdot: "·",
  div: "÷",
  pm: "±",
  mp: "∓",
  leq: "≤",
  le: "≤",
  geq: "≥",
  ge: "≥",
  neq: "≠",
  ne: "≠",
  approx: "≈",
  equiv: "≡",
  sim: "∼",
  propto: "∝",
  infty: "∞",
  partial: "∂",
  nabla: "∇",
  sum: "∑",
  prod: "∏",
  int: "∫",
  iint: "∬",
  oint: "∮",
  forall: "∀",
  exists: "∃",
  nexists: "∄",
  in: "∈",
  notin: "∉",
  ni: "∋",
  subset: "⊂",
  subseteq: "⊆",
  supset: "⊃",
  supseteq: "⊇",
  cup: "∪",
  cap: "∩",
  emptyset: "∅",
  varnothing: "∅",
  land: "∧",
  lor: "∨",
  lnot: "¬",
  neg: "¬",
  to: "→",
  rightarrow: "→",
  leftarrow: "←",
  leftrightarrow: "↔",
  Rightarrow: "⇒",
  Leftarrow: "⇐",
  Leftrightarrow: "⇔",
  mapsto: "↦",
  dots: "…",
  ldots: "…",
  cdots: "⋯",
  vdots: "⋮",
  ddots: "⋱",
  degree: "°",
  circ: "∘",
  oplus: "⊕",
  otimes: "⊗",
  perp: "⊥",
  parallel: "∥",
  angle: "∠",
  therefore: "∴",
  because: "∵",
  quad: "  ",
  qquad: "    ",
};

const SUPERSCRIPTS: Readonly<Record<string, string>> = {
  "0": "⁰",
  "1": "¹",
  "2": "²",
  "3": "³",
  "4": "⁴",
  "5": "⁵",
  "6": "⁶",
  "7": "⁷",
  "8": "⁸",
  "9": "⁹",
  "+": "⁺",
  "-": "⁻",
  "=": "⁼",
  "(": "⁽",
  ")": "⁾",
  n: "ⁿ",
  i: "ⁱ",
  x: "ˣ",
  y: "ʸ",
  T: "ᵀ",
};

const SUBSCRIPTS: Readonly<Record<string, string>> = {
  "0": "₀",
  "1": "₁",
  "2": "₂",
  "3": "₃",
  "4": "₄",
  "5": "₅",
  "6": "₆",
  "7": "₇",
  "8": "₈",
  "9": "₉",
  "+": "₊",
  "-": "₋",
  "=": "₌",
  "(": "₍",
  ")": "₎",
  a: "ₐ",
  e: "ₑ",
  h: "ₕ",
  i: "ᵢ",
  j: "ⱼ",
  k: "ₖ",
  l: "ₗ",
  m: "ₘ",
  n: "ₙ",
  o: "ₒ",
  p: "ₚ",
  r: "ᵣ",
  s: "ₛ",
  t: "ₜ",
  u: "ᵤ",
  v: "ᵥ",
  x: "ₓ",
};

function readBracedGroup(src: string, start: number): { content: string; next: number } | null {
  if (src[start] !== "{") return null;
  let depth = 0;
  for (let i = start; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === "\\" && i + 1 < src.length) {
      i += 1;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return { content: src.slice(start + 1, i), next: i + 1 };
      }
    }
  }
  return null;
}

function mapScript(text: string, table: Readonly<Record<string, string>>, marker: "^" | "_"): string {
  let mapped = "";
  for (const ch of text) {
    const rep = table[ch];
    if (!rep) return text.length === 1 ? `${marker}${text}` : `${marker}(${text})`;
    mapped += rep;
  }
  return mapped;
}

const MAX_MATH_DEPTH = 16;

/**
 * Renders a LaTeX math expression (without surrounding `$` or `$$`) into
 * readable Unicode terminal text.
 */
export function renderLatexMath(expr: string, depth = 0): string {
  if (depth > MAX_MATH_DEPTH) return expr.trim();
  let out = "";
  let i = 0;
  const s = expr.trim();

  while (i < s.length) {
    const ch = s[i]!;

    if (ch === "\\") {
      // Escaped literal punctuation (e.g. \{, \}, \%, \$, \,)
      const next = s[i + 1];
      if (next && !/[a-zA-Z]/.test(next)) {
        if (next === "," || next === ";" || next === ":" || next === " ") out += " ";
        else if (next === "!") { /* thin negative space -> omit */ }
        else out += next;
        i += 2;
        continue;
      }

      let end = i + 1;
      while (end < s.length && /[a-zA-Z]/.test(s[end]!)) end += 1;
      const cmd = s.slice(i + 1, end);
      i = end;

      if (cmd === "frac" || cmd === "dfrac" || cmd === "tfrac") {
        while (i < s.length && s[i] === " ") i += 1;
        const num = readBracedGroup(s, i);
        if (num) {
          i = num.next;
          while (i < s.length && s[i] === " ") i += 1;
          const den = readBracedGroup(s, i);
          if (den) {
            i = den.next;
            const n = renderLatexMath(num.content, depth + 1);
            const d = renderLatexMath(den.content, depth + 1);
            const nWrap = /[+\- ]/.test(n) ? `(${n})` : n;
            const dWrap = /[+\- ]/.test(d) ? `(${d})` : d;
            out += `${nWrap}/${dWrap}`;
            continue;
          }
        }
      }

      if (cmd === "sqrt") {
        while (i < s.length && s[i] === " ") i += 1;
        const grp = readBracedGroup(s, i);
        if (grp) {
          i = grp.next;
          const inner = renderLatexMath(grp.content, depth + 1);
          out += inner.length === 1 ? `√${inner}` : `√(${inner})`;
          continue;
        }
        out += "√";
        continue;
      }

      if (cmd === "text" || cmd === "mathrm" || cmd === "mathbf" || cmd === "mathit" || cmd === "operatorname") {
        while (i < s.length && s[i] === " ") i += 1;
        const grp = readBracedGroup(s, i);
        if (grp) {
          i = grp.next;
          out += grp.content;
          continue;
        }
      }

      if (cmd === "left" || cmd === "right" || cmd === "big" || cmd === "Big" || cmd === "displaystyle") {
        continue;
      }

      const sym = SYMBOLS[cmd];
      if (sym !== undefined) {
        out += sym;
      } else {
        out += cmd;
      }
      continue;
    }

    if (ch === "^" || ch === "_") {
      const table = ch === "^" ? SUPERSCRIPTS : SUBSCRIPTS;
      const nextIdx = i + 1;
      if (s[nextIdx] === "{") {
        const grp = readBracedGroup(s, nextIdx);
        if (grp) {
          i = grp.next;
          out += mapScript(renderLatexMath(grp.content, depth + 1), table, ch);
          continue;
        }
      } else if (nextIdx < s.length) {
        i = nextIdx + 1;
        out += mapScript(s[nextIdx]!, table, ch);
        continue;
      }
    }

    if (ch === "{" || ch === "}") {
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out.replace(/\s{2,}/g, " ").trim();
}

/**
 * Heuristic check so currency like `$19.99`, `$10-$20`, `$50/mo`, or shell
 * env vars like `$FOO_BAR` are NOT treated as inline LaTeX math, while
 * `$x^2 + 1$` or `$\alpha$` is rendered.
 */
export function isLikelyInlineMath(inner: string): boolean {
  if (inner === "" || inner.startsWith(" ") || inner.endsWith(" ")) return false;
  if (/^\d+(?:[.,]\d+)?$/.test(inner)) return false;
  // Reject currency ranges/rates (e.g. `$10-$20` -> inner `10-`, `$50/mo`) and trailing dangling operators.
  if (/^\d+(?:[.,]\d+)?[-/,]/.test(inner)) return false;
  if (/[-/]$/.test(inner)) return false;
  // Reject all-caps shell env vars (e.g. `$FOO_BAR`).
  if (/^[A-Z][A-Z0-9_]+$/.test(inner)) return false;
  return /[\\^_=+\-*/<>]|^[a-zA-Z]$/.test(inner);
}
