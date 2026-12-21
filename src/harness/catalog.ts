import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export interface AgentSpec { label: string; cmd: string; args: string[]; headless?: string[]; install: string; resume?: string[]; }

/** How each agent is launched by the harness. Interactive = PTY. Headless = scripted turn (claude -p, codex exec). */
export const CATALOG: Record<string, AgentSpec> = {
  claude:   { label: 'Claude Code', cmd: 'claude', args: [], headless: ['-p'], resume: ['--continue'], install: 'npm i -g @anthropic-ai/claude-code' },
  codex:    { label: 'Codex CLI', cmd: 'codex', args: [], headless: ['exec'], install: 'npm i -g @openai/codex' },
  opencode: { label: 'OpenCode', cmd: 'opencode', args: [], headless: ['run'], install: 'npm i -g opencode-ai' },
  kilo:     { label: 'Kilo', cmd: 'kilo', args: [], install: 'see kilo.ai docs' },
  hermes:   { label: 'Hermes Agent', cmd: 'hermes', args: [], install: 'see Nous Research Hermes Agent docs' },
  ollama:   { label: 'Ollama (launch claude)', cmd: 'ollama', args: ['launch', 'claude'], install: 'https://ollama.com' },
  gemini:   { label: 'Gemini CLI', cmd: 'gemini', args: [], install: 'npm i -g @google/gemini-cli' },
  shell:    { label: 'Shell', cmd: process.platform === 'win32' ? 'powershell.exe' : (process.env.SHELL || 'bash'), args: [], install: '' },
  mock:     { label: 'Mock agent (demo/tests)', cmd: process.execPath, args: [path.join(here, 'mock-agent.ts')], install: '' },
};
export function resolveBinary(cmd: string): string | null {
  if (path.isAbsolute(cmd)) return cmd;
  try {
    const lines = execFileSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    // Windows: `where` lists extensionless npm shell shims first; node-pty can only launch .exe/.cmd/.bat.
    if (process.platform === 'win32') return lines.find(l => /\.exe$/i.test(l)) || lines.find(l => /\.(cmd|bat)$/i.test(l)) || null;
    return lines[0] || null;
  } catch { return null; }
}
export function detectInstalled() {
  return Object.entries(CATALOG).map(([kind, s]) => ({ kind, label: s.label, path: resolveBinary(s.cmd), install: s.install }));
}
