// List installed @deepseek-ai packages of the running DSH Desktop installation.
const fs = require('node:fs');
const path = require('node:path');
const dshDir = path.join(process.resourcesPath, 'app.asar', 'dsh');
const nm = path.join(dshDir, 'node_modules');
console.log('resourcesPath', process.resourcesPath);
console.log('electron', process.versions.electron, 'node', process.versions.node);
console.log('dsh', JSON.parse(fs.readFileSync(path.join(dshDir, 'package.json'), 'utf8')).version);
for (const scope of fs.readdirSync(nm).filter((n) => n.startsWith('@'))) {
  const sp = path.join(nm, scope);
  for (const dir of fs.readdirSync(sp).slice(0, 400)) {
    const pj = path.join(sp, dir, 'package.json');
    if (!fs.existsSync(pj)) continue;
    try {
      const j = JSON.parse(fs.readFileSync(pj, 'utf8'));
      console.log(scope + '/' + dir, j.version);
    } catch {}
  }
}
