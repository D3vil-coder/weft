// Test stand-in for a TUI with input quirks. Env:
//   DROP=n        ignore the first n inputs entirely (no echo): a TUI still booting
//   NO_PASTE=1    no bracketed-paste support: paste markers are dropped, only typed chars count
//   IGNORE_SUBMIT=n  echo text but ignore the first n Enter presses
//   SILENT=1      never echo anything
//   READY_AFTER=ms   print "READY>" only after this long
const out = (s: string) => process.stdout.write(s);
let drop = +(process.env.DROP || 0), ignoreSubmit = +(process.env.IGNORE_SUBMIT || 0);
const silent = !!process.env.SILENT, noPaste = !!process.env.NO_PASTE;
let line = '', got = '';
setTimeout(() => out('booted\nREADY> '), +(process.env.READY_AFTER || 0));
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d: string) => {
  if (silent) return;
  if (drop > 0) { drop--; return; }
  let s = d;
  if (s.includes('\x1b[200~')) { if (noPaste) return; s = s.replace('\x1b[200~', '').replace('\x1b[201~', ''); }
  for (const c of s) {
    if (c === '\r' || c === '\n') {
      if (ignoreSubmit > 0) { ignoreSubmit--; continue; }
      got = line; line = '';
      out(`\nworking on: ${got.slice(0, 40)}\n`);
      setTimeout(() => out('done\nREADY> '), 300);
    } else { line += c; out(c); }
  }
});
