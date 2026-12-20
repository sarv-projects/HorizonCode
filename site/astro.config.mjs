import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";

const siteUrl = process.env.SITE_URL || "https://sarv-projects.github.io";
const siteBase = process.env.SITE_BASE ?? "/HorizonCode";

export default defineConfig({
  site: siteUrl,
  base: siteBase,
  integrations: [
    starlight({
      title: "HorizonCode",
      tagline: "Terminal-first coding agent backed by a Rust security kernel, permission modes, and verifiable receipts.",
      social: [
        {
          icon: "github",
          label: "GitHub",
          href: "https://github.com/sarv-projects/HorizonCode",
        },
      ],
      editLink: {
        baseUrl: "https://github.com/sarv-projects/HorizonCode/edit/main/site/",
      },
      customCss: ["./src/styles/custom.css"],
      head: [
        {
          tag: "script",
          content:
            "if (!localStorage.getItem('starlight-theme')) { localStorage.setItem('starlight-theme', 'dark'); document.documentElement.dataset.theme = 'dark'; }",
        },
        {
          tag: "meta",
          attrs: {
            name: "description",
            content:
              "HorizonCode (hzcode) documentation: terminal coding agent with Rust kernel guard, permission modes, workspace-scoped sessions, MCP, Code Mode, and ACP.",
          },
        },
      ],
      sidebar: [
        {
          label: "HorizonCode",
          items: [
            { label: "← Home", link: "/" },
            { label: "Features & 46 Tools", link: "/features/" },
            { label: "Rust Kernel & Security", link: "/security/" },
            { label: "Models & Providers", link: "/models/" },
            { label: "Install", link: "/install/" },
            { label: "Changelog", link: "/changelog/" },
          ],
        },
        {
          label: "Getting Started",
          items: [
            { label: "Overview", slug: "getting-started/overview" },
            { label: "Quickstart", slug: "getting-started/quickstart" },
          ],
        },
        {
          label: "Core Concepts",
          items: [
            { label: "How HorizonCode Works", slug: "core-concepts/architecture" },
            { label: "Permission Modes", slug: "core-concepts/permission-modes" },
            { label: "Sessions & Context", slug: "core-concepts/sessions-and-context" },
            { label: "Prompt Caching & Context", slug: "core-concepts/prompt-caching-and-context" },
          ],
        },
        {
          label: "Everyday Use",
          items: [
            { label: "Common Workflows", slug: "everyday-use/common-workflows" },
            { label: "Terminal UIs", slug: "everyday-use/terminal-ui" },
            { label: "Models & Providers", slug: "everyday-use/models-and-providers" },
            { label: "Git, Commits & Replay", slug: "everyday-use/git-and-replay" },
          ],
        },
        {
          label: "Automation & Integrations",
          items: [
            { label: "Headless & CI Scripting", slug: "automation/headless-and-ci" },
            { label: "Subagents & Code Mode", slug: "automation/subagents-and-codemode" },
            { label: "Custom Agents & Subagents", slug: "automation/custom-agents" },
            { label: "Editors & Protocols (ACP / Serve)", slug: "automation/editors-and-protocols" },
          ],
        },
        {
          label: "Customize & Extend",
          items: [
            { label: "Configuration & .hz/ Layout", slug: "customize/configuration" },
            { label: "Instructions, MCP & Skills", slug: "customize/instructions-mcp-skills" },
          ],
        },
        {
          label: "Security & Trust",
          items: [
            { label: "Kernel Guard & Receipts", slug: "security/kernel-and-receipts" },
            { label: "Policies & Governance", slug: "security/policies-and-governance" },
          ],
        },
        {
          label: "Reference",
          items: [
            { label: "Keybinds & Slash Commands", slug: "reference/keybinds-and-commands" },
            { label: "CLI Flags & Subcommands", slug: "reference/cli" },
            { label: "Built-in Tools", slug: "reference/tools" },
            { label: "Troubleshooting", slug: "reference/troubleshooting" },
          ],
        },
      ],
    }),
  ],
});
