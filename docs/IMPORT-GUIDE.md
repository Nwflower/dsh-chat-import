# import_chat guide — formats, parameters, re-import rules

Long-form reference for the `import_chat` tool. The tool schema stays deliberately small: it
carries the format enum, the required `path`, and one line per parameter — enough to make the
call. This guide carries the rest (where each source keeps its data, what each parameter
actually changes, how re-import behaves), and is loaded only when an import is being prepared.

Registered as the host runtime skill **`dsh-chat-import-usage`**. The `import_chat` schema names
it; the same content is this file in the package (`docs/`), so an agent without the skills
service can still read it.

## Which format, and where its data lives

`path` accepts a transcript file, a session directory, or a whole data root. A single file or
database → one session; a directory → batch. Root shapes:

| format | path shape |
| --- | --- |
| `claude` | Claude Code JSONL (~/.claude/projects) |
| `codex` | Codex / ChatGPT CLI rollout JSONL or compressed rollout (.jsonl / .jsonl.zst, ~/.codex or $CODEX_HOME) |
| `chatgpt` | ChatGPT web export conversations.json (one file, all sessions) |
| `cursor` | Cursor agent transcript JSONL (~/.cursor/projects) |
| `gemini` | Gemini CLI session JSON (~/.gemini/history) |
| `antigravity` | Antigravity session transcript (~/.gemini/antigravity / antigravity-cli) |
| `reasonix` | Reasonix session JSONL (~/.reasonix/sessions) |
| `opencode` | opencode db opencode.db — V1 or V2 schema (~/.local/share/opencode) |
| `opencowork` | openCoWork data.db (~/.open-cowork) or NextCoWork nextcowork.db (~/.next-cowork/data) |
| `mimocode` | mimocode db mimocode.db (~/.local/share/mimocode) |
| `kilocode` | Kilo Code db kilo.db (~/.local/share/kilo) |
| `teleagent` | TeleAgent db teleagent.db (TeleAgent/users/<account>) |
| `zcode` | z.ai zcode db.sqlite (~/.zcode/cli/db) or zcode://<sessionId> |
| `grokbuild` | Grok Build session directory (summary.json + chat_history.jsonl) |
| `openclaw` | OpenClaw session JSONL (~/.openclaw/agents) |
| `joyclaw` | JoyClaw session JSONL (%APPDATA%/JoyClaw/state/agents) |
| `jcode` | jcode session JSON (~/.jcode/sessions) |
| `hermes` | Hermes db state.db (~/.hermes) |
| `pi` | Pi session JSONL (~/.pi/agent/sessions) |
| `omp` | oh-my-pi session JSONL (~/.omp/agent/sessions) |
| `kimi` | Kimi CLI / Kimi Code session directory (wire.jsonl + state.json) |
| `qoder` | Qoder CLI session JSONL (~/.qoder/projects / ~/.qoder-cn/projects) |
| `workbuddy` | WorkBuddy session JSONL (~/.workbuddy/projects, Desktop 5.9.x: ~/.workbuddy-ai/projects) |
| `codebuddy` | CodeBuddy Code CLI session JSONL (~/.codebuddy/projects) |
| `qwen` | Qwen Work (千问办公) JSONL (~/.qwenworkcn/projects) or SQLite agents.db (%APPDATA%/QwenWorkCN/data) |
| `trae` | Trae Work state.vscdb (Trae/User/workspaceStorage or globalStorage) |
| `trae-cn` | Trae CN encrypted database.db (SQLCipher v4, `%APPDATA%/Trae CN/ModularData/ai-agent` or the TRAE SOLO CN twin; key via [trae-chat-exporter](https://github.com/0xnolanyu/trae-chat-exporter)) |
| `doubao` | Doubao Desktop chat IndexedDB (<User Data>/<profile>/IndexedDB/chrome_doubao-chat_0.indexeddb.leveldb) |
| `today` | Today / Today CN Desktop chat IndexedDB (%APPDATA%/Today CN/IndexedDB/http_today-desktop.localhost_0.indexeddb.leveldb) |
| `vibe` | Mistral Vibe CLI session directory (~/.vibe/logs/session) |
| `codearts` | CodeArts Desktop session directory (~/.codearts/kernel/sessions) |
| `continue` | Continue session JSON (~/.continue/sessions) |
| `copilot-vscode` | GitHub Copilot VS Code session JSON (<User>/workspaceStorage/<hash>/chatSessions) |
| `copilot-cli` | GitHub Copilot CLI session events.jsonl (~/.copilot/session-state/<id>) |
| `cline` | Cline session messages.json (~/.cline/data/sessions) |
| `goose` | Goose session db sessions.db (~/.local/share/goose/sessions) |
| `zed` | Zed agent thread db threads.db (<data_dir>/threads) |
| `crush` | Crush session db crush.db (<project>/.crush) |
| `dsh` | DSH V0-V3 session logs session[.vN].jsonl[.zstd] ($DSH_HOME/sessions) |
| `dsh4` | DSH V4+ session logs session.v4.jsonl[.zstd] ($DSH_HOME/sessions) |
| `cherrystudio` | Cherry Studio Claude-format JSONL (<app data>/CherryStudio/Data/Agents/.claude/projects) |
| `autoclaw` | AutoClaw (zwork) db runtime.sqlite (<app data>/AutoClaw*/accounts/<account>/runtime) |
`autoclaw` reads AutoClaw (Zhipu's zwork desktop app) `runtime.sqlite` databases under
| `officeace` | OfficeAce session journal (conversation-events under <install>/data or ~/.office-claw/runtime/data) |
| `local-jsonl` | Any local session file/dir — .jsonl/.jsonl.zstd/.json/.dshbundle.json; three-level auto-detect, parseFormat forces a parser |

`local-jsonl` is not a source of its own: it is the fallback entry for a file no source claimed.
It auto-detects `dsh` / `claude` / `codex` / `cursor` / `reasonix` / `pi` / `openclaw` / `joyclaw` / `jcode` / `hermes`
It auto-detects `dsh` / `claude` / `codex` / `cursor` / `reasonix` / `pi` / `openclaw` / `jcode` / `hermes`
/ `qoder` / `vibe` / `codearts` / `codebuddy` / `cherrystudio` / `officeace` / `copilot-vscode` / `copilot-cli` / `generic` (content marker > path hint >
parser trial) and `parseFormat` forces one parser when detection is wrong.

`doubao` reads the Chromium IndexedDB store of Doubao Desktop. Its conversation list is server-side,
so the local store only holds bodies for conversations the client has recently opened — sessions
without a locally cached body are not listed and cannot be imported (nothing is fabricated).

`today` reads the Chromium IndexedDB store of Today / Today CN Desktop (`%APPDATA%/Today CN/IndexedDB/http_today-desktop.localhost_0.indexeddb.leveldb`, an Electron app that auto-updates its runtime under `versions/` while keeping userData). Conversation titles and the session list live server-side, so a session's display title falls back to its first user prompt; older history pages the client has not cached (`hasMoreOlder`) are reported as `olderUncachedSegments` and not fabricated. Tool calls keep only their name and status (arguments/results are not cached locally), so missing inputs/outputs are counted (`missingToolInputs` / `missingToolOutputs`) and results are synthesized as empty placeholders closed by status. Attachments are server-side file references only — rendered as text placeholders and counted as `droppedAttachments`.

`opencowork` accepts either database file directly, or the `.open-cowork` / `.next-cowork` root (including
NextCoWork's `data/` subdirectory). It selects the legacy `content/sort_order` or next `parts/ordinal`
reader by schema, not by application version. Text, thinking, tool calls and results, titles, cwd and
source timestamps are preserved; NextCoWork `parent_session_id` sessions are excluded. Unknown or
malformed blocks count as `unknownEvents`, unpaired tool results as `orphanResults`. Image references
that need sidecar attachment files and native compaction checkpoints are outside the initial scope.

`cursor` uses the conversation id to look up an existing directory in Cursor's local
`User/globalStorage/state.vscdb` workspace registry, with `workspaceStorage/<id>/workspace.json`
as a folder fallback. Discovery caches successful reads for up to 30 seconds, invalidating on
DB/WAL fingerprint changes; imports always read fresh. Failed reads are not cached.
Malformed header/sidecar JSON and filesystem failures are counted in a diagnostic warning;
missing tables and locked databases remain silent optional probes. Missing or unreadable entries
fall back to the transcript's project slug; multi-root workspace files are not treated as
directories. Already-imported session headers are not changed.

Prefer discovery over guessing paths: the `scan_discover` tool lists what is importable under
each source's default roots (optionally filtered by `path` / `format` / `query`), and the Import
Sessions panel shows the same list. An import that names the wrong root fails with the expected
root in the message — nothing is written.

## Parameters

Every parameter is declared in the tool schema; this is what each one does.

### Shared

- `path` (required) — source transcript, database, session directory or data root. Shape per format (table above).
- `force` — import as a fresh copy (`import-<src>-<n>`) even when the source was already imported.
- `budget` — context budget in tokens for the three-layer crop. Default 550k; resolution order is parameter > env `DSH_IMPORT_CONTEXT_BUDGET` > the model's window. An explicit value (parameter or env) above the model-window ceiling (window − output cap − max(25% of window, 40k)) is clamped to that ceiling and echoed back as `budgetClampedFrom`: a budget larger than the window disables every protection at once — the whole history is written out, every recovered turn exceeds the model limit, and auto-compaction cannot run either. When the host cannot report the window, the value is used as-is.
- `storeImages` — default `true`: images in the source become host attachments (`ctx.attachments`) so they survive in DSH. `false` keeps `[image]` text placeholders only; env `DSH_IMPORT_STORE_IMAGES=0` does the same.
- `preview` — `true` dry-runs: zero writes, returns only the would-import list.
- `dryRun` — alias of `preview`.
- `sessionId` — target DSH session id for single-file imports; default `import-<source id>`.
- `recursive` — recurse into subdirectories in directory mode (default `true`).
- `expectedHash` — expected SHA-256 (lowercase hex) of the source; a mismatch fails loudly and writes nothing.
- `restamp` — `true` shifts imported timestamps to now, keeping relative gaps; default keeps source times.
- `workspaceMode` — workspace grouping: `auto` | `per-project` | `dedicated` (all imports into one workspace). A cwd whose last segment is a bare timestamp (the date-named working directory CodeArts Desktop / WorkBuddy Desktop create per session) counts as unusable rather than a project: `auto` sends it to the dedicated import workspace, `per-project` leaves it ungrouped — neither creates a date-named workspace.
- `workspaceDir` — workspace directory when `workspaceMode=dedicated`.
- `cwdRemap` — rewrite source cwd prefixes for cross-machine migration, e.g. `[{from:"D:/work",to:"/home/me/work"}]`. Longest prefix wins; applies to new imports only (already-imported sources are skipped — use `force` for a fresh copy).

### Source-specific

- `compacted` (claude, legacy alias) — importing the compaction summary is the default behavior now (native compaction checkpoints); the alias only exists for older callers.
- `branch` (chatgpt) — `main` (default) imports the main thread only; `all` writes one session per branch path.
- `sessionIds` (multi-session sources: chatgpt / opencode / opencowork / mimocode / kilocode / teleagent / zcode / trae / trae-cn / doubao / today / goose / zed / crush) — import only these source session ids.
- `fullHistory` (compaction-aware sources) — `true` imports the full history without native compaction checkpoints; default `false` respects compaction, so the model sees the summary checkpoint plus what follows.
- `includeToolUseResult` (claude) — also import the structured `toolUseResult` sidecar (edit diffs via `structuredPatch` / `bashEditDiff`, questions/answers, exit codes and other scalar metadata) as text appended to each tool result. Default `false`; it grows large transcripts noticeably, and the flag is part of the argument fingerprint (changing it requires `force`).
- `lineage` (hermes) — `tail` imports only lineage leaf sessions.
- `lineageMode` (reasonix) — `canonical` (default) collapses proven recovery ancestors; `physical` writes one session per JSONL.
- `parseFormat` (local-jsonl) — force a parser instead of auto-detecting; `generic` reads an interchange v1 document.

## Trae CN

`trae-cn` reads a Trae CN or TRAE SOLO CN `ModularData/ai-agent/database.db`.
Keep the adjacent `database.db-wal` with the database so the import can include committed
changes that have yet to be checkpointed.

For an encrypted database, provide the SQLCipher key through a `trae-keys.json` or `keys.json`
file next to the database, in `~/.config/trae-chat-exporter/`, or via `TRAE_CN_ENC_KEY` in the
plugin host environment, in that order. `TRAE_CN_HMAC_KEY` is optional. A missing key is
reported as `TRAE_CN_NO_KEY`.

## Re-import rules

Importing the same source twice is idempotent by design:

- **Source unchanged** → skipped without re-reading it (the registry keeps a content fingerprint).
- **Source grew, DSH session untouched** → the new turns are appended to the existing session.
- **Source grew, DSH session already chatted in** → a new copy is minted instead; the old session is recorded in `record.copies` and never appended to. Your own conversation is never rewritten.
- **`force: true`** → always a fresh copy.
- **Legacy session written by an older plugin version** (missing protected system head, or title references that were not remapped — the host refuses to reopen such logs) → a plain re-import repairs it automatically. The stored log is checked once: a pure mirror (nobody chatted in it) is rebuilt under the same id (`status: "replaced"`, `repaired: "legacy-shape"`); anything else gets a clean copy while the old session is kept in `record.copies`. A log that cannot be read back is never destroyed — it always gets the copy treatment. Healthy legacy logs receive a shape stamp, so later re-imports skip as usual.

Session logs are append-only: imports only `create` + `append`, never rewrite history in place.
The legacy repair above rebuilds from the source transcript (the same action as the panel's
"refresh imported"); it never touches a session you have continued in DSH.

## Codex compressed rollouts

Codex 0.167+ archives finished sessions as `rollout-*.jsonl.zst`; only the few in-progress
sessions stay plain `.jsonl`. The `codex` source discovers and imports both forms, decompressing
`.zst` before conversion. When a page exists in both forms discovery keeps the newer file, and a
rollout that later switches form keeps its existing import record — re-importing it reports
`already-imported` instead of creating a duplicate session.

## Copilot VS Code

`copilot-vscode` accepts a `workspaceStorage` root, a `chatSessions` directory, or a
single version 3 session JSON file. Default discovery covers Code, Code -
Insiders and VSCodium; set `COPILOT_VSCODE_STORAGE_DIR` for portable user data.
The title, source times, prose, reasoning and stored tool input/results are
preserved. The adjacent `workspace.json` supplies a single folder workspace.
VS Code does not save every tool's original parameters or output. Import
results report `missingToolInputs` and `missingToolOutputs`; unsupported result
blocks contribute to `droppedToolResultBlocks`.

## Copilot CLI

`copilot-cli` reads the per-session event stream at
`~/.copilot/session-state/<session-id>/events.jsonl`; the path accepts the
`session-state` root, a single session directory or one `events.jsonl` file.
Set `COPILOT_HOME` when the `.copilot` root was moved. The stream replays user
prompts, assistant prose and reasoning, and tool calls paired with their
execution results by `toolCallId`. `session.compaction_complete` becomes a
native DSH compaction checkpoint (earlier turns stay in the log as log-only);
`fullHistory: true` keeps the full surface instead. Titles have no explicit
source, so the first user prompt is used. The event format is not under an
upstream stability contract: unknown event types, dropped attachments and
unpaired tool events are counted (`metaMessages`, `unknownEvents`,
`droppedAttachments`, `unannouncedToolCalls`, `orphanResults`), while unreadable
lines and suspected secrets are reported (`skippedLines`, `secrets`) — none of
them fails the whole session.

## Cherry Studio

`cherrystudio` reads Claude-format JSONL transcripts stored under Cherry Studio's
app data (`.claude/projects/<workspace>/<sessionId>.jsonl`). Both streaming
snapshot forms are handled per request group (`requestId`, falling back to
`message.id`): incremental prefix snapshots keep the fullest snapshot, while
block-sharded replies (`apiBlockIndex` or distinct single-block shards for
thinking, text, and parallel tool calls) are bucketed per block, deduplicated
within each bucket, and merged back in block order so no prose or tool calls are
lost. Discarded duplicate snapshots are reported in `collapsedSnapshots` and
`collapsedChars`.

## OfficeAce

`officeace` reads OfficeAce's conversation journal: `<data root>/conversation-events/<sha256(threadId)>/thread.json`
plus one or more `<lo>-<hi>.json` event shards (a JSON array of `conversation.event` records). The data root is
`<install dir>/data` for a portable install, or `$OFFICE_CLAW_DATA_DIR/runtime/data` (default
`~/.office-claw/runtime/data`). Thread metadata (title, cwd, createdAt, preferredModel) is read from the sibling
`storage.sqlite` (`oc_kv_hash`, `office-claw:thread:<threadId>`); without it the title falls back to the first user
prompt. User prompts, streamed text/reasoning deltas, tool inputs and full tool results (the SQLite materialised
view truncates results at 221 chars) are reconstructed from the event log. Pass a thread directory, a shard file,
or the whole data root. The store has no compaction records, so it does not declare `fullHistory`.

## Related

- [USAGE.md](USAGE.md) — user documentation for the whole plugin (tools, panel, commands, settings).
- [INTERCHANGE.md](INTERCHANGE.md) — the interchange v1 document format.
- [architecture.md](architecture.md) — design decisions behind the import pipeline.
## AutoClaw
`<userData>/AutoClaw[-official|-oversea-official]/accounts/<account>/runtime` (plus the legacy
`<userData>/runtime` layout). `path` accepts a database file, its `runtime` directory, an account
directory or a userData root (in which case every account database is scanned, with per-account
failure isolation). Keep the `-wal` sidecar next to the database so uncheckpointed writes are
included. `sessionIds` selects individual sessions.
The `neutral_session_entries` table materializes each assistant message as separate `reasoning`,
`tool_call` and `answer` rows whose text duplicates the assistant body. The converter collapses
these redundant projections (`collapsedProjections` / `collapsedProjectionChars`) while preserving
prose, reasoning, tool calls paired with their results by `toolCallId`, token usage, timestamps and
aborted turn status. Host-injected `resource` context is skipped (`droppedInjected`), and file
attachments have no inline bytes so only their references are rendered as text
(`droppedAttachments`). `compaction` entries use `firstKeptEntryId` as the kept-window boundary and
become native DSH compaction checkpoints unless `fullHistory: true`.
