# Usage Reference

> Full per-tool / per-command usage moved out of the README. See the README "Usage" section for a quick start.

## 🛠 Usage

> **First-migration step flow** (aligned with the [dsh-movein first-migration guide](https://github.com/sjh9714/dsh-movein/blob/main/docs/first-migration.zh.md), Chinese; that tool handles config, this plugin handles conversation history - use either standalone as needed):
> ① **Preview** - `scan_discover()` or the sidebar panel to inspect importable sessions and status badges; or pass `preview: true` to `import_chat` for a zero-side-effect dry run.
> ② **Import** - drop `preview` and import for real; verify the per-session `status` by source / workspace (duplicate-import behavior under "Incremental re-import" below).
> ③ **Health check & retract** - `doctor()` read-only check; `retract_import` to remove the registry record, or the panel History tab to delete plugin-created sessions (with confirmation).

> **Note:** imports persist to disk immediately. When the target generation equals the host's native generation (the panel's default), the new sessions appear in the session list immediately with no refresh; only an explicitly chosen non-native generation (e.g. producing a V3 log on a V4 host) is not the host's current in-memory shape and appears after a page refresh.

### For third-party plugins

The plugin also registers an optional `chatImport` host service. Third-party plugins can call
`scanDiscover()`, `importPath()`, `importAll()`, and `resumeSummary()` to reuse the same
discovery, parsing, idempotency, compaction, batch-import, and handoff-summary pipelines as
the built-in tools and commands. `importPath()` has the same result shape as `import_chat`:
single-session imports include `sessionId`, while batch imports include `results`. Callers
should degrade gracefully when the service is absent.

```js
const service = ctx.get('chatImport')
const found = await service.scanDiscover({ format: 'codex', query: 'fix' })
const selected = found.sessions[0]
const imported = await service.importPath({
  format: selected.format,
  path: selected.sourcePath,
  sessionIds: [selected.sessionId],
})
const handoff = await service.resumeSummary({
  format: selected.format,
  path: selected.sourcePath,
  sessionId: selected.sessionId,
})
```

`importAll()` accepts the same filters as `scanDiscover()` and returns batch counts,
per-session results, and scan warnings. `resumeSummary()` currently supports Claude Code and
Codex; it creates a handoff summary for injection into the current session and does not create
or open a new DSH session. The caller opens an imported session with the returned `sessionId`.

**Import — a single file or a directory.** One tool covers every source: `import_chat` takes a `format` and a `path`; directories are scanned recursively and each file / conversation becomes its own session:

```
import_chat({ format: "claude", path: "C:\Users\<you>\.claude\projects\<slug>\<sessionId>.jsonl" })
import_chat({ format: "codex", path: "C:\Users\<you>\.codex\sessions\2026\05\18\rollout-2026-05-18T21-14-16-xxxx.jsonl" })
import_chat({ format: "chatgpt", path: "C:\Users\<you>\Downloads\chatgpt-export\conversations.json" })
import_chat({ format: "opencode", path: "C:\Users\<you>\.local\share\opencode\opencode.db" })
import_chat({ format: "kilocode", path: "C:\Users\<you>\.local\share\kilo\kilo.db" })
import_chat({ format: "teleagent", path: "C:\Users\<you>\.local\share\TeleAgent\users\<account>\teleagent.db" })
import_chat({ format: "trae", path: "C:\Users\<you>\AppData\Roaming\Trae\User\workspaceStorage" })
import_chat({ format: "doubao", path: "C:\Users\<you>\AppData\Local\Doubao\User Data" })
import_chat({ format: "today", path: "C:\Users\<you>\AppData\Roaming\Today CN\IndexedDB" })
import_chat({ format: "vibe", path: "C:\Users\<you>\.vibe\logs\session" })
import_chat({ format: "codearts", path: "C:\Users\<you>\.codearts\kernel\sessions" })
import_chat({ format: "copilot-vscode", path: "C:\Users\<you>\AppData\Roaming\Code\User\workspaceStorage" })
import_chat({ format: "copilot-cli", path: "C:\Users\<you>\.copilot\session-state" })
import_chat({ format: "local-jsonl", path: "D:\downloads\session.jsonl" })
```

`format: "local-jsonl"` accepts local session files (or a JSONL directory): it auto-detects `dsh` / `claude` / `codex` / `cursor` / `reasonix` / `pi` / `openclaw` / `jcode` / `hermes` / `qoder` / `vibe` / `codearts` / `codebuddy` / `generic` / `copilot-vscode` / `copilot-cli`, and the `parseFormat` parameter forces one parser when detection is wrong:

```
import_chat({ format: "local-jsonl", path: "D:\downloads\session.jsonl" })
import_chat({ format: "local-jsonl", path: "D:\downloads\unknown.jsonl", parseFormat: "claude" })
```

`format: "chatgpt"` / `"opencode"` / `"kilocode"` / `"teleagent"` / `"trae"` / `"zcode"` / `"hermes"` (and the other one-database sources) always return a batch result — one file / database holds all conversations, so each conversation becomes its own session in a single call. opencode's `format` recognises its **two storage generations** and dispatches automatically: V1 (`session`/`message`/`part`) and V2 (opencode 2.x's `session_v2`/`session_message`) — both share the same `opencode.db`, where the V1 tables are only the V1→V2 migration source and survive it. Only the matched generation is read, so a session is never imported twice; a database with neither generation fails loudly instead of looking like "no sessions". `format: "teleagent"` also accepts the `users/` multi-account directory (it enumerates `<account>/teleagent.db` per account) or the `TeleAgent/` data root directly. `format: "trae"` accepts a Trae `User` root, `workspaceStorage`, `globalStorage`, or a direct `state.vscdb` path. `format: "doubao"` accepts Doubao's `User Data` root, a profile directory, an `IndexedDB` directory, or a specific `chrome_doubao-chat_0.indexeddb.leveldb` database directory. `format: "today"` accepts Today / Today CN Desktop's data root (`%APPDATA%/Today CN`), its `IndexedDB` directory, or a specific `http_today-desktop.localhost_0.indexeddb.leveldb` database directory.

