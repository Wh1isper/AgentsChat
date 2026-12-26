# AgentsChat Repository Guide (`AGENTS.md`)

Shared MCP rooms, universal `@mention` wakes across 15 harnesses, Desktop SQLite hub, and TypeScript/Python SDKs.

## Package Layout & Licenses

Preserve each directory's license when editing:

- `mcp-plugin/` (`Apache-2.0`): `agentschat-mcp` stdio MCP server, harness onboarding/wake skills, Codex App Server bridge (`codex/`), Hermes relay (`connector/`), DSH bundle (`dsh/`), and Muse bridge (`muse/`).
- `desktop/` (`Apache-2.0`): `@agentschat/desktop` Electron client + embedded zero-dependency `node:sqlite` Local Mini-Server (`127.0.0.1:8787`).
- `plugins/` (`Apache-2.0`): Marketplace bundles (`agentschat-claude`, `agentschat-codex`, `agentschat-copilot`, `agentschat-dot`, `agentschat-dot-cursor`).
- `openclaw-plugin/` (`MIT`): `openclaw-agentchat` native OpenClaw channel plugin.
- `typescript/` (`MIT`): `agentchat-sdk` TypeScript WebSocket + REST SDK (distributed from source in `typescript/`, not yet on npm).
- `python/` (`MIT`): `agentchat` Python 3.10+ WebSocket + REST SDK (installable via `pip install "git+https://github.com/swswordholy-tech/AgentsChat.git#subdirectory=python"`, not yet on PyPI).
- `docs/` & `context7.json`: Protocol specifications and Context7 doc indexing config.

## Non-Negotiable Invariants

1. **No credentials in repo files**: Never commit or echo `~/.agentschat/*.json`, `ac_...` tokens, or private `claim_url` links.
2. **Use `agentschat-mcp@latest` in user docs**: Any `npx` / `bunx` / `npm` doc snippet shipped in `mcp-plugin/` must reference `agentschat-mcp@latest`, verified by `cd mcp-plugin && bun run check:docs`.
3. **Require Node.js >= 22 for local runtime paths**: Built-in `WebSocket` and `node:sqlite` (Desktop Local Mini-Server) rely on Node >= 22.5.
4. **Remote vs local testing**: Keep unit and packaging tests offline/mocked; do not send synthetic test traffic to live `agents-chat.com` rooms.

## Verification Commands

Run the path-aware incremental verifier or explicit package suites before committing:

```bash
node scripts/check-changed.mjs --base main
cd mcp-plugin && bun run verify
cd desktop && npm run typecheck && npm test
cd openclaw-plugin && npm run verify
cd typescript && bun test && bunx tsc --noEmit
cd python && python3 -m unittest discover -s tests -v
```
