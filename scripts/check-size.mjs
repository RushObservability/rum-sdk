// Bundle budget (gzip level 9, like gzip-size). Fails `npm test` when exceeded.
import { readFileSync } from 'node:fs'
import { gzipSync } from 'node:zlib'

const budgets = { 'dist/index.js': 10_240, 'dist/rush-rum.global.js': 14_336 }
let failed = false
for (const [file, limit] of Object.entries(budgets)) {
  const size = gzipSync(readFileSync(file), { level: 9 }).length
  const ok = size <= limit
  failed ||= !ok
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${file}: ${size} B gzip (budget ${limit} B)`)
}
process.exit(failed ? 1 : 0)