Doubao keeps its conversation list server-side and caches bodies locally only for **recently opened** chats, so it lists and imports only conversations that actually have a locally cached body. Conversations without a cached body are neither listed nor importable (no shell session is fabricated from a title). When nothing is readable the import fails loudly with the database path and the count of undecodable records.

Today (Today CN Desktop) has the same server-side boundary: conversation titles live server-side, so imported sessions are titled from their first user prompt, and older history pages the client never cached are reported per session as `olderUncachedSegments`. Tool calls cache only name and status (no arguments, no result bodies): missing inputs/outputs are counted (`missingToolInputs` / `missingToolOutputs`) and each call is closed with a synthesized empty result. File attachments are server-side references — kept as a one-line text placeholder and counted as `droppedAttachments`.

`format: "copilot-vscode"` imports VS Code Copilot version 3 `chatSessions/*.json`:
pass a `workspaceStorage` root, a `chatSessions` directory or a single JSON file.
The panel discovers Code, Code - Insiders and VSCodium storage on Windows, macOS
and Linux. `COPILOT_VSCODE_STORAGE_DIR` selects a portable storage root.
Saved titles, source times, reasoning and tools are preserved. Tool parameters
and results that VS Code did not save are counted as `missingToolInputs` and
`missingToolOutputs`. See [IMPORT-GUIDE.md](IMPORT-GUIDE.md#copilot-vs-code).

`format: "copilot-cli"` imports Copilot CLI session event streams
(`~/.copilot/session-state/<id>/events.jsonl`): pass the `session-state` root,
a session directory or a single `events.jsonl` file. `COPILOT_HOME` selects a
moved `.copilot` root. Prompts, replies, reasoning and tool executions are
replayed in order; source-side compactions become native DSH compaction
checkpoints unless `fullHistory: true`. See
[IMPORT-GUIDE.md](IMPORT-GUIDE.md#copilot-cli).

<details>
<summary><b>Import parameters & behaviors</b></summary>

- `preview: true` (alias `dryRun: true`) — run the import **read-only**: resolve, read and convert exactly like a real import, but persist nothing (zero side effects). Drop the flag and call again to actually import.
- **Kimi Code host injections no longer masquerade as user prompts, and parallel tool results keep their source order** — a new Kimi Code `context.append_message` carries `message.origin`: real input is `kind:"user"`, while date / permission / AGENTS.md / todo reminders, background-task completion notices and subagent events are `injection` / `task` / `system_trigger`. The converter used to open a user turn for every `role:"user"` record, so those tool notices and reminders showed up as user bubbles after import. They are now imported as `source.kind:"plugin"` context injections: the UI collapses them, their text and order are unchanged, and they do not count as messages or become the title fallback. Consecutive identical injections stay separate messages, and parallel tool results in one step are emitted in the source's completion order instead of being reordered to the call declaration order. Apart from DSH's own system head and environment-change notice, the imported history's message sequence matches the source transcript, and budget trimming keeps the opening anchor, so later requests do not get an additionally rewritten cache prefix because of the import.
- **Images become host attachments** — images in the source no longer collapse to `[image]` text placeholders: the converter keeps the bytes in the intermediate structure, and before writing, the host attachment service (`ctx.attachments`) stores them as immutable objects while the session log keeps only an `attachmentId` reference (**base64 never reaches the log**). The result reports `images: <N>` (blocks stored as attachments) and `imagesDegraded: <M>` (blocks that had no bytes and stayed `[image]` placeholders: no attachment service on the host, unsupported media type (PNG/JPEG/WebP/GIF only), more than 500 images in one session, a source that only ships a reference such as Kimi's `blobref:`, or **a V3-generation target**). The export direction is symmetric: `export_chat({ format: "claude" })` / `export_chat({ format: "codex" })` read the bytes back into the target format and count `attachment-skipped` in `degradations` when they cannot. `storeImages: false` (or `DSH_IMPORT_STORE_IMAGES=0`) keeps placeholders only and writes nothing to the attachment store — images are the one import surface that can visibly grow host storage. **Deleting or retracting an imported session does not reclaim those image bytes**: the attachment service has no delete/GC API yet, so the objects stay in the store.
- **Durations and token usage import faithfully** — per-record timestamps in the source become session event times, so host statistics fold real per-step model time and tool time (model time = step start → assistant message, tool time = call → result; sessions whose source has no per-record timestamps simply show 0, nothing is fabricated). Provider-reported token usage (Claude Code's `message.usage`, opencode / kilocode / mimocode's `message.data.tokens`, Reasonix v2 row-level `usage`) is written to `assistant/message.data.usage` for the host token meter; a record whose input/output is not a non-negative integer is dropped whole so statistics are never poisoned. Per-source support is the `timestamps` / `usage` columns of the capability matrix in [INTERCHANGE.md](INTERCHANGE.md). **Time-to-first-token and output speed cannot be imported from any source**: external transcripts only store completed messages, never stream-chunk times (`stream` stays `[]`). The opencode export direction is symmetric: events carrying usage fill `tokens` with real numbers, otherwise 0 is written and counted as `usage-unknown`.
- `force: true` — create a **fresh full copy** under a new id (`import-<sessionId>-<n>`) even when the source was already imported; the old session is never modified (the full re-import policy is under "Re-importing the same source" below).
- `sessionId` (optional) — override the target DSH session id (default `import-<source sessionId>`).
- `import_chat({ format: 'chatgpt', branch: 'all' })` — restore **every root→leaf branch** of the conversation DAG as its own session (the main thread stays the last-child chain; branch sessions carry a suffixed source id and a branch-marked title). Tool messages in the export are restored as real `tool/call` + `tool/result` (structured JSON arguments, FIFO pairing) instead of plain text.
- **Context compaction → native DSH compaction events** — a source tool's compaction (Claude Code's `compact_boundary` / `isCompactSummary` user record and legacy `summary` records, Codex's `compacted` envelopes, Pi's `compaction` entries, opencode's `compaction` parts plus summary message (V2: the `compaction` row, checkpoint body = `summary` + `recent`), Kimi's `context.apply_compaction`, Zed's `Compaction` message, Crush's `is_summary_message`, Continue's `conversationSummary`, zcode's `compaction` part with `compactBoundary`, Cline's `<id>.compaction.json` sidecar, Grok Build's `compaction_meta` hand-off summary, Mistral Vibe's `context_boundary = "compaction"`) is imported as a **native DSH compaction checkpoint**: the log keeps the **full history** (replayable, exportable) while one native `compaction/start → compaction/summary → checkpoint user/message → compaction/end` transaction is emitted per boundary. The model therefore sees "summary checkpoint + everything after the boundary", matching the source tool's real post-compaction context; the compacted-away conversation never reaches the model and is never eaten by budget trimming (shadowed turns are not counted, not cropped, not dropped). Several compactions produce several chained checkpoints. The result carries `compacted: true` and `compactions: <N>` (checkpoint count). **Re-importing a DSH session preserves the compaction transactions in its log** (`import_chat({ format: 'dsh' | 'dsh4' })` round-trips without losing checkpoints, normalizing the V3/V4 `plugin:compact` producer marker in both directions). When there is nothing shadowable before the boundary, or the source carries only a marker without summary text (Kimi's legacy wire), no checkpoint can be emitted — the summary falls back to its previous form (a reasoning block / visible text) or the case keeps the old window slice, and `compactionSummaryMissing: true` reports it explicitly instead of inventing summary text. `fullHistory: true` emits no checkpoints (the model sees everything); that flag is part of the args fingerprint, so changing it requires a re-import. oh-my-pi's `reset_boundary` (a `/clear` marker carrying no summary payload) follows the same rule as Kimi's summary-less wire: content before the last clear point does not enter the log and the result reports `resetBoundaries: <N>`, while `fullHistory: true` keeps everything.
- `import_chat({ format: 'claude', compacted: true })` — legacy flag kept as a compatible alias: Claude compaction is imported as native checkpoints **by default** as of this version, so the flag is no longer needed.
- `import_chat({ format: 'claude', includeToolUseResult: true })` — additionally imports Claude's **structured tool result sidecar** (`toolUseResult`): edit patches (`structuredPatch` / `bashEditDiff`) become diff text, interactive questions/answers become Q&A pairs, and the remaining scalars (exit codes, durations, persisted output paths, …) become one compact JSON line — all appended after that tool result. Off by default (importing all of it grows the log noticeably); the flag is part of the argument fingerprint, so changing it requires `force`. The result reports `toolUseResultsMerged`, and whole-file snapshots (`originalFile`) plus anything already present in the visible body are never duplicated.
- `import_chat({ format: 'codex', fullHistory: true })` — Codex compaction is imported as native checkpoints by default (the `compacted` envelope's hand-off summary becomes the checkpoint; the turn straddling the boundary is split into a log-only part and a visible part). `fullHistory: true` imports everything without checkpoints. Codex subagent rollouts are never standalone sessions and are always skipped with a reason.
- **Codex compressed rollouts** — Codex 0.167+ stores finished sessions as `rollout-*.jsonl.zst`; only the few in-progress sessions stay plain `.jsonl`. The `codex` source discovers and imports both forms, decompressing `.zst` before conversion. When a page exists in both forms the newer file wins, and a rollout that later switches form keeps its existing import record, so archival never duplicates a session.
- **Codex Desktop "import an external agent session" rollouts: flattened tool calls are restored as real tool messages** — when Codex Desktop's session import writes a foreign agent transcript (in practice Claude Code) into a rollout, the tool calls carry **no** `function_call` records: they are flattened into text envelopes inside assistant body text (`[external_agent_tool_call: Bash]…[/external_agent_tool_call]`, `[external_agent_tool_result]…[/external_agent_tool_result]`, sometimes mixed with prose in the same text block). Such rollouts previously imported as pure prose (a `#` comment line inside a python command rendered as a giant markdown heading; an Edit was indistinguishable from chatter). The converter now splits them by segment and restores `tool/call` + `tool/result` (results pair FIFO by order of appearance; the `: error` marker becomes `isError`). **Restoration invents nothing**: payload keys and content are copied from the envelope — Codex itself renamed `file_path` to `file` and **dropped** the Edit / Write bodies (only the file path survives), and the plugin does not fabricate them. The result reports `externalAgent: { calls, results, orphanResults, malformed }`; `orphanResults` (results with no call, kept verbatim as text) and `malformed` (unclosed envelope / unrecognised payload) are degradations. For an Edit's `old_string` / `new_string`, import the **original Claude Code transcript**, not this derived rollout.
- `import_chat({ format: 'hermes', lineage: 'tail' })` — import only **leaf chain tails** (sessions that are not any other session's parent); compaction-fork parent sessions are skipped and annotated.
- `import_chat({ format: 'reasonix', path: '<sessions directory>' })` — directory imports default to `lineageMode: 'canonical'`. A recovery ancestor is collapsed only when modern sidecar metadata places both files in the same logical topic, an unambiguous `parent_id` chain proves ancestry, and its complete semantic message sequence is a proper prefix of a longer descendant. Malformed inputs, WAL-backed checkpoints, exact duplicates, missing lineage links, and divergent leaves are retained. This does not choose one active leaf from Reasonix's catalog; genuine branches remain separate. Use `lineageMode: 'physical'` for one session per JSONL.
- **Archive / delete / workspace-removal → auto-ignored (no re-import)** — Archiving a session writes an ignore tombstone; unarchiving clears it. Retract/purge writes a **permanent** tombstone, so rescans and `/import-all` skip that source. DSH's archive still keeps the session and its id, but an ignored source is no longer treated as re-importable. Removing a workspace ignores the imported sessions it held at that moment and records a workspace ignore — a **new session** in that workspace, or unarchiving one of its sessions, restores the workspace (earlier tombstones stay). Inspect and lift with `/import-ignore` and `/import-ignore remove <sessionId|sourcePath|all>`; `force: true` imports once despite a tombstone without clearing it. An import stopped by a tombstone is reported as its own `ignored` outcome: the panel and `import_chat` name the tombstone reason (`archived` / `retracted` / `workspace-deleted`) instead of folding it into the skip count, and the panel offers **Import anyway** (a one-shot `force`) next to it.
- **Re-importing the same source** — imported history is never rewritten. Three cases, by whether the DSH session is still exactly what the import wrote:
  - the file is unchanged → skipped (`already-imported`) without re-reading;
  - the file grew **and** you have not chatted in the DSH session → only its **new turns** are appended (`appended`);
  - the file grew **but** you did chat in that DSH session → a **new copy** is created (`reimported.reason: 'continued-in-dsh'`) instead of appending into your conversation; both sessions are kept. Truncated files are reported and skipped (`sourceShrunk` / `storedShrunk`), and records written before the baseline existed get one conservative copy (`reason: 'baseline-missing'`). `force: true` always makes a fresh full copy under a new id.
  - Doubao and Today cache only a recent window of each conversation locally, so their turns are compared by time instead of count: only turns newer than the last imported one are appended, and turns already evicted from the cache stay in the DSH session. If older turns show up (you scrolled up in the app), they cannot be inserted; the result reports `olderTurnsSkipped`, and `force: true` gives you a complete copy.
  - When the cache rewrites a turn that was already imported (Today) — a reply settling from `in_progress` to `completed`, or a same-id body edit — the result is `already-imported` with `changedInPlace: true` and nothing is written: the log is append-only and replaying the turn would duplicate the question (use explicit `replace: true` / `force: true` to rebuild from the latest source). A change to the sync timestamp alone is skipped as unchanged; new messages arriving inside an already imported turn append only the new part (no empty prompt turn, no extra turn count); a new turn at the end is appended normally. A session you already chatted in gets the copy treatment above instead.

```
import_chat({ format: "claude", path: "C:\Users\<you>\.claude\projects\<slug>\<sessionId>.jsonl" })
// unchanged → "already-imported" · grew + untouched → "appended" (new turns only)
// grew + you chatted in DSH → new copy, old session untouched
```

</details>

Every import result reports its `status` and any anomalies — malformed lines, suspected secrets, per-source drops — nothing is silently swallowed.

Hermes default discovery scans both `%LOCALAPPDATA%\hermes` and `~/.hermes` on Windows (`~/AppData/Local/hermes` when `LOCALAPPDATA` is unset). macOS and Linux use `~/.hermes`. Each root reads `state.db` first and falls back to JSONL when the database is unavailable. Use an explicit `path` for other locations.

### import_agents — convert pi/opencode/Claude/Codex agents, prompts, skills & config into DSH skills

`import_agents` converts custom agents, mode prompts, skills, instructions and config references from **pi** (`~/.pi/agent/{agents,prompts}/*.md`), **opencode** (`~/.config/opencode/{agents,skill}/*.md`), **Claude** (`~/.claude/memory/<group>/*.md`, `~/.claude/skills/<skill>/SKILL.md`, or an explicit project-root `CLAUDE.md` via `claudeProjectRoot`) and **Codex** (`~/.codex/skills/<skill>/SKILL.md`, `~/.codex/instructions.md`, `~/.codex/AGENTS.md`, `~/.codex/config.toml`) into **persistent DSH skill assets** — `$DSH_AGENTS_HOME/skills/<name>/SKILL.md` (`$DSH_AGENTS_HOME` defaults to `~/.agents`), so they become discoverable skills in any session. This complements the runtime-only Claude bridge (`context-bridge`, off by default): that one injects Claude memory/CLAUDE.md/skills transiently; this one persists them (plus pi/opencode/Codex assets).

By default it **dry-runs** (returns the write/complete/skip plan with zero side effects); pass `apply: true` to actually write:

```
import_agents()                    // dry-run: plan only
import_agents({ apply: true })     // write $DSH_AGENTS_HOME/skills/<name>/SKILL.md
import_agents({ codexRoot: "~/.codex", apply: true })  // include Codex assets explicitly
```

Semantics: same-name conflicts across sources get a `-<source>` suffix (e.g. `-pi` / `-opencode` / `-codex`); identical content is skipped (idempotent); sources already carrying `kind: dsh`/`kind: skill` frontmatter are not re-imported; a bundle directory that lacks `SKILL.md` is completed in place (preserving existing `scripts/` etc.); nested YAML (e.g. `permission:`) is preserved.

Scope note: `import_agents` is a lightweight asset mover only - it does not cover hooks, permission rules or settings; for full config migration see [dsh-movein](https://github.com/sjh9714/dsh-movein) (complementary to this plugin; the combined flow is not jointly validated).

### scan_discover — read-only session discovery

`scan_discover` scans the known data roots of every supported format (including Cline's modern sessions and legacy VS Code globalStorage tasks, the Reasonix desktop app and Claude-3p roots on Windows) and returns a structured session index (title, project, cwd, path, import status, and git branch/dirty when the source directory is a git repo) so you can preview before a batch import. Targets that fail to scan (permission denied, corrupt database, reader error) never take the list down: the result carries `warnings: [{ format, target, error }]` naming each failed target (empty array = everything scanned), and the panel surfaces the same names above the session list. Set `CLINE_LEGACY_GLOBAL_STORAGE_DIR` when VS Code uses a non-standard globalStorage location, and `GROK_HOME` to override Grok Build's default `~/.grok` root. Zero side effects:

DSH sessions (`dsh` / `dsh4`) whose log exceeds 256KB compressed are never decompressed in full: their title, workspace and creation time come from the host's session header plus its persisted projection cache — the same title the host sidebar shows. A title the source log itself yields (including a rename) always wins; when the host does not mount the projection cache, or the session has no cache row, the entry is still listed with an empty title.

```
scan_discover()
scan_discover({ path: "~/.codex/sessions", format: "codex", query: "import" })
```

### list_imported_sessions & retract_import — identify & retract

`list_imported_sessions()` enumerates every DSH session this plugin has imported; `retract_import({ sessionId })` (or `sourcePath`) removes its registry record and returns manual-deletion guidance. **Identification and guided manual deletion only — nothing is ever deleted**:

```
list_imported_sessions()
retract_import({ sessionId: "import-019f5f27-…" })
```

> **Ghost sessions after retract ** — the DSH host has no delete/forget API: after `retract_import` and manual artifact deletion, the session id may still occupy the host's in-memory index (it stays visible in the session list until dsh restarts, and re-importing the same source used to fail with `session "…" already exists in this backend`). This is now self-healed: re-import detects the stale entry (still listed but log unreadable, or `create` rejecting the id) and **automatically mints a suffixed new session id** (`import-<id>-1`) with a clear `staleGhost: { previous, current }` report instead of failing; `retract_import`'s `manualDelete` guidance also notes that the ghost only fully disappears after a dsh restart.

### export_chat — DSH → Claude / Codex / Kimi / opencode (matrix export)

`export_chat({ format: "claude", sessionId })` serializes an existing DSH session (imported or native) into a Claude Code JSONL transcript, ready for `--resume`. It is written to `<outputDir>/<slug>/<uuid>.jsonl` (default `~/.claude/projects`), with a fresh UUID v4 file name — an existing file is never overwritten. `format: "codex"` / `format: "kimi"` write Codex rollout JSONL / Kimi `wire.jsonl`; `format: "opencode"` writes the JSON document that `opencode import <file>` accepts (session info + messages + parts, ids prefixed `ses` / `msg` / `prt` as opencode's decoder requires). Those three default to `~/.dsh/exports`, or `path: …` to pick a target — completing the DSH↔Claude↔Codex↔Kimi↔opencode matrix (the import edges already exist). Every export lists its **lossy items** in a `degradations` field (orphan tool results, skipped injections, skipped attachments, and for opencode the `usage-unknown` item: opencode requires `cost`/`tokens` while DSH session logs carry no usage counters, so zeros are written and reported) — nothing is silently dropped:

```
export_chat({ format: "claude", sessionId: "import-019f5f27-…" })
export_chat({ format: "codex", sessionId: "…", dryRun: true })
export_chat({ format: "kimi", sessionId: "…", outputDir: "D:\backup\kimi" })
export_chat({ format: "opencode", sessionId: "…" })   // → ~/.dsh/exports/<id>.opencode.json, then: opencode import <file>
```

### export_bundle / restore_bundle — portable interchange bundle

`export_bundle({ sessionId })` writes a **`.dshbundle.json`** — an event-level lossless interchange bundle (protocol: [docs/INTERCHANGE.md](INTERCHANGE.md)) with double SHA-256 fingerprints (session-level + file-level) and machine-independent landing info (`originalCwd` + `landingHint`). `restore_bundle({ path })` verifies the fingerprints (corruption is reported loudly, never restored silently), then imports the session through the same idempotent state machine — repeat restores skip, `force: true` makes a copy, directory mode restores every `.dshbundle.json`:

```
export_bundle({ sessionId: "import-019f5f27-…" })                    // → ~/.dsh/exports/<id>.dshbundle.json
restore_bundle({ path: "D:\backup\sess.dshbundle.json" })            // machine A → machine B
restore_bundle({ path: "D:\backup\bundle-dir", preview: true })      // dry-run
```

**Cross-machine:** export on machine A, copy the bundle, restore on machine B. When the original `cwd` does not exist there, the session falls back to the bundle file's directory (bundle-file directory grouping) and the result reports `cwdAvailable: false` / `groupedTo` / `restoreNote` — never silent.

### verify_session — read-only structural audit

`verify_session({ sessionId })` runs a read-only structural check on any DSH session: seq continuity, event-type whitelist, `surfaceOp` on surface events, `sourceEventSeqs` pointing at real `tool/call`s, turn/step balance, tool-call↔result pairing, and the block order inside a single assistant message. That last one is the shape that only breaks at projection time: a `text` or `reasoning` block sitting after a `tool-call` looks fine when you browse the history, but the host flattens the content blocks into provider messages, so `tool_use` and its `tool_result` end up separated by that body — the first new message you send in such a session is rejected with `400 INVALID_REQUEST`. It is reported as `text-after-tool-call`, and because the log is append-only, a `force: true` re-import is the fix (the writer lays the body out ahead of the tool call). Problems are located one-by-one (kind + seq + message), and per-kind `repairHints` tell you what to do (re-import with `force`, close a half-open turn, or accept a mid-transcript source boundary):

```
verify_session({ sessionId: "import-019f5f27-…" })
```

> An imported log starts with an **empty `system/message` head** — right after the first `step/start`, before any other surface event. The host's v3→v4 migration requires the first surface event to be a `system/message` (the *protected head*); without it, the host's own system message on the next turn makes the migrator refuse the whole log (`system/message requires a protected first surface head`), and sessions seeded from it fail the same way. The environment-change note is injected after the first `step/start` (`turn/start → step/start → head → note → the turn's prompt`); a legacy log that puts a surface event before the first step is refused by the host's v2→v3 migration (`surface before first step cannot acquire a system head`). `verify_session` names both shapes — `system-head-missing` and `surface-before-first-step` — and a `force: true` re-import rewrites them; the head must be the first surface event, so an existing log cannot be repaired in place.

### doctor — read-only migration health check

`doctor()` runs a read-only health check after migration: imports registry readability, whether every imported session still exists in `sessionPersistence`, whether `import_agents` skills were persisted, whether `workspaceRegistry` is available, and whether the sessions tree holds stray `import-*` directories the host can no longer read back (they still occupy a session id, so re-import can only create a suffixed copy). It never writes, imports, syncs, or deletes anything:

```
doctor()
```

It returns `{ ok, checks, issues, totals }` — useful after a large batch import or before/after moving DSH data between machines.

### standalone CLI — export-md / doctor

The npm package also ships a small standalone CLI (no DSH host required):

```
npx dsh-chat-import export-md ~/.dsh/sessions/<workspace>/<session>/session.jsonl
npx dsh-chat-import export-md <session-dir> --out session.md
npx dsh-chat-import doctor
```

`export-md` renders a DSH session log as readable Markdown (session header, title, user/assistant text, thinking, tool calls and results). The sessions root follows the host's `DSH_HOME` (`%APPDATA%\dsh-desktop\harness` for the desktop app; `~/.dsh` when unset, e.g. the standalone CLI). `doctor` reads `$DSH_HOME/dsh-chat-import/imports.json` and the local `sessions` tree for a lightweight health summary.

### import_mcp — MCP mirror plan

`import_mcp` reads MCP servers from **Claude** (`~/.claude.json` / `.mcp.json`) and **Codex** (`~/.codex/config.toml`) and generates a reviewable **DSH MCP client YAML snippet**. By default it dry-runs; `apply: true` writes the snippet to `$DSH_HOME/dsh-chat-import/mcp-mirror.cordis.yml` (or `outPath`) — it never edits your profile automatically:

```
import_mcp()                                  // dry-run: list servers + YAML snippet
import_mcp({ apply: true })                   // write generated snippet
```

### import_settings — settings/config translation suggestions

`import_settings` reads **Claude `~/.claude/settings.json`** and **Codex `~/.codex/config.toml`** and returns migration suggestions for DSH: model binding, permission rules, hooks, environment variables, and model provider. It is read-only and never applies anything:

```
import_settings()                             // list suggestions
```

### Browser panel — discover & import from the sidebar

The dsh web UI opens the import window from one entry in the left sidebar: the **导入会话** footer button, styled to match the sidebar's **设置** entry and carrying the plugin logo as its icon (a `sidebar.footer.action` slot entry sitting in the same footer row as whatever else registers there. When a same-slot entry is a full-width one — a plugin badge, a cost card — the row switches to wrapping so each entry takes a full-width row of its own; when only narrower entries compete for the row and the label no longer fits, the button shrinks to a 36×36 icon button with the label kept in its tooltip / `aria-label`. It is never truncated or overlapped either way). The plugin requires **dsh ≥ 0.1.5-rc.1** (raised in `peerDependencies`): the window **docks into the official right sidebar** — the plugin registers an **导入会话** tab type there (a guide page capsule with icon / title / one-line description), and the footer button opens the same tab (`sidebarRight.openTab('chat-import')`), so the conversation stays visible in the middle. There is no fallback chain: older harnesses (no official right sidebar) are no longer supported on the client. The window lists discovered sessions **grouped by workspace folder** (each source's `cwd`/project when available, otherwise an "(未分组)" bucket), with a source filter — "全部来源" scans every format's default data root, a single source restricts the view — and each row shows the source tool mark, its title and a relative timestamp, plus three row tools once you hover or keyboard-focus it (see "Session rows" below; context tokens / branch / import status live in the hover tooltip). **Clicking anywhere on the row toggles selection** (Enter / Space once the row has keyboard focus); the leading mark only names the source and shows selection state (a tinted overlay plus a check when selected), so you no longer have to aim at a 22px square. The per-row buttons (import, preview, hide, delete) are the one exception: each runs its own action without also toggling the row. They stay hidden until you hover (or keyboard-focus) the row, where they replace the timestamp. A search box filters by title / workspace / path, and the list is **paginated** (500 / 2000 / **All** rows per page, 500 by default; only the rows inside the viewport are mounted, so the tier size costs nothing, and "All" simply drops pagination), with selections kept across pages for bulk operations. Scan progress and pagination share one status line under the list: it reports the running count while scanning and the page/total once done. with selections kept across pages for bulk operations.

Each row supports **single import**, and the checkboxes enable **multi-select import** ("导入所选 (N)"): the panel calls the same host import pipeline as the `import_*` tools, so the re-import policy (skip when unchanged / append when untouched / new copy when you already chatted in the DSH session) / `force` / context-budget semantics are identical, and the list refreshes with the new statuses after importing. A multi-session source (e.g. `conversations.json`, an opencode/zcode/hermes DB) is imported whole — opencode/zcode restrict to the selected `sessionId`s.

The top row reads **From <source> Import to <target>**: the left dropdown picks the source, the right one picks where the conversation lands (brand marks appear inside the popover only — the trigger is plain text; source rows draw that tool's official lockup, mark plus wordmark, from @lobehub/icons, and sources without one fall back to the white-card mark plus text). The search box filters by title / workspace / path, and the toolbar ends with **two filter controls** — **Filter: path** (workspace directory, with a searchable dropdown whose rows carry the absolute path) and **Filter: time** (24 hours / 7 days / 30 days / any time; a four-item menu with no search box). Both stay textual and simply wrap on a narrow panel; the selected count shows only on the primary button ("Import selected (N)"). Under the list, one status bar carries the scan progress and the paging controls: prev/next are bare icons, the page number is a "Page x / y" control that opens a **page grid** above the bar for one-click jumps, and the whole group is hidden when there is only one page (fewer rows than the tier — 500 by default); below 500 rows the per-page selector is hidden too, leaving just the total. The right-hand selector offers 500 / 2000 / All per page.

| Choice | What happens |
| --- | --- |
| **DSH (V3 session format)** | Creates a resumable DSH session whose log is written as a **V3 generation** (`session.v3.jsonl.zstd`): the header's `version` and the event shape are produced together, so a V4 host genuinely writes a V3 log. |
| **DSH (V4 session format)** | Same, written as a **V4 generation**. The **default follows the detected host version** (a V4 host selects this one). |
| Claude Code | The transcript is converted and written into `~/.claude/projects/<slug>/<uuid>.jsonl`; Claude Code reads that directory directly (`claude --resume`). |
| Codex / Kimi Code | Written as a Codex rollout JSONL / Kimi `wire.jsonl` under `~/.dsh/exports/` for you to move into that tool's sessions directory. |
| opencode | Written as opencode JSON under `~/.dsh/exports/`, to be imported with `opencode import <file>`. |

When **both the source and the target are DSH and the generations differ** (V3 ↔ V4), the bottom bar grows a second primary button — **"Import selected and archive old sessions (N)"**: the selected sessions are imported in the target generation, and each matching **source session** is archived in the host once its import succeeded (the finishing touch of a migration). Archiving is an irreversible hide (the host exposes no unarchive API), so **only entries whose import succeeded are archived** — skipped / failed ones stay exactly as they were, and the panel names the count ("N old session(s) left unarchived").

Non-DSH targets **transfer instead of importing**: the plugin runs the source through the same converters, serializes the result into the target's own format (the same serializers `export_chat` uses), and writes it with `createIfAbsent` (never overwriting). The intermediate DSH session created for that conversion is **retracted right after the export succeeds**, so no copy is left behind in DSH; a session that already existed before (already-imported / appended) is never deleted — it is exported and reported as kept. If retraction fails (session running, artifact locked) the reason is reported in the result instead of being swallowed. The result line shows the written path plus the next step for that tool, and per-item failures plus the usual `degradations` list.

> **Transfer and images**: when the target tool can carry images (Claude Code / Codex), the images are first stored through the normal path into the intermediate session's attachment store and read back into the target format during export — but that session is then retracted, and the host attachment service has no delete API, so those image bytes **stay in the store and cannot be reclaimed**. The result reports that count as `attachmentsOrphaned: <N>`. When the target cannot express images at all (Kimi's wire only accepts its own blob refs, opencode's file parts need external files), the plugin **does not store** them (images degrade to placeholders and are counted), avoiding data that can never be reclaimed.

> The data comes from the same read-only discovery as `scan_discover` (30s TTL cache + persistent mtime bookmarks). The panel writes nothing on its own: the only disk writes are the actions you trigger — an import, a hide (one entry in the ignore registry) or a delete (moving a source file out of its directory).

> **Where an imported session lands** (see docs/architecture.md D16): the host only accepts an attach whose session cwd equals the workspace path, so the plugin decides the landing point *before* creating the session — a cwd that already is a workspace is reused; a cwd that is a local directory gets a workspace created for it (the session sits next to native sessions, and that new group appears in the sidebar); a cwd that is absent locally or unavailable (including the home directory, which the sandbox ACL refuses) lands in the **dedicated import workspace** `$DSH_HOME/dsh-chat-import-workspace` (the session cwd is rewritten to it). `workspaceMode` accepts `auto` (default, the rules above) / `per-project` (never rewrite cwd; “Ungrouped” is preferred) / `dedicated` (always the dedicated workspace, `workspaceDir` overrides the directory). The outcome is always reported in the import result: `workspace` / `workspaceCreated` (the group that appeared in the sidebar) and `ungrouped` + `ungroupedReason` (the session was imported but sits at the very bottom of the sidebar under “Ungrouped” — scroll to the end of the list if you cannot find it). Empty workspaces that older versions created for source transcript directories can be removed with the **Clean empty workspaces** button on the History tab (it only removes registrations with zero members; directories and session logs are kept).

> **A landing toast appears when an import finishes** (the official `shell.overlay` Toast: top-center, auto-dismissed after about six seconds): "Import done → <workspace path> (workspace created); N left ungrouped". The panel's result bar still carries the full counts — this one exists so that you know **where it landed** even after switching tabs or collapsing the right sidebar; transfers (importing into something other than DSH) toast the written file path instead. **Sessions skipped by the idempotency check are reported by the same toast**: "Skipped N conversation(s) that are unchanged or cannot be appended safely" plus a **Re-import as a new session** button (i.e. `force`, minting a new session; actionable toasts hold for 15 seconds). The panel's old in-panel bottom banner is gone — it is this toast now. On host versions without the official `Toast` component the plugin falls back to a self-drawn banner in the same place, action button included (see docs/architecture.md D17).

### Session rows — preview, content search, hide, delete source

Hovering or keyboard-focusing a row reveals three row tools where the timestamp sits, and **double-clicking the row** opens the same preview card. Like the import button, none of them toggles the selection.

- **Preview** reuses the import dry-run (read-only, zero side effects): title, cwd, turn / message / tool-call counts, and the conversation's user and assistant turns in order. Messages injected by the plugin are skipped, consecutive tool calls collapse into one row (`Bash ×2, Read`), and every message is clipped so a large paste cannot flood the card.
- **In content** turns the search box from title / path matching into a body search. Only user and assistant text is indexed — tool inputs and results are excluded. Every whitespace-separated term must appear in the same message; matching rows carry a hit count and the terms are highlighted in the row title and in the preview. Sources whose transcript is a database or a one-file-many-sessions JSON (`conversations.json`, opencode / zcode / hermes DBs) are skipped and counted, because they cannot be read line by line. A new query, source or epoch cancels the previous run; progress and hits come from polling the list you already scanned, so a search never re-scans the disk.
- **Hide** removes the row and records a reversible `hidden` entry in the ignore registry: a rescan keeps it hidden, `/import-ignore` lists it, and the toast's **Undo** removes the entry. A row that already carries an archive or retract record is never re-labelled — hiding it is skipped instead.
- **Delete file…** moves the source file to the OS Recycle Bin after an explicit confirmation. It is offered only for single-session sources and only for rows that came from a **default-root scan**; a scan you pointed at an arbitrary path can still be previewed, searched and imported, but not deleted from the panel. An imported DSH copy is kept, and a one-file-many-sessions source (a database, `conversations.json`) is refused — deleting it would delete every session inside.
- **Drag onto a sidebar workspace** imports the row with its landing point pinned to that workspace, and the copy's timestamps are shifted so its last event is "now": it sorts to the top of that workspace instead of falling back to its original date. This only applies to DSH targets — a transfer to another tool has no workspace to land in.

### Import from file — any local file and the long tail

The discovery list covers the built-in sources only. When the file in hand comes from somewhere else (a web-app export, your own script, an unsupported tool's storage), use **Import from file**:

- **Panel**: the collapsible "Import from file" area at the top of the import tab. Two ways in — **type a local path and press Enter** (the desktop host reads it directly, no size limit; when the path is a directory a dialog asks whether to search subfolders, rendered with the host's built-in preset Modal), or press **Choose…** to pick files with the OS file dialog (the browser only holds `File` objects, so they go through the chunked **upload channel** into `$DSH_HOME/dsh-chat-import/uploads/`). The panel registers **no drop target**: dropping a session file onto the DSH window is taken by the host as "attach to the current conversation", so the file area does not fight the host for that gesture.
- **Command**: `/import <path>` (or `/import auto <path>` / `/import local-jsonl <path>`); the tool surface is `import_chat({ format: "local-jsonl", path })`, with `parseFormat` to force a parser.

**Detection (three levels)**: explicit `format` > **content marker** (interchange document / `.dshbundle` backup, sniffed from the file head only) > path hints ordering the parsers that are then tried one by one. The winning format and the criterion (`detectedFormat` / `detectedBy`) are shown in the preview. The file area itself does auto-detection and DSH landing only (no format / target dropdowns); force a parser or transfer into another tool through `import_chat`'s `parseFormat` / `target` (the discovery list keeps its own target picker).

**Preview first**: entering a path and pressing Enter (or Preview) runs a read-only preview (zero side effects) — detected format, title, turn / message / tool-call counts, cwd, timestamps and degradation counts. A directory is first scanned at the **current level** and a "search subfolders?" dialog appears: "This folder only" keeps that result, "Include subfolders" rescans recursively (a tree can be large, so nothing descends needlessly). Directory results expand into a checkable list of entries (recognised ones checked by default); "Import selected" imports them one by one.

**A failed detection is not a dead end**: the card leads with "Every conversation-format parser failed (N)", the **failure list starts collapsed** (press "Show failures (N)" for one "parser: reason" row each), and the line below says "Copy the failure summary to your agent" — what gets copied is a ready-to-send task brief (task statement + guide link + source path + output requirements + the per-parser failure reasons). The [interchange conversion guide](INTERCHANGE-GUIDE.md) itself (skill instructions for agents: the `"interchange": "dsh-chat-import"` marker, which any tool or script can produce) is also registered as the host runtime skill `dsh-chat-import-convert`, so an agent inside DSH can invoke it directly; the GitHub link is only a fallback. An unrecognised entry no longer shows all-zero turn/message/tool-call counts, nor repeats "unrecognized" — a file with 0 turns or no recognisable format disables the import button, and a blank, unopenable session is never produced.

**Portable bundles**: a `.dshbundle.json` is recognised as a backup and imported through `restore_bundle` (two-layer fingerprint check, restored as a continuable session) instead of being treated as a plain transcript.

**Upload staging**: chunked uploads are idempotent per (sha256, size) — a page refresh or a dropped connection resumes from the received byte count, and re-uploading the same file transfers nothing. A file only becomes importable after the whole-file fingerprint checks out. Limits: 256 MiB per file, 2 GiB of staging, incomplete uploads reclaimed after 24 hours. Imported staging files are **kept** (the re-import semantics key on them); unreferenced ones can be removed from the panel's staging-cleanup action.

### Slash commands (`/import*`)

The plugin registers four streamlined `/import*` slash commands (available where the dsh `commands` service is mounted), designed to complement the sidebar "Import Sessions" panel without cluttering the slash menu:

- **`/import [source] <path> [--force]`** — in the Web UI, running bare `/import` directly opens the right-sidebar **Import Sessions** panel (via client `commandUi` decoration). Passing a path imports immediately without a model round-trip, using the same pipeline and idempotent / incremental / `--force` / context-budget semantics as `import_chat`. Omit `<source>` to auto-detect the format (same as `auto` / `local-jsonl`), or pass a source name (`claude`, `codex`, `claude-code`, `import_claude`, …). Paths with spaces can be quoted.
- **`/import-all [source] [path] [--force]`** — scans the default data roots (or one source / explicit path) and batch-imports all not-yet-imported sessions in one shot: skip when unchanged, append when untouched, new copy when you already chatted in DSH; archived and ignored sources are skipped and counted separately, and both failed scan targets and per-session failures are named. `--force` re-imports already-imported / archived sessions as fresh copies and **requires a `path` to bound the scope**. The batch orchestration is the same function exposed as `chatImport.importAll` (`runChatImportAll` in `lib/chat-import-service.mjs`).
- **`/import-ignore [list | add <id|path> | remove <id|path|all>]`** — manages the ignore table (auto-populated by archiving, deleting, hiding in the panel, and workspace removal). Run bare `/import-ignore` (or `list`) to inspect entries; `add <sessionId|sourcePath>` ignores an imported source; `remove <sessionId|sourcePath|all>` lifts matching entries (including retracted/purged session IDs) or clears the table. Ignored sources are skipped by rescans and `/import-all`; `--force` / `force: true` imports once without clearing the tombstone.
- **`/import-doctor`** — executes immediately with no arguments and runs the same read-only health check as the `doctor` tool, printing a concise report.

### Session-start context enhancements

Two optional hooks run when a DSH session starts (the host `agent/created` event, or `agent/session-start` on older hosts), both agent-scoped and never touching your transcripts:

- **Migration hint (default on)** — when the session's workspace has discoverable external history (already-imported or importable), a one-line `PromptContext` is injected telling the model how to continue (`/import` to open the sidebar panel, or `/import [source] <path>` directly). The scan runs in the background and never holds up the session, so the hint may only reach the model after the first turn. Per-project memory shows the hint only once per workspace, and a workspace with no history is not scanned again for 24 hours; set `DSH_IMPORT_SESSION_HINT=0` to disable. No scan (and no hint) happens when the workspace is your home directory or one of its parents, or holds more than 10,000 files and folders (dependency and build folders not counted); `/import` and the panel are unaffected.
- **Claude context bridge (default off)** — set `DSH_IMPORT_CONTEXT_BRIDGE=1` to bridge Claude Code context assets into the session: `~/.claude/memory/*.md` (grouped `feedback` > `project` > `reference` > `user`, 8 KiB cap, re-read via mtime cache), the project-root `CLAUDE.md` **and global `~/.claude/CLAUDE.md`**, and `~/.claude/skills/*/SKILL.md` (registered as `claude-<name>` skills on this agent only).

### Settings page (Session Import)

The Settings → Session Import section exposes two toggles, read/written through the panel's fenced route (independent of the settingsScope allowlist):

- **Import system prompt (default on)** — keep the source session's system/developer prompt as a "context injection"; turn it off to keep only the environment-change note.
- **Explicitly inject this plugin's tools into the conversation context (default on)** — turn it off to stop providing this plugin's 12 tools to the agent in-conversation (saving about 2.8k of context); importing, exporting, discovery, and retraction remain available through the "Import Sessions" panel and slash commands.

**Resident tool cost.** The `import_chat` schema carries only what a call needs: the format enum, the required `path`, and a one-line note for the parameters whose default would otherwise change the result (≈0.7k tokens, down from ≈1.6k; the skill's own catalog line adds ≈46 tokens, so Minimal nets ≈0.9k saved per request). The 29-source path table, the full parameter reference and the re-import rules live in [IMPORT-GUIDE.md](IMPORT-GUIDE.md), registered as the host runtime skill **`dsh-chat-import-usage`** — an agent loads it before an import instead of paying for it on every request. The other 11 tools are the same trade in the "Full" mode. The schema and the guide are kept in step by `test/import-guide.test.mjs` (the guide's source table must match the code verbatim) and `test/tools-injection.test.mjs` (a resident-payload ceiling, so explanations do not creep back into the schema).
