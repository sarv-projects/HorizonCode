/**
 * notebook-codec.ts — zero-dependency Jupyter `.ipynb` codec for clean cell
 * reading and lossless cell editing (preserving metadata, cell IDs, and outputs).
 */

export interface NotebookCell {
  cell_type: "code" | "markdown" | "raw" | (string & {});
  id?: string;
  metadata: Record<string, unknown>;
  source: string | string[];
  execution_count?: number | null;
  outputs?: unknown[];
  [key: string]: unknown;
}

export interface NotebookDocument {
  cells: NotebookCell[];
  metadata: Record<string, unknown>;
  nbformat: number;
  nbformat_minor: number;
  [key: string]: unknown;
}

/** Normalize a notebook cell's `source` (`string | string[]`) to a single LF string. */
export function cellSourceToString(source: string | string[]): string {
  return Array.isArray(source) ? source.join("") : source;
}

/** Convert a single LF string back into standard `.ipynb` line-array form (each line except possibly last ends with `\n`). */
export function stringToCellSource(text: string): string[] {
  if (text === "") return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const isLast = i === lines.length - 1;
    if (isLast) {
      if (lines[i] !== "") out.push(lines[i]!);
    } else {
      out.push(`${lines[i]!}\n`);
    }
  }
  return out;
}

/** Parse raw `.ipynb` JSON into a validated `NotebookDocument`. */
export function parseNotebook(rawJson: string): NotebookDocument {
  const parsed = JSON.parse(rawJson) as unknown;
  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as NotebookDocument).cells)) {
    throw new Error("Invalid .ipynb document: missing cells array");
  }
  const doc = parsed as NotebookDocument;
  return {
    ...doc,
    metadata: doc.metadata && typeof doc.metadata === "object" ? doc.metadata : {},
    nbformat: typeof doc.nbformat === "number" ? doc.nbformat : 4,
    nbformat_minor: typeof doc.nbformat_minor === "number" ? doc.nbformat_minor : 5,
  };
}

/** Render a notebook into a compact, human/LLM-readable cell listing. */
export function renderNotebookForRead(doc: NotebookDocument): string {
  const sections: string[] = [];
  for (let i = 0; i < doc.cells.length; i += 1) {
    const cell = doc.cells[i]!;
    const idPart = cell.id ? ` id=${cell.id}` : "";
    const execPart =
      cell.cell_type === "code" && cell.execution_count !== undefined && cell.execution_count !== null
        ? ` exec=${cell.execution_count}`
        : "";
    const body = cellSourceToString(cell.source);
    sections.push(`--- cell[${i}] (${cell.cell_type}${idPart}${execPart}) ---\n${body}`);
  }
  return sections.join("\n\n");
}

/** Replace one cell's source (by 0-based index or cell `id`), returning a new document. */
export function editNotebookCell(
  doc: NotebookDocument,
  selector: number | string,
  newSource: string,
  opts: { clearOutputs?: boolean } = {},
): NotebookDocument {
  const idx =
    typeof selector === "number"
      ? selector
      : doc.cells.findIndex((c) => c.id === selector);
  if (idx < 0 || idx >= doc.cells.length) {
    throw new Error(`Notebook cell not found: ${String(selector)}`);
  }
  const nextCells = doc.cells.slice();
  const prev = nextCells[idx]!;
  const updated: NotebookCell = {
    ...prev,
    source: stringToCellSource(newSource),
  };
  if (opts.clearOutputs && updated.cell_type === "code") {
    updated.outputs = [];
    updated.execution_count = null;
  }
  nextCells[idx] = updated;
  return { ...doc, cells: nextCells };
}

/** Serialize a `NotebookDocument` with standard 1-space indentation and trailing newline. */
export function serializeNotebook(doc: NotebookDocument): string {
  return `${JSON.stringify(doc, null, 1)}\n`;
}
