---
"@beachside/cli": minor
---

`beachside board` is now the one board client. Self-hosted beachbar servers are added with `board server add` and work while signed in to Beachside Cloud (`--server <name>`), `board use <name|cloud>` and `board.default` pick the default backend and board, `board mcp [agent]` prints MCP setup, `create --board <name> --create-board` creates a missing board, and `BEACHBAR_URL` + `BEACHBAR_TOKEN` in the environment always win for agent commands. Board settings live under `board` in `beachside.json`, and the terminal UI is `board tui`. The CLI now needs Node 22 or newer.
