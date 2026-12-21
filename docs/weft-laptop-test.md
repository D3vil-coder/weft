# Weft Phase A laptop test (one pass)

For the PC LAPTOP-QI5G5S0S, folder C:\Ansh\AI\KNOTS. Agents expected there: claude, codex, opencode, kilo, hermes (gemini is not installed and is skipped). The laptop session runs these steps once, in order, and changes no code. Fixes happen in the cloud from the report.

## Steps
1. Put weft-phase-a.tgz in C:\Ansh\AI\KNOTS, then unpack it into a new folder:
   `mkdir C:\Ansh\AI\KNOTS\weft-phase-a` and `tar -xzf C:\Ansh\AI\KNOTS\weft-phase-a.tgz -C C:\Ansh\AI\KNOTS\weft-phase-a`
2. `cd C:\Ansh\AI\KNOTS\weft-phase-a\knots-app` and `npm ci` (installs node-pty and ws from package-lock.json; this is an install on the PC, so it needs your OK). If node-pty fails to build, copy `node_modules` from the older working copy in C:\Ansh\AI\KNOTS instead of retrying.
3. `npm test`. Expected: 33 tests, 33 pass. Note the pass/fail count and the names of any failures.
4. Once only: follow docs/trust-once.md (trust the weft-work folder in Claude Code and its five slots in Codex).
5. `node scripts/laptop-test.ts`, in a normal terminal window.
   - It runs each installed agent (claude, codex, opencode, kilo, hermes) through: skill compiled, booted, task 1 delivered, file written, back to idle, follow-up delivered, file appended, and for claude/codex whether the turn-state hook fired. Then the two-agent relay flow with the first two agents that passed every step (or `--team a,b`).
   - Worktrees go in C:\Ansh\AI\KNOTS\weft-work\slot-1..5; the script removes its own worktrees and run folder at the end and ends every agent process it started.
   - When an agent shows a dialog (trust this folder, allow a file write), the script shows its last screen lines and asks at the console. Enter answers yes. Answering is your call; type `skip` to stop that agent.
   - Each agent spends a few of its own model calls on two one-line tasks.
6. Send back: the summary lines the script prints, the `npm test` counts, and the file `weft-laptop-report.json` (agent screen tails, state timeline, logs; no keys or file contents beyond the test file).
7. Stop there. No push, no commits to other repos, no reruns beyond one retry of a step that hit a dialog nobody answered.

## Reading the result
| Result | Likely meaning | Cloud fix |
|---|---|---|
| booted FAIL, ready=false | the CLI's ready text differs from the pattern | update `ready` in src/harness/vendors.ts from `screenTail` |
| delivered FAIL, injected 1+ | text never echoed: input mode wrong | switch that vendor to typed input or adjust submit key |
| delivered PASS, file FAIL | agent got the task but did not act (permissions, login, model error) | read `screenTail` and `log` |
| idle FAIL after file PASS | turn-done not detected | hook or prompt pattern fix |
| hook FAIL (claude/codex) | hook command or notify quoting failed on Windows | fix the command line in vendors.ts; terminal patterns still work |
| team unblock FAIL | relay flow regression | reproduce with the mock agent in tests |
