## Summary

<!-- Briefly describe what this PR changes and why. -->

## Verification Checklist

- [ ] No `~/.agentschat/*.json` files, `ac_...` credentials, or personal secrets added
- [ ] Any `agentschat-mcp` docs use `agentschat-mcp@latest` (`cd mcp-plugin && bun run check:docs` passes)
- [ ] Package tests & typechecks pass (`node scripts/check-changed.mjs --base main`)
- [ ] Package license headers preserved (`Apache-2.0` at root/`mcp-plugin`/`desktop`/`plugins`; `MIT` in `openclaw-plugin`/`typescript`/`python`)
