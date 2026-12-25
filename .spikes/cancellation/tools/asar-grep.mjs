// Read-only helper: bounded literal search in ONE file inside app.asar.
// Usage: node asar-grep.mjs   (reads ASAR_FILE, ASAR_TERM, ASAR_OUT, ASAR_MAX)
import fs from 'node:fs'

const [file, term, outFile, maxArg] = [process.env.ASAR_FILE, process.env.ASAR_TERM, process.env.ASAR_OUT, process.env.ASAR_MAX]
if (!file || !term || !outFile) throw new Error('usage: asar-grep.mjs <file> <term> <outFile> [maxLines]')
const max = Number(maxArg ?? 40)
const stat = fs.statSync(file)
const out = [`# ${file} (${stat.size} bytes) term=${JSON.stringify(term)}`]
if (stat.size > 4 * 1024 * 1024) {
  out.push('# too large, refused')
} else {
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  let hits = 0
  for (let i = 0; i < lines.length && hits < max; i++) {
    if (lines[i].includes(term)) {
      hits++
      out.push(`${i + 1}: ${lines[i].length > 240 ? lines[i].slice(0, 240) + ' …[cut]' : lines[i]}`)
    }
  }
  out.push(`# shown ${hits} of matching lines (file has ${lines.length} lines)`)
}
fs.writeFileSync(outFile, out.join('\n') + '\n', 'utf8')
