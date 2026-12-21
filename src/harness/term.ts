// Terminal backends. node-pty is loaded lazily so the harness (and its tests) still run where it is not installed:
// the pipe backend spawns the agent with plain stdio pipes. Real TUIs need a PTY; the mock agent and shells work on pipes.
import { createRequire } from 'node:module';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';

export interface Term {
  pid: number;
  write(d: string): void;
  resize(c: number, r: number): void;
  kill(): void;
  onData(cb: (d: string) => void): void;
  onExit(cb: (e: { exitCode: number }) => void): void;
  backend: 'pty' | 'pipe';
}
export interface TermOpts { file: string; args: string[]; cwd: string; env: Record<string, string>; cols: number; rows: number; backend?: 'pty' | 'pipe'; }

let ptyMod: any | null | undefined;
function loadPty(): any | null {
  if (ptyMod !== undefined) return ptyMod;
  try { ptyMod = createRequire(import.meta.url)('node-pty'); } catch { ptyMod = null; }
  return ptyMod;
}
export const ptyAvailable = () => process.env.WEFT_TERM !== 'pipe' && !!loadPty();

export function openTerm(o: TermOpts): Term {
  const pty = process.env.WEFT_TERM === 'pipe' || o.backend === 'pipe' ? null : loadPty();
  if (pty) {
    const t = pty.spawn(o.file, o.args, { name: 'xterm-256color', cols: o.cols, rows: o.rows, cwd: o.cwd, env: o.env });
    return {
      backend: 'pty', pid: t.pid,
      write: d => t.write(d), resize: (c, r) => t.resize(c, r),
      kill: () => {
        // Windows: node-pty's kill() can crash with 'AttachConsole failed' and leave the child alive. Kill the tree.
        if (process.platform === 'win32') { try { spawnSync('taskkill', ['/pid', String(t.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {} return; }
        try { t.kill(); } catch {}
      },
      onData: cb => t.onData(cb), onExit: cb => t.onExit((e: any) => cb({ exitCode: e.exitCode })),
    };
  }
  return pipeTerm(o);
}

function pipeTerm(o: TermOpts): Term {
  const cp: ChildProcess = spawn(o.file, o.args, { cwd: o.cwd, env: o.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const dataCbs: ((d: string) => void)[] = [], exitCbs: ((e: { exitCode: number }) => void)[] = [];
  const emit = (b: Buffer) => { const s = b.toString('utf8'); for (const c of dataCbs) c(s); };
  cp.stdout?.on('data', emit); cp.stderr?.on('data', emit);
  let exited = false;
  const done = (code: number) => { if (exited) return; exited = true; for (const c of exitCbs) c({ exitCode: code }); };
  cp.on('exit', c => done(c ?? 1));
  cp.on('error', e => { for (const c of dataCbs) c(`\r\n[weft] could not start ${o.file}: ${e.message}\r\n`); done(127); });
  cp.stdin?.on('error', () => {});
  return {
    backend: 'pipe', pid: cp.pid ?? -1,
    write: d => { try { cp.stdin?.write(d); } catch {} },
    resize: () => {},
    kill: () => {
      // Windows: cp.kill() ends only the direct child (often cmd.exe for .cmd shims) and leaves node.exe behind
      if (process.platform === 'win32' && cp.pid) { try { spawnSync('taskkill', ['/pid', String(cp.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {} return; }
      try { cp.kill(); } catch {}
    },
    onData: cb => { dataCbs.push(cb); }, onExit: cb => { exitCbs.push(cb); },
  };
}
