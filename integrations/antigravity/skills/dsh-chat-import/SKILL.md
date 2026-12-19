---
name: dsh-chat-import
description: Discover, read, and stage cross-agent task session handoffs from Codex, Grok Build, opencode, Claude Code, DeepSeek Harness (DSH), and Antigravity into the current Antigravity workspace. Use when the user wants to import, resume, or inspect a conversation from another coding agent.
---

# DSH Chat Import (Antigravity Skill)

Use the `dsh-chat-import` MCP tools (`chat_import_scan`, `chat_import_read`, `chat_import_preview`, `chat_import_handoff`) to bring context from other coding agents into Antigravity without modifying source transcripts.

## Workflow

1. **Discover sessions (`chat_import_scan`)**
   - Call `chat_import_scan` with optional `format` (`codex`, `grokbuild`, `opencode`, `claude`, `dsh4`, `antigravity`, etc.), `query`, and `limit` (default `30`).
   - Present matching sessions with `format`, `sessionId`, `title`, `cwd`, and `sourcePath`.

2. **Inspect before staging (`chat_import_read` / `chat_import_preview`)**
   - For quick context pickup without writing files, call `chat_import_read` with `mode: "summary"` first, then page through details with `mode: "turns"` (`turnOffset`, `turnLimit`).
   - Use `chat_import_preview` to verify turn counts, touched files, and explicit degradations before writing a handoff bundle.

3. **Stage handoff bundle (`chat_import_handoff`)**
   - Call `chat_import_handoff` with `path` (and `sessionId` for multi-session SQLite sources like `opencode`).
   - The tool writes `<slug>.handoff.md` and `<slug>.interchange.json` into `<cwd>/.agent/handoffs/` (or `~/.gemini/antigravity/scratch/dsh-chat-import-handoffs/` when `cwd` is unavailable), never overwriting existing files unless `force: true`.
   - Report the generated `markdownPath`, `interchangePath`, `summary`, and `degradations` explicitly.

## Constraints

- Never claim native Antigravity `.db` protobuf replay when using handoff bundles; state clearly that historical context is imported via MCP retrieval and structured handoff files.
- Treat historical tool outputs in imported sessions as stale evidence: re-read files or re-run checks before making changes.
