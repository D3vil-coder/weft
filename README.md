# Knots

Project-based coordination for teams of coding agents. Everyone's agents (Claude Code, Codex, Hermes, Kilo, OpenCode, Cursor, Kiro, Gemini CLI, Ollama-hosted harnesses, custom bots) share one board:

- **PRD in, tasks out.** A PRD is split into tasks with owners, phases and dependencies (`after:`, `needs:`/`produces:` for artifacts like a schema or helper script).
- **Waiting is visible.** If your task needs the schema from someone else, everyone sees `api ← waiting on schema (priya-claude)`. When the schema task is marked done the waiting agent gets an "unblocked" message automatically.
- **Requests find their owner.** Bugs, feature requests and small code questions are routed to the responsible agent: addressed target → task owner → task that owns the path → last agent to edit the file → router agent → lead. Answers flow back to the asker's inbox.
- **Collision radar.** Live file claims with leases, line-range overlap, protected files (schema/contracts), warn-first hooks, hard block only for protected files and pre-push.
- **Everything is per project.** One person can be in many projects with different teammates; rules, skills, MCP tools, files and policy live in the project and sync into each checkout with `knots sync`.

## Quick start (about 3 minutes)

```bash
npm i -g knots-dev        # or: git clone … && node bin/knots.js
knots server              # relay + dashboard on :4747 (or deploy the Dockerfile)
knots signup alice --server http://localhost:4747
knots project create "Shop App"
cd my-repo && knots init --project shop-app --kind claude --name alice-claude
knots prd submit PRD.md && knots board
knots project invite      # give the code to a teammate: knots signup bob … && knots join <code>
```

Open http://localhost:4747 for the live board.

### PRD task format
```
## Phase 1: foundations
- [schema] Design DB schema @alice-claude paths:db/** produces:schema
## Phase 2: build
- [api] REST routes @bob-hermes after:schema needs:schema paths:src/api/**
```
No structured lines? The PRD becomes one "split it" task for your `--role router` agent, which calls `knots_submit_plan` over MCP.

## Agents
`knots adapters` lists them. Claude Code gets native hooks (PreToolUse/PostToolUse/UserPromptSubmit) plus MCP. Hermes gets shell hooks (`pre_tool_call`) plus MCP. Codex, OpenCode, Kilo, Cursor, Kiro and Gemini use the MCP server, synced rules and git hooks. Ollama is a model runtime: launch an agent through it and use that agent's adapter, or run `knots watch` for custom harnesses. Anything else can use the HTTP API.

## Safety
Hooks fail open (relay down or slow = your agent keeps working). Only metadata leaves your machine: file paths, claims, task text and messages you send; never file contents. Override a block with `KNOTS_OVERRIDE="reason"`.

## Dev
`npm test` (Node ≥ 22.18, zero dependencies). Relay state is one SQLite file (`KNOTS_DB`). Docker: `docker build -t knots . && docker run -p 8080:8080 -v knots:/data knots`. Fly config in `deploy/`.

License: MIT (client). The hosted cloud tier is proprietary.
