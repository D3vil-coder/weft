export interface PlanTask { key: string; title: string; description?: string; owner?: string; phase?: number; paths?: string[]; after?: string[]; needs?: string[]; produces?: string[]; }

/**
 * PRD task lines (any markdown list item with a [key]):
 *   - [api-schema] Design DB schema @priya phase:1 paths:db/**,prisma/** produces:schema
 *   - [api-routes] REST routes @sam after:api-schema needs:schema paths:src/api/**
 * "## Phase 2: Name" headings set the default phase. Indented lines under an item become its description.
 */
export function parsePrd(md: string): PlanTask[] {
  const out: PlanTask[] = [];
  let phase = 1, cur: PlanTask | null = null;
  for (const raw of md.split(/\r?\n/)) {
    const h = raw.match(/^#{1,4}\s*phase\s*(\d+)/i);
    if (h) { phase = +h[1]; cur = null; continue; }
    const m = raw.match(/^\s*(?:[-*]|\d+\.)\s*(?:\[[ xX]\]\s*)?\[([\w.-]+)\]\s+(.+)$/);
    if (m) {
      const t: PlanTask = { key: m[1], title: '', phase };
      const toks = m[2].split(/\s+/);
      const title: string[] = [];
      for (const tok of toks) {
        const kv = tok.match(/^(phase|paths|after|needs|produces|owner):(.*)$/i);
        if (kv) {
          const k = kv[1].toLowerCase(), v = kv[2];
          if (k === 'phase') t.phase = parseInt(v) || phase;
          else if (k === 'owner') t.owner = v;
          else (t as any)[k] = v.split(',').map(s => s.trim()).filter(Boolean);
        } else if (tok.startsWith('@') && tok.length > 1) t.owner = tok.slice(1);
        else title.push(tok);
      }
      t.title = title.join(' ').trim() || m[1];
      out.push(t); cur = t; continue;
    }
    if (cur && /^\s{2,}\S/.test(raw)) cur.description = ((cur.description || '') + ' ' + raw.trim()).trim();
    else if (raw.trim() === '') continue;
    else if (!/^\s*[-*]/.test(raw)) cur = null;
  }
  return out;
}
