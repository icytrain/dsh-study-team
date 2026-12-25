// Read-only helper: list a directory inside the DSH Desktop app.asar.
// Must run under the packaged Electron with ELECTRON_RUN_AS_NODE=1 (ASAR-aware fs).
// Usage: node asar-ls.mjs   (reads ASAR_LS_DIR and ASAR_OUT; avoids path-with-space quoting)
import fs from 'node:fs'
import path from 'node:path'

const [dir, outFile] = [process.env.ASAR_LS_DIR, process.env.ASAR_OUT]
if (!dir || !outFile) throw new Error('usage: asar-ls.mjs <dir> <outFile>')
const rows = []
for (const name of fs.readdirSync(dir).sort()) {
  const full = path.join(dir, name)
  const stat = fs.statSync(full)
  rows.push(`${stat.isDirectory() ? 'd' : '-'}\t${stat.size}\t${name}`)
}
fs.writeFileSync(outFile, rows.join('\n') + '\n', 'utf8')
