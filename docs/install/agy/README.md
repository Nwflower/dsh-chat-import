# Install Chat Import in Antigravity

From the repository checkout, run `bash docs/install/agy/install.sh`. It packages the checkout and installs the plugin using the upstream `dsh-chat-import` package name. An existing local tarball can be passed as the first argument.

In Antigravity, go to **Plugins → Chat Import**, select a source, preview a session, and import it. Start with the handoff-only destination and check the Markdown, JSON and History entries. For the native conversation destination, verify the imported conversation in the sidebar.

Run `node --test test/agy-runtime.test.mjs test/handoff-bundle.test.mjs test/mcp-server.test.mjs` to verify the runtime and handoff behavior.
