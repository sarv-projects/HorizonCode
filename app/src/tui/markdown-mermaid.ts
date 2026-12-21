/**
 * markdown-mermaid.ts — Zero-dependency terminal Mermaid diagram renderer.
 *
 * Inspired by OpenCode's `packages/merman` terminal renderer. Converts common
 * Mermaid `flowchart`/`graph` (TD/TB/LR) and `sequenceDiagram` blocks into
 * clean Unicode/ASCII box-and-arrow diagrams for TUI markdown output, returning
 * `null` so callers fall back to raw fenced code for unsupported diagrams or
 * narrow terminals.
 */

export interface MermaidRenderOptions {
  readonly width: number;
  readonly unicode: boolean;
}

interface FlowEdge {
  readonly fromId: string;
  readonly fromLabel: string;
  readonly toId: string;
  readonly toLabel: string;
  readonly edgeLabel: string;
  readonly dashed: boolean;
}

interface SeqMessage {
  readonly from: string;
  readonly to: string;
  readonly text: string;
  readonly dashed: boolean;
}

function parseNodeToken(raw: string): { id: string; label: string } | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const m = /^([A-Za-z0-9_.-]+)(?:\s*(?:\[\s*"?([^"\]]+)"?\s*\]|\(\s*"?([^")]+)"?\s*\)|\{\s*"?([^"}]+)"?\s*\}))?$/.exec(
    trimmed,
  );
  if (!m) return null;
  const id = m[1]!;
  const label = (m[2] ?? m[3] ?? m[4] ?? id).trim();
  return { id, label };
}

function renderFlowchart(lines: string[], direction: "TD" | "LR", opts: MermaidRenderOptions): string[] | null {
  const labels = new Map<string, string>();
  const edges: FlowEdge[] = [];

  const edgeRe = /^(.+?)\s*(-->|==>|-\.->|--)\s*(?:\|([^|]+)\|\s*)?(.+?)\s*$/;
  for (const raw of lines) {
    const line = raw.trim();
    if (line === "" || line.startsWith("%%") || /^(?:subgraph|end|classDef|class|style|linkStyle)\b/.test(line)) {
      continue;
    }
    const em = edgeRe.exec(line);
    if (!em) continue;
    const left = parseNodeToken(em[1]!);
    const right = parseNodeToken(em[4]!);
    if (!left || !right) continue;
    if (left.label !== left.id || !labels.has(left.id)) labels.set(left.id, left.label);
    if (right.label !== right.id || !labels.has(right.id)) labels.set(right.id, right.label);
    edges.push({
      fromId: left.id,
      fromLabel: labels.get(left.id) ?? left.label,
      toId: right.id,
      toLabel: labels.get(right.id) ?? right.label,
      edgeLabel: (em[3] ?? "").trim(),
      dashed: em[2] === "-.->",
    });
  }

  if (edges.length === 0) return null;

  const ch = opts.unicode
    ? { tl: "┌", tr: "┐", bl: "└", br: "┘", h: "─", v: "│", down: "▼", right: "▶", dash: "┄" }
    : { tl: "+", tr: "+", bl: "+", br: "+", h: "-", v: "|", down: "v", right: ">", dash: "-" };

  if (direction === "LR") {
    const out: string[] = [];
    for (const edge of edges) {
      const a = `[ ${labels.get(edge.fromId) ?? edge.fromLabel} ]`;
      const b = `[ ${labels.get(edge.toId) ?? edge.toLabel} ]`;
      const arrow = edge.edgeLabel
        ? ` ${edge.dashed ? ch.dash : ch.h}${edge.dashed ? ch.dash : ch.h} ${edge.edgeLabel} ${edge.dashed ? ch.dash : ch.h}${ch.right} `
        : ` ${edge.dashed ? ch.dash : ch.h}${edge.dashed ? ch.dash : ch.h}${ch.right} `;
      const row = `  ${a}${arrow}${b}`;
      if (row.length > opts.width) return null;
      out.push(row);
    }
    return out;
  }

  // Top-down vertical boxes connected by arrows.
  const maxLabel = Math.max(...[...labels.values()].map((l) => l.length), 4);
  const boxInner = Math.min(maxLabel + 2, Math.max(8, opts.width - 6));
  const out: string[] = [];
  const drawn = new Set<string>();

  const drawBox = (label: string): void => {
    const clipped = label.length > boxInner - 2 ? label.slice(0, boxInner - 3) + "…" : label;
    const padLeft = Math.floor((boxInner - clipped.length) / 2);
    const padRight = boxInner - clipped.length - padLeft;
    out.push(`  ${ch.tl}${ch.h.repeat(boxInner)}${ch.tr}`);
    out.push(`  ${ch.v}${" ".repeat(padLeft)}${clipped}${" ".repeat(padRight)}${ch.v}`);
    out.push(`  ${ch.bl}${ch.h.repeat(boxInner)}${ch.br}`);
  };

  const centerPad = " ".repeat(Math.floor(boxInner / 2) + 2);
  for (const edge of edges) {
    const fromText = labels.get(edge.fromId) ?? edge.fromLabel;
    const toText = labels.get(edge.toId) ?? edge.toLabel;
    if (!drawn.has(edge.fromId)) {
      drawBox(fromText);
      drawn.add(edge.fromId);
    }
    const stem = edge.dashed ? (opts.unicode ? "┆" : ":") : ch.v;
    out.push(edge.edgeLabel ? `${centerPad}${stem} ${edge.edgeLabel}` : `${centerPad}${stem}`);
    out.push(`${centerPad}${ch.down}`);
    drawBox(toText);
    drawn.add(edge.toId);
  }
  return out;
}

