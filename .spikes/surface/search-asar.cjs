// Bounded literal/regex search inside the installed DSH ASAR.
// Usage: search-asar.cjs <regex> <pkg[,pkg...]> [maxLines] [exts]
const fs = require('node:fs');
const path = require('node:path');
const nm = path.join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai');
const [pattern, pkgs, maxLinesArg, extsArg] = process.argv.slice(2);
const maxLines = Number(maxLinesArg || 40);
const exts = (extsArg || '.js,.mjs,.cjs,.ts,.md,.d.ts').split(',');
const re = new RegExp(pattern);
const MAX_SIZE = 2 * 1024 * 1024;
let shown = 0;
function walk(dir, depth) {
  if (depth > 6 || shown >= maxLines) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (shown >= maxLines) return;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { walk(p, depth + 1); continue; }
    if (!exts.includes(path.extname(e.name))) continue;
    let size;
    try { size = fs.statSync(p).size; } catch { continue; }
    if (size > MAX_SIZE) continue;
    const text = fs.readFileSync(p, 'utf8');
    const lines = text.split('\n');
    for (let i = 0; i < lines.length && shown < maxLines; i++) {
      if (re.test(lines[i])) {
        shown++;
        console.log(path.relative(nm, p) + ':' + (i + 1) + ': ' + lines[i].trim().slice(0, 220));
      }
    }
  }
}
for (const pkg of pkgs.split(',')) {
  const root = path.join(nm, pkg);
  for (const sub of ['', 'src', 'docs', 'README.md']) {
    const p = path.join(root, sub);
    if (fs.existsSync(p) && fs.statSync(p).isFile()) {
      const text = fs.readFileSync(p, 'utf8');
      text.split('\n').forEach((l, i) => {
        if (shown < maxLines && re.test(l)) { shown++; console.log(pkg + '/' + sub + ':' + (i + 1) + ': ' + l.trim().slice(0, 220)); }
      });
    } else if (fs.existsSync(p)) walk(p, 0);
  }
}
console.log('-- matches shown:', shown);
