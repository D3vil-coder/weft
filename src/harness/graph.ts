import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

export interface GraphFile { path: string; imports: string[]; symbols: string[]; }
const EXT = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|cs|vue|svelte)$/;
const RESOLVE = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '/index.ts', '/index.tsx', '/index.js', '.py', '/__init__.py'];

/**
 * Metadata-only codebase graph: which files import which, and the names of exported symbols.
 * Regex-based on purpose (no tree-sitter in Stage 1). Contents never leave the machine; only this metadata does.
 */
export function scanGraph(root: string): GraphFile[] {
  let files: string[] = [];
  try { files = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 20_000_000, stdio: ['ignore', 'pipe', 'ignore'] }).split('\n').filter(f => EXT.test(f)); } catch { return []; }
  files = files.slice(0, 5000);
  const set = new Set(files), out: GraphFile[] = [];
  for (const f of files) {
    let src = ''; try { if (statSync(path.join(root, f)).size > 400_000) continue; src = readFileSync(path.join(root, f), 'utf8'); } catch { continue; }
    const imps = new Set<string>(), syms = new Set<string>();
    for (const m of src.matchAll(/(?:import|export)\s[^'"`;]*?from\s*['"]([^'"]+)['"]|import\s*['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)|import\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const spec = m[1] || m[2] || m[3] || m[4]; if (!spec || !spec.startsWith('.')) continue;
      const base = path.posix.normalize(path.posix.join(path.posix.dirname(f), spec.replace(/\.(js|mjs)$/, '')));
      const hit = RESOLVE.map(x => base + x).find(c => set.has(c)) || (set.has(path.posix.join(path.posix.dirname(f), spec)) ? path.posix.join(path.posix.dirname(f), spec) : '');
      if (hit && hit !== f) imps.add(hit);
    }
    for (const m of src.matchAll(/^\s*from\s+(\.[\w.]*)\s+import/gm)) { const mod = m[1].replace(/^\.+/, ''); const hit = [`${path.posix.dirname(f)}/${mod.replace(/\./g, '/')}.py`].find(c => set.has(c)); if (hit) imps.add(hit); }
    for (const m of src.matchAll(/^\s*export\s+(?:default\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|type|interface|enum)\s+([A-Za-z_$][\w$]*)|^\s*(?:def|class)\s+([A-Za-z_]\w*)|^func\s+(?:\([^)]*\)\s*)?([A-Z]\w*)|^pub\s+(?:async\s+)?(?:fn|struct|enum|trait)\s+(\w+)/gm)) syms.add(m[1] || m[2] || m[3] || m[4]);
    out.push({ path: f, imports: [...imps], symbols: [...syms].slice(0, 100) });
  }
  return out;
}
