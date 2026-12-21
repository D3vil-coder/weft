# Weft team guide: from PRD to merged PRs

Weft coordinates *each teammate's own coding agents* (Claude Code, Codex, OpenCode, Kilo, Hermes, Ollama-hosted, or any CLI) on one project. Each agent gets its own git worktree, a scoped brief, live collision warnings and a route to ask teammates' agents questions. Weft itself has no LLM and never holds your agent logins.

## 0. Requirements
Node >= 22.18, git, and at least one agent CLI that is already signed in on your machine. Windows, macOS and Linux work (Windows: tested on 11, see `weft-test-report.md` for known gaps).

## 1. Start (one person hosts the relay; see docs/DEPLOY.md for production)
Solo or LAN, everything in one process:
```
node bin/knots.js app --relay
```
For a team, run the relay somewhere everyone can reach and have each person run only the app:
```
node bin/knots.js server --port 4747          # on the shared host (or use the Dockerfile)
node bin/knots.js app --server http://HOST:4747   # on every laptop
```
The app prints a URL like `http://127.0.0.1:4748/#k=...`. The key in it protects your local terminals; do not share it. Health check: `http://127.0.0.1:4748/healthz`.

## 2. Create the project and invite the team
1. Sign in with email + password or Google (name-only signup exists for local dev only), then **New project** (the project picker in the sidebar).
2. **Mission Control > Invite teammate** gives a one-time code. Teammates sign up and join with it (`knots join <code>`).
3. Everything below (rules, tools, contracts, policy) is per project and synced to every member.

## 3. Connect your tools (Settings)
- **Agents:** shows which CLIs were found on this PC. Add any other terminal agent (aider, goose, a script) with an id, command and arguments.
- **MCP & tools:** register the MCP servers or CLIs *you* have so teammates' agents can ask yours to run them. Every call needs your approval, is risk-labelled (read / write / spend) and is written to a tamper-evident ledger. Credentials stay on your machine.
- **GitHub:** paste a personal access token (classic `repo` scope, or fine-grained with Contents + Pull requests read/write). It is stored only in your local Weft config and never sent to the browser or teammates. Once connected, **Open PR** on any agent terminal pushes its branch and opens the pull request.
- **General:** theme (system/light/dark), density, reduced motion, default agent, auto-brief and stop-confirmation.
- `Ctrl/Cmd+K` opens the command palette from anywhere; `?` lists shortcuts.

## 3b. Let Slack, other agents and Jira in
- **Control Weft from other tools (MCP):** Settings > Control & Slack > mode **Off / Read / Write**. Add the `weft-control` MCP server to Claude Code, Codex, OpenCode or Cursor (`claude mcp add weft-control -- node <weft>/bin/knots.js mcp-control`) or POST MCP to `http://127.0.0.1:<port>/mcp`. Tools: status, board, launch/stop agent, send text to an agent, submit PRD, set task status, open PR. It uses a separate scoped key: it can never change settings, read your GitHub token or approve anything, and you can switch it Off instantly.
- **Jira, Linear, Figma and any other MCP server:** register it under MCP & tools (command or URL, plus its secrets such as `JIRA_API_TOKEN=...`, stored locally and write-only). Weft becomes the gateway: agents call `weft_tools` / `weft_call_tool`. Servers marked **read** run at once; **write** or **spend** servers wait under *Tool calls waiting for you* until you click Approve.
- **Slack:** `/weft board`, `/weft tasks`, `/weft agents`, `/weft ask <task> <question>` (routes to the owner). Setup is in docs/DEPLOY.md. Slack can read and ask; it cannot change tasks or run code.

## 4. Add repositories and shared rules
**Project & PRD > Repositories:** add the local clone path (a git repo). Then add the project config everyone shares: rules ("small commits"), locked contract files (API shapes, schemas), and a policy setting such as protected paths.

## 5. Turn the PRD into owned tasks
Write the PRD in the structured format, or let a local agent draft it:
```
## Phase 1: contract and data
- [schema] Orders schema @alice paths:db/** produces:schema
## Phase 2: build in parallel
- [orders-api] POST /orders @bob needs:schema paths:src/api/**
- [checkout-ui] Checkout page @priya needs:schema paths:web/**
## Phase 3: verify
- [e2e] End-to-end test @bob after:orders-api,checkout-ui
```
Paste it under **Split a PRD**, or pick an agent and press plan: that agent runs headless and returns tasks for you to review. Weft validates cycles and unknown dependencies and shows the result in **Board & graph**. Tasks whose `needs:` are not yet produced show as *blocked*.

## 6. Launch agents
**Launch an agent** (or `N`): pick the agent, the repo and the task. Weft creates a worktree and branch `knots/<you>/<task>`, starts the CLI in a terminal and types in its brief when the agent is ready: your task, the files you own, locked contracts, team rules, and what you are still waiting on. If an agent shows **needs you** (first-run login, "trust this folder", a permission prompt), answer it in the terminal; Weft never answers for you.

## 7. Work in parallel
- **Mission Control** shows who is doing what, who needs you, and collisions.
- **Collisions:** if two agents edit the same file, both are warned in their terminals.
- **Requests:** an agent that needs something from a teammate's area writes a file in `.knots/outbox/`; Weft routes it to the right person's agent and types the reply back.
- **Team mesh:** delegate a tool call to a teammate's agent (approved by its owner) and see the ledger.
- **Hand off:** if a quota runs out, pass the task, branch and context to another agent.
- **Unblock:** when a task a teammate waits on is marked done, their agent is told automatically.

## 8. Review and merge
1. An agent commits: Weft detects it and moves the task to **review**.
2. Click **diff** to check changes, then **Open PR** to push and open the pull request.
3. The lead marks the task **done** once merged; dependent tasks unblock and their agents are notified.
4. Finished worktrees can be removed with `git worktree remove` after merging.

## Troubleshooting
- Agent not listed: it is not on PATH. Add it in Settings > Agents or fix PATH.
- Agent says **needs you** right after launch: sign in or trust the folder in that terminal.
- GitHub connect fails with 401: the token is wrong or lacks scope. 403: SSO-protected org needs the token authorized.
- Settings > Diagnostics > Copy gives a token-free report to attach to bug reports.

## Not built yet
A chat-style view for agents (model picker, context meter, attachments) is planned; today every agent is a terminal. Kilo input injection and a few other items are listed in `weft-test-report.md`.
