// ASAR-aware bounded lookup helper for the spike. Run with the running Electron:
//   ELECTRON_RUN_AS_NODE=1 "<DeepSeek Harness.exe>" asar.cjs ls <dir>
//   ELECTRON_RUN_AS_NODE=1 "<DeepSeek Harness.exe>" asar.cjs grep <regex> <maxLines> <root>...
//   ELECTRON_RUN_AS_NODE=1 "<DeepSeek Harness.exe>" asar.cjs cat <file> [from] [to]
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')

const INSTALL = process.env.DSH_INSTALL_DIR
const MAX_FILE = 2 * 1024 * 1024
const SKIP = new Set(['node_modules', '.git', 'dist', 'client'])
const PERMISSION_TYPES = new Set([
  'session/end-seed', 'sandbox/mode', 'approval/policy', 'permission/preset', 'approval/asked', 'approval/decided',
])

const walk = (root, out) => {
  let entries
  try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    const full = path.join(root, entry.name)
    if (entry.isDirectory()) {
      if (!SKIP.has(entry.name) || full === root) walk(full, out)
    } else out.push(full)
  }
}

const [mode, ...rest] = process.argv.slice(2)
const resolve = (p) => {
  if (path.isAbsolute(p)) return p
  for (const anchor of [INSTALL, path.join(INSTALL, '..', '..', '..', 'node_modules')]) {
    const candidate = path.join(anchor, p)
    if (fs.existsSync(candidate)) return candidate
  }
  return path.join(INSTALL, 'node_modules', p)
}

if (mode === 'ls') {
  const dir = resolve(rest[0])
  const items = fs.readdirSync(dir).slice(0, 800)
  console.log(dir)
  for (const item of items) console.log('  ' + item)
} else if (mode === 'grep') {
  const regex = new RegExp(rest[0], 'i')
  const maxLines = Number(rest[1])
  let shown = 0
  for (const rootArg of rest.slice(2)) {
    const root = resolve(rootArg)
    const files = []
    walk(root, files)
    for (const file of files) {
      if (!/\.(m?js|ts|md|json)$/.test(file)) continue
      let text
      try {
        if (fs.statSync(file).size > MAX_FILE) continue
        text = fs.readFileSync(file, 'utf8')
      } catch { continue }
      const lines = text.split('\n')
      const hits = []
      lines.forEach((line, index) => { if (regex.test(line)) hits.push([index + 1, line]) })
      if (!hits.length) continue
      console.log(path.relative(root, file) + `  (${hits.length} hits)`)
      for (const [number, line] of hits.slice(0, 20)) {
        if (shown++ >= maxLines) { console.log('  ... truncated'); process.exit(0) }
        console.log(`  ${number}: ${line.trim().slice(0, 220)}`)
      }
      if (hits.length > 20) console.log('  ... more hits in this file')
    }
  }
} else if (mode === 'cat') {
  printFile(resolve(rest[0]), Number(rest[1] || 1), Number(rest[2] || Infinity))
} else if (mode === 'log') {
  // Read-only view of one persisted session log: header, then the permission-related events in order.
  printLog(resolve(rest[0]), rest[1] ? rest[1].split(',') : [])
} else {
  console.error('usage: asar.cjs ls <dir> | grep <regex> <maxLines> <root>... | cat <file> [from] [to] | log <file> [type,type]')
  process.exit(2)
}

function printFile(file, from, to) {
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  console.log(`${file}  (${lines.length} lines)`)
  lines.forEach((line, index) => {
    const number = index + 1
    if (number >= from && number <= to) console.log(`${number}: ${line}`)
  })
}

function printLog(file, extraTypes) {
  const raw = fs.readFileSync(file)
  const text = file.endsWith('.zstd') ? zlib.zstdDecompressSync(raw).toString('utf8') : raw.toString('utf8')
  const wanted = new Set([...PERMISSION_TYPES, ...extraTypes])
  const lines = text.split('\n').filter((line) => line.trim() !== '')
  console.log(`${file}  (${lines.length} records)`)
  lines.forEach((line, index) => {
    let record
    try { record = JSON.parse(line) } catch { return }
    const type = record.type ?? record.kind
    if (index === 0) {
      const { meta, ...rest } = record
      console.log(`  #0 ${JSON.stringify({ ...rest, meta: { ...meta, systemPrompt: meta?.systemPrompt !== undefined ? '<omitted>' : undefined } }).slice(0, 900)}`)
      return
    }
    if (!wanted.has(type)) return
    console.log(`  #${index} ${JSON.stringify(record).slice(0, 400)}`)
  })
}
