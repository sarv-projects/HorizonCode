/**
 * Post-build script: emits AI-native documentation endpoints in `dist/`:
 *   - dist/llms.txt        (structured index of all doc pages)
 *   - dist/llms-full.txt   (concatenated Markdown corpus)
 *   - dist/<slug>.md       (raw Markdown mirror for every doc page)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const docsDir = path.join(root, "src", "content", "docs");
const distDir = path.join(root, "dist");

const siteUrl = (process.env.SITE_URL || "https://sarv-projects.github.io").replace(/\/+$/, "");
const rawBase = process.env.SITE_BASE ?? "/HorizonCode";
const base = rawBase === "/" ? "" : `/${rawBase.replace(/^\/+|\/+$/g, "")}`;
const fullOrigin = `${siteUrl}${base}`;

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(abs));
    else if (/\.(md|mdx)$/i.test(entry.name)) out.push(abs);
  }
  return out.sort();
}

function parseFrontmatter(raw) {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { title: "", description: "", body: raw };
  const fm = match[1];
  const body = match[2];
  const titleMatch = fm.match(/^title:\s*(.+)$/m);
  const descMatch = fm.match(/^description:\s*(.+)$/m);
  const unquote = (s) => (s ? s.trim().replace(/^["']|["']$/g, "") : "");
  return {
    title: unquote(titleMatch?.[1] ?? ""),
    description: unquote(descMatch?.[1] ?? ""),
    body: body.trim(),
  };
}

function stripMdxImports(body) {
  let out = body
    .split(/\r?\n/)
    .filter((line) => !/^import\s+.+\s+from\s+["']/.test(line.trim()))
    .join("\n");
  // Convert Starlight <LinkCard title="..." description="..." href="..." /> into Markdown links
  out = out.replace(
    /<LinkCard\b[^>]*>/g,
    (tag) => {
      const title = tag.match(/title="([^"]*)"/)?.[1] ?? "Link";
      const desc = tag.match(/description="([^"]*)"/)?.[1] ?? "";
      const href = tag.match(/href="([^"]*)"/)?.[1] ?? "";
      return `- [${title}](${href})${desc ? `: ${desc}` : ""}`;
    },
  );
  // Convert <TabItem label="..."> into Markdown subheadings
  out = out.replace(/<TabItem\b[^>]*label="([^"]*)"[^>]*>/g, "\n### $1\n");
  // Strip Starlight container wrapper tags
  out = out.replace(/<\/?(?:CardGrid|Tabs|TabItem|Steps|Aside)(?:\s[^>]*)?>/g, "");
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

const files = walk(docsDir);
const indexLines = [
  "# HorizonCode Documentation",
  "",
  "> Terminal-first coding agent with a sandboxed Rust kernel guard, permission modes, workspace-scoped sessions, MCP, Code Mode, and ACP.",
  "",
  `- Full Markdown corpus: ${fullOrigin}/llms-full.txt`,
  `- Raw Markdown per page: append \`.md\` to any doc URL`,
  "",
  "## Pages",
  "",
];

const fullSections = [
  "# HorizonCode — Complete Documentation",
  "",
  `Source: ${fullOrigin}`,
  "",
];

let writtenPages = 0;
for (const file of files) {
  const rel = path.relative(docsDir, file).replace(/\\/g, "/");
  const slug = rel.replace(/\.(md|mdx)$/i, "");
  if (slug === "index") continue;

  const raw = fs.readFileSync(file, "utf8");
  const { title, description, body } = parseFrontmatter(raw);
  const cleanBody = stripMdxImports(body);
  const pageUrl = `${fullOrigin}/${slug}/`;
  const mdUrl = `${fullOrigin}/${slug}.md`;

  indexLines.push(`- [${title || slug}](${pageUrl})${description ? `: ${description}` : ""} ([raw md](${mdUrl}))`);

  fullSections.push(`---\n\n# ${title || slug}\n\nURL: ${pageUrl}\n\n${cleanBody}\n`);

  const mdOutPath = path.join(distDir, `${slug}.md`);
  fs.mkdirSync(path.dirname(mdOutPath), { recursive: true });
  fs.writeFileSync(mdOutPath, `# ${title || slug}\n\n${cleanBody}\n`, "utf8");
  writtenPages += 1;
}

fs.mkdirSync(distDir, { recursive: true });
fs.writeFileSync(path.join(distDir, "llms.txt"), `${indexLines.join("\n")}\n`, "utf8");
fs.writeFileSync(path.join(distDir, "llms-full.txt"), `${fullSections.join("\n")}\n`, "utf8");

console.log(`[generate-llms] wrote llms.txt, llms-full.txt, and ${writtenPages} raw .md pages to dist/`);
