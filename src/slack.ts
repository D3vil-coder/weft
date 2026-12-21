// Slack slash command `/weft` -> relay. Verified with the project's Slack signing secret (HMAC-SHA256, 5 min replay window).
// Slack can read the board and route a message to the responsible agent/person; it cannot change task state or run code.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { now } from './db.ts';
import { HttpError, type Core } from './core.ts';

export const SLACK_SCHEMA = `create table if not exists integrations(project_id text, kind text, config text, updated integer, primary key(project_id,kind));`;
export function setSlack(core: Core, user: any, p: any, secret: string) {
  const role = core.get('select role from members where project_id=? and user_id=?', p.id, user.id)?.role;
  if (role !== 'lead') throw new HttpError(403, 'only a project lead can configure Slack');
  if (!/^[0-9a-f]{20,64}$/i.test(String(secret || ''))) throw new HttpError(400, 'paste the Signing Secret from your Slack app (Basic Information)');
  core.run('insert or replace into integrations values(?,?,?,?)', p.id, 'slack', JSON.stringify({ signing_secret: secret }), now());
  return { ok: true, url: `/api/integrations/slack/${p.slug}/command` };
}
export function verifySlack(secret: string, ts: string, sig: string, raw: string) {
  if (!ts || Math.abs(Date.now() / 1000 - +ts) > 300) return false;
  const want = Buffer.from('v0=' + createHmac('sha256', secret).update(`v0:${ts}:${raw}`).digest('hex')), got = Buffer.from(sig || '');
  return want.length === got.length && timingSafeEqual(want, got);
}
const HELP = '*/weft* commands:\n• `board` — progress and what is blocked\n• `tasks [ready|blocked|in_progress|review|done]`\n• `ask <task-key|path|agent> <message>` — routes a question to whoever owns it\n• `agents` — who is online and what they are doing';
export function slackCommand(core: Core, slug: string, raw: string, headers: Record<string, any>) {
  const p = core.get('select * from projects where slug=?', slug);
  const cfg = p && core.get("select config from integrations where project_id=? and kind='slack'", p.id);
  if (!p || !cfg) throw new HttpError(404, 'not configured');
  if (!verifySlack(JSON.parse(cfg.config).signing_secret, String(headers['x-slack-request-timestamp'] || ''), String(headers['x-slack-signature'] || ''), raw)) throw new HttpError(401, 'bad signature');
  const f = new URLSearchParams(raw), text = (f.get('text') || '').trim(), [cmd, ...rest] = text.split(/\s+/), who = (f.get('user_name') || 'someone').replace(/[^\w.-]/g, '').slice(0, 32);
  const b = core.board(p), say = (t: string) => ({ response_type: 'ephemeral', text: t.slice(0, 2900) });
  switch ((cmd || 'help').toLowerCase()) {
    case 'board': { const s: any = b.summary || {}; return say(`*${p.name}*: ${Object.entries(s).map(([k, v]) => `${k} ${v}`).join(' · ') || 'no tasks yet'}\n` + b.tasks.filter((t: any) => t.state !== 'done').slice(0, 15).map((t: any) => `• \`${t.key}\` ${t.title} — *${t.state}*${t.owner ? ' (' + t.owner + ')' : ''}${t.blocked_by?.length ? ' waiting on ' + t.blocked_by.join(', ') : ''}`).join('\n')); }
    case 'tasks': { const st = rest[0]; return say(b.tasks.filter((t: any) => !st || t.state === st).slice(0, 25).map((t: any) => `• \`${t.key}\` ${t.title} — ${t.state}${t.owner ? ' (' + t.owner + ')' : ''}`).join('\n') || 'No tasks.'); }
    case 'agents': return say(b.agents.map((a: any) => `• ${a.name} — ${a.status}${a.state ? ', ' + a.state : ''}`).join('\n') || 'No agents.');
    case 'ask': { const [target, ...msg] = rest; if (!target || !msg.length) return say('usage: `ask <task-key|path|agent> <message>`');
      const task = core.get('select id,key from tasks where project_id=? and key=?', p.id, target); const agent = !task && core.get('select name from agents where project_id=? and name=?', p.id, target);
      let t: any; try { t = core.route(p, { task: task?.key, path: !task && !agent ? target : undefined, to: agent?.name }); } catch (e: any) { return say(e.message); }
      const r = core.deliver(p, { kind: 'question', subject: msg.join(' ').slice(0, 80), body: `${msg.join(' ')}\n\n(asked from Slack by ${who})`, from_user: 'slack:' + who, to_agent: t.agent, to_user: t.user, route_reason: t.reason, task_id: task?.id });
      return say(`Sent. Routed to *${r.routed_to || 'the project lead'}* (${r.reason}).`); }
    default: return say(HELP);
  }
}
