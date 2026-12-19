# Install Chat Import in Codex Desktop

With Node.js 22.13 or later and a Codex CLI that supports plugins, run `bash docs/install/codex/install.sh` from this checkout. It packages the checkout, registers the local marketplace, and installs Chat Import. You can pass an existing local tarball as the first argument.

Open **导入会话** from the Codex conversation side panel. Choose a source, preview a session, and import it into Codex. Open the resulting thread and verify the history. If you selected a destination project, verify the placement in Desktop.

Run `node --test test/codex-runtime.test.mjs test/mcp-server.test.mjs` to verify native thread creation and the panel protocol.
