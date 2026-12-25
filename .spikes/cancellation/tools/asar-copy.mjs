// Read-only copy OUT of app.asar into the spike's vendor/ directory (byte-exact).
// Env ASAR_COPY = JSON array of [srcInsideAsar, dstAbsolute].
// Writes <dst>.provenance.txt next to each copy: source path, size, sha256, node version.
import fs from 'node:fs'
import crypto from 'node:crypto'
import path from 'node:path'

const pairs = JSON.parse(process.env.ASAR_COPY ?? '[]')
for (const [src, dst] of pairs) {
  const bytes = fs.readFileSync(src)
  fs.mkdirSync(path.dirname(dst), { recursive: true })
  fs.writeFileSync(dst, bytes)
  const sha = crypto.createHash('sha256').update(bytes).digest('hex')
  fs.writeFileSync(`${dst}.provenance.txt`,
    `source: ${src}\nbytes: ${bytes.length}\nsha256: ${sha}\ncopiedWith: Electron ${process.versions.electron} / node ${process.versions.node} (ELECTRON_RUN_AS_NODE=1, ASAR-aware fs)\n`)
}
