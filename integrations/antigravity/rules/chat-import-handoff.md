---
trigger: model_decision
description: Rules for continuing imported cross-agent task sessions in Antigravity via dsh-chat-import handoff bundles or MCP reads.
---

# Imported Session Handoff Rules

When continuing a task imported via `dsh-chat-import` (`chat_import_read` or `chat_import_handoff`):

1. **Re-verify historical evidence**: Imported tool calls and outputs reflect past runtime state in another agent (Codex, Grok Build, opencode, Claude Code, or DSH). Re-read target files or re-run tests before assuming state.
2. **Respect current runtime tools**: Do not invoke tool names or slash commands copied from the source agent's prompt or transcript; translate intent to Antigravity tools.
3. **Preserve source transcripts**: Never edit or overwrite source session files in `~/.codex/`, `~/.grok/`, `~/.local/share/opencode/`, or `~/.dsh/`.
4. **Report degradations loudly**: If a handoff reports `degradations` (e.g., `turns-truncated`, `attachment-skipped`, `native-db-unsupported`), inform the user what was omitted.
