// Status-line wrapper. Claude Code runs this instead of the original status-line command:
// it copies the plan usage (`rate_limits`) to the bridge and prints whatever the original
// command prints, so the visible status line does not change.
// The original command is kept in statusline-original.json in the bridge's state folder by install.mjs.
//   node statusline.mjs [--state <dir>] [--port <n>]   (install.mjs adds them when they are not the defaults)
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { askBridge, stateDir } from './config.mjs'

const arg = (name) => {
  const i = process.argv.indexOf(name)
  return i > -1 ? process.argv[i + 1] : undefined
}
const STATE_DIR = arg('--state') ? resolve(arg('--state')) : stateDir()
const PORT = Number(arg('--port') ?? process.env.SESSION_PAGER_PORT ?? 4177)

function readStdin() {
  return new Promise((ok) => {
    const parts = []
    process.stdin.on('data', (d) => parts.push(d))
    process.stdin.on('end', () => ok(Buffer.concat(parts)))
    process.stdin.on('error', () => ok(Buffer.concat(parts)))
  })
}

// Best effort, at most 400 ms: the status line must never wait on the bridge. Sent only to a
// bridge that proves itself first (bridge/config.mjs, askBridge).
const postStatus = (body) => askBridge({ port: PORT, path: '/status', input: body, dir: STATE_DIR, timeout: 400 })

function runOriginal(input) {
  let original = null
  try {
    original = JSON.parse(readFileSync(join(STATE_DIR, 'statusline-original.json'), 'utf8')).statusLine?.command
  } catch {}
  if (typeof original !== 'string' || !original.trim()) return Promise.resolve()
  return new Promise((ok) => {
    const child = spawn(original, { shell: true, stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true })
    child.on('error', ok)
    child.on('exit', ok)
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

const input = await readStdin()
let status = null
try {
  status = JSON.parse(input.toString('utf8'))
} catch {}
// Only the fields the bridge uses leave this process.
const body = JSON.stringify({
  session_id: status?.session_id ?? null,
  session_name: status?.session_name ?? null,
  rate_limits: status?.rate_limits ?? null,
})
await Promise.all([postStatus(body), runOriginal(input)])
