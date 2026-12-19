# Changelog

All notable changes to HorizonCode (`hzcode`) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- Standalone single-file `hzcode` binary build pipelines (`ops/build-binary.sh`, `ops/build-binary.ps1`) and one-command hosted installers (`install.sh` / `install.ps1`) with automatic `PATH` configuration.
- Interactive arrow-key fuzzy-search command palette (`/`) and 3-way scoped model picker (`connected` / `free` / `all` via `Tab`).
- Enterprise managed policy governance (`hzManagedPolicy`) with wildcard provider, model, tool, and MCP rules plus `{identity:<id>}` shared authentication headers.
- JSON Schema export (`config.json`) for editor autocompletion and validation of `.hz/hzcode.json`.
- Expanded Astro + Starlight documentation site with `/llms.txt`, `/llms-full.txt`, and raw `.md` mirrors.
- Zed editor ACP v2 extension manifest (`extensions/zed/extension.toml`).

### Changed
- Runtime model catalog distribution now ships the curated boot floor (`models-dev.curated.json`) and fetches the full provider catalog on demand via `hzcode models refresh`.
- Cleaned repository root and `.gitignore` to keep internal workspace logs out of public source control.

### Fixed
- Prevented `~/.hzcode/env` from emitting a false workspace-containment warning when launching `hzcode` from `$HOME`.
- Fixed Windows `bun build --compile` EPERM errors when building standalone `hzcode.exe` binaries.
- Silenced Rust release build compiler warnings across `hz-kernel` and `hz-pty-daemon`.
