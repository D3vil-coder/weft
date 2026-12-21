# Trust Weft's work folder once

Claude Code and Codex ask "do you trust this folder?" the first time they open a folder. Weft keeps every worktree in five fixed slot folders under one root, so you answer once and every later run goes straight through. Weft never answers these prompts for you.

Root on this PC: `C:\Ansh\AI\KNOTS\weft-work` (set `WEFT_WORK_ROOT` to use another folder).

## Quickest way
In a normal PowerShell window: `powershell -ExecutionPolicy Bypass -File scripts\trust-once.ps1`. It opens Claude Code in the root and in each slot, then Codex in each slot; you answer each trust question and exit the CLI to move on. Nothing is answered for you.

## Steps by hand (one time, in a normal terminal window)
1. Create the folders:
   `mkdir C:\Ansh\AI\KNOTS\weft-work\slot-1, C:\Ansh\AI\KNOTS\weft-work\slot-2, C:\Ansh\AI\KNOTS\weft-work\slot-3, C:\Ansh\AI\KNOTS\weft-work\slot-4, C:\Ansh\AI\KNOTS\weft-work\slot-5` (PowerShell)
2. Claude Code, once at the root:
   `cd C:\Ansh\AI\KNOTS\weft-work`, run `claude`, choose "Yes, I trust this folder", then type `/exit`.
   Then do the same once in each of `slot-1` to `slot-5`. A laptop run on 21 Dec showed that trusting only the root did not stop Claude asking in a slot, so trust each slot too.
3. Codex, once per slot (Codex trusts each project folder by its exact path):
   for each of `slot-1` to `slot-5`: `cd C:\Ansh\AI\KNOTS\weft-work\slot-N`, run `codex`, choose "Trust and continue", then exit with Ctrl+C twice. Weft starts Codex with its startup update check off, so the "Update now" question no longer stops a run.
4. OpenCode, Kilo and Hermes do not ask about folder trust.

## What Weft does with the slots
- A new task takes the first empty slot; the same branch goes back to the slot it used.
- When a session ends, its slot is emptied only if everything is committed (the branch and commits stay in your repo). A slot with uncommitted work is kept until you commit or discard it.
- With five slots, five agents can work at once. Raise `slots` in the harness config if you need more, and trust the new folders the same way.

## If a prompt still shows
The laptop test stops that agent and records its screen in `weft-laptop-report.json`; nothing is answered automatically. Answer it in the agent's own terminal once, then rerun.
