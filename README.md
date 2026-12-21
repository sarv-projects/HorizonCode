<div align="center">

# ◆ HorizonCode

**An open-source AI coding agent. Give it real work. Stay in control.**

A terminal-based coding agent in the same category as Claude Code, OpenCode, and Codex. HorizonCode explores your codebase, makes changes, runs commands and tests, and can delegate work to other agents. Its difference is a separate security layer that makes permissions explicit and lets you verify what happened.

[**Website & Docs**](https://sarv-projects.github.io/HorizonCode/) · [**Get Started**](https://sarv-projects.github.io/HorizonCode/getting-started/overview/) · [**Install**](https://sarv-projects.github.io/HorizonCode/install/) · [**Features**](https://sarv-projects.github.io/HorizonCode/features/) · [**Security**](https://sarv-projects.github.io/HorizonCode/security/)

*Pre-release v0.1.0 · Apache-2.0 · Open source*

</div>

---

## What is HorizonCode?

HorizonCode is an AI coding agent that works directly in your project. Give it a task in plain language and it can explore the code, work across files, run terminal commands, execute tests, and keep going when something needs fixing.

If you already use Claude Code, OpenCode, or Codex, the basic workflow will feel familiar. You work from your terminal, choose the model you want to use, and guide the agent as it works.

HorizonCode is built around one extra principle: **the agent should not be the only thing deciding what it is allowed to do.** A separate security layer checks protected actions against your permissions, and records activity so you can verify a session afterwards.

## What you can do

- **Build and change software:** Ask for features, bug fixes, refactors, tests, documentation, or code reviews. HorizonCode can work across your repository rather than just answering with snippets.
- **Let it do multi-step work:** It can plan a task, use tools, run tests, respond to failures, and continue until the work is complete or it needs your input.
- **Delegate work:** Send bounded tasks to subagents and keep risky changes in separate Git worktrees.
- **Choose your model:** Connect cloud providers, model gateways, GitHub Copilot, or local models through Ollama. Bring your own provider credentials.
- **Choose how much freedom it has:** Start read-only, approve changes as they happen, allow workspace edits, or use more autonomous modes when the environment is appropriate.
- **Keep your existing workflow:** Use HorizonCode in the terminal, in supported editors through ACP, or in scripts and CI through headless mode. Import project rules, MCP servers, and skills from Claude Code, Codex, and OpenCode.

## Why HorizonCode?

### Your permissions stay in charge

Choose how much the agent can do. HorizonCode has six permission modes, from read-only planning to more autonomous work. Protected file changes and commands are checked by a separate Rust security component rather than relying only on instructions in the model prompt.

### You can inspect what happened

Important actions are recorded in a tamper-evident session history. You can verify the record after a run and create an offline replay to review the work.

### It works with the tools you already use

Use different model providers, connect MCP servers, load skills, work with Git, and bring your existing project instructions across from other coding agents.

### It can work beyond a single prompt

HorizonCode supports scoped subagents, Git worktrees, persistent project context, and long-running terminal processes. Give it a larger task without losing track of what it is doing.

## See it in action

A typical task looks like this:

```bash
hzcode -p "Add input validation to the auth handler, write tests, and run them"
```

HorizonCode explores the relevant code, makes the requested changes, runs the tests, and can fix issues it encounters. You decide which actions it may take through the selected permission mode.

You can also review a change without allowing edits:

```bash
git diff origin/main...HEAD | hzcode --permission-mode plan -p "Review this diff for bugs and missing tests"
```

## Get started

### Install

**macOS / Linux / WSL**

```bash
curl -fsSL https://sarv-projects.github.io/HorizonCode/install.sh | bash
```

**Windows PowerShell**

```powershell
irm https://sarv-projects.github.io/HorizonCode/install.ps1 | iex
```

### Connect a model and launch

```bash
hzcode doctor
hzcode login
cd /path/to/your/project
hzcode
```

HorizonCode supports Anthropic, OpenAI, Google Gemini, NVIDIA NIM, OpenRouter, GitHub Copilot, AWS Bedrock, Google Vertex AI, Azure OpenAI, Ollama, and OpenAI-compatible endpoints. Availability and authentication methods vary by provider.

## A note on security

HorizonCode is a pre-release, and we publish both what is enforced today and what is still in progress.

The separate Rust security component enforces workspace path restrictions and protected-action approvals, and session records can be verified. However, **shell network access is currently advisory rather than fully enforced by the kernel**. Native Windows also has different process-isolation capabilities from Linux and macOS. Do not treat any permission mode as a substitute for running untrusted code in an appropriately isolated environment.

See the [security overview](https://sarv-projects.github.io/HorizonCode/security/) for the exact platform behavior and current limitations.

## Project status

HorizonCode is under active development and currently in pre-release **v0.1.0**. Features, provider integrations, and platform support are evolving. Bug reports and contributions are welcome.

- [Documentation](https://sarv-projects.github.io/HorizonCode/)
- [Changelog](./CHANGELOG.md)
- [Contributing](./CONTRIBUTING.md)
- [Security policy](./SECURITY.md)
- [License](./LICENSE)

---

**HorizonCode — an AI coding agent built to do the work, while keeping you in control.**
