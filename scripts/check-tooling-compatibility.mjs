import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join, relative } from 'node:path'

const require = createRequire(import.meta.url)
const match = require('nodemon/lib/monitor/match.js')
const matched = match(
  ['src/index.ts', 'README.md', 'docs/guide/installation.md'],
  ['src/**/*.ts', 'docs/**/*.md'],
  'ts,md'
)
const files = matched.result.map((file) => relative(process.cwd(), file))

assert.deepEqual(files, [join('src', 'index.ts'), join('docs', 'guide', 'installation.md')])
console.log(`nodemon matcher compatibility: ${files.length} expected files matched`)