function renderSequence(lines: string[], opts: MermaidRenderOptions): string[] | null {
  const participants: string[] = [];
  const addParticipant = (name: string): void => {
    if (!participants.includes(name)) participants.push(name);
  };
  const messages: SeqMessage[] = [];
  const msgRe = /^([A-Za-z0-9_.-]+?)\s*(-->>|->>|-->|->)\s*([A-Za-z0-9_.-]+)\s*:\s*(.+)$/;

  for (const raw of lines) {
    const line = raw.trim();
    if (line === "" || line.startsWith("%%")) continue;
    const pm = /^participant\s+([A-Za-z0-9_.-]+)/.exec(line);
    if (pm) {
      addParticipant(pm[1]!);
      continue;
    }
    const mm = msgRe.exec(line);
    if (mm) {
      addParticipant(mm[1]!);
      addParticipant(mm[3]!);
      messages.push({
        from: mm[1]!,
        to: mm[3]!,
        text: mm[4]!.trim(),
        dashed: mm[2]!.startsWith("--"),
      });
    }
  }

  if (messages.length === 0) return null;
  const arrowSolid = opts.unicode ? "──▶" : "-->";
  const arrowDash = opts.unicode ? "┄┄▶" : "..>";
  const out: string[] = [`  [ ${participants.join("  |  ")} ]`];
  for (const m of messages) {
    const row = `  ${m.from} ${m.dashed ? arrowDash : arrowSolid} ${m.to}: ${m.text}`;
    if (row.length > opts.width) return null;
    out.push(row);
  }
  return out;
}

/**
 * Renders a Mermaid fenced block into terminal lines, or returns `null` if
 * unsupported or too wide for `opts.width`.
 */
export function renderMermaidBlock(source: string, opts: MermaidRenderOptions): string[] | null {
  const lines = source.split(/\r?\n/);
  const firstIdx = lines.findIndex((l) => l.trim() !== "" && !l.trim().startsWith("%%"));
  if (firstIdx === -1) return null;
  const header = lines[firstIdx]!.trim();
  const body = lines.slice(firstIdx + 1);

  const flow = /^(?:graph|flowchart)\s+(TD|TB|LR|RL)\b/i.exec(header);
  let result: string[] | null = null;
  if (flow) {
    const dir = flow[1]!.toUpperCase();
    result = renderFlowchart(body, dir === "LR" || dir === "RL" ? "LR" : "TD", opts);
  } else if (/^sequenceDiagram\b/i.test(header)) {
    result = renderSequence(body, opts);
  }
  if (!result || result.some((line) => line.length > opts.width)) return null;
  return result;
}
