// Starting the bridge again when it has stopped without being asked to (Windows).
//
// Autostart starts the bridge only when the user signs in. A bridge that ends after that (a crash,
// or the job of the program that started it, bridge/detach.mjs) stayed off until the next sign-in
// or a start by hand: on 2026-12-16 the glasses could not reach the PC for over seven hours.
// So the event hook (bridge/event-hook.mjs), which runs on every Claude Code event and finds no
// bridge, starts it again in the background, when all of these hold:
//   - nothing listens on the bridge's port (connection refused): a program that answers there,
//     ours or not, is left alone;
//   - autostart is on for this port and data folder: the user wants it running whenever signed in;
//   - the user did not stop it (`session-pager stop`, or Ctrl+C in its window): revive.json says so;
//   - no try in the last minute (revive.json), so a bridge that cannot start is not started on
//     every tool call. The try is taken by one hook only, also when several find the bridge gone at
//     the same moment (every turn-end hook a restart woke: bridge/stop-hook.mjs): see takeTry.
// macOS and Linux are left to their own service managers (autostart there is not yet tried).
import { spawn } from 'node:child_process'
import { appendFileSync, closeSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { connect } from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { autostartPlan, autostartState } from './autostart.mjs'
import { writePrivate } from './config.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const REVIVE_FILE = 'revive.json'
export const TRIES_FOLDER = 'revive' // takeTry's files (bridge/config.mjs, STATE_FOLDERS)
export const REVIVE_EVERY_MS = 60_000

// { stopped: the user stopped it, at: the last try to start it again (ms) }
export function readRevive(dir) {
  try {
    const saved = JSON.parse(readFileSync(join(dir, REVIVE_FILE), 'utf8'))
    return { stopped: saved?.stopped === true, at: Number.isFinite(saved?.at) ? saved.at : 0 }
  } catch {
    return { stopped: false, at: 0 }
  }
}
function writeRevive(dir, change) {
  try {
    writePrivate(join(dir, REVIVE_FILE), JSON.stringify({ ...readRevive(dir), ...change }))
  } catch {}
}
// The user stopped the bridge (true) or started it (false).
export const markStopped = (dir, stopped) => writeRevive(dir, { stopped })
// A try to start it again counts as made now: setup, which stops an older copy and then asks
// whether to start the new one, keeps the hooks from starting it meanwhile (they find it 'recent').
export const markTried = (dir, at = Date.now()) => writeRevive(dir, { at })

// The try that follows the one of `at` (revive.json): whoever creates its file first (an exclusive
// create, which only one process can win) makes it. Every process that read the same `at` competes
// for the same file, and one that reads the `at` the winner wrote finds it 'recent' (above), so one
// start is made where all the waiting hooks found the bridge gone together (2026-12-18 review: 36
// starts in 5 rounds of 8 hooks, 5 due, when each read, checked and wrote revive.json by itself). A file left by a
// try whose `at` never reached revive.json (lost to a write at the same moment) is not waited on
// forever: a minute on, its `at` is moved on, and the next try goes ahead. Files older than ten
// minutes are removed. false: not this process's to make.
const TRY_FILE = /^\d+\.try$/
function takeTry(dir, at, now) {
  const tries = join(dir, TRIES_FOLDER)
  const file = join(tries, `${Math.max(0, Math.floor(at))}.try`)
  try {
    mkdirSync(tries, { recursive: true, mode: 0o700 })
    closeSync(openSync(file, 'wx', 0o600))
  } catch (error) {
    if (error.code !== 'EEXIST') return false
    try {
      if (now - statSync(file).mtimeMs >= REVIVE_EVERY_MS) writeRevive(dir, { at: now })
    } catch {}
    return false
  }
  try {
    for (const name of readdirSync(tries)) {
      if (!TRY_FILE.test(name)) continue
      const old = join(tries, name)
      if (now - statSync(old).mtimeMs > 10 * REVIVE_EVERY_MS) unlinkSync(old)
    }
  } catch {}
  return true
}

// 'refused': nothing listens there. 'open': something does. 'unknown': no answer in time, or
// another error.
export function probePort(port, timeoutMs = 500) {
  return new Promise((ok) => {
    const socket = connect({ host: '127.0.0.1', port })
    const done = (value) => {
      socket.destroy()
      ok(value)
    }
    socket.setTimeout(timeoutMs, () => done('unknown'))
    socket.on('connect', () => done('open'))
    socket.on('error', (error) => done(error.code === 'ECONNREFUSED' ? 'refused' : 'unknown'))
  })
}

// Whether to start the bridge again, and if so starts it. Returns what it decided:
// 'started', 'not-windows', 'running', 'stopped', 'recent' (also: another process makes this try),
// 'no-autostart'.
// state: the --state the hook was given (null: the default data folder).
export async function reviveIfDown({ port, dir, state = null, platform = process.platform, now = Date.now(), probe = probePort, autostart = {}, start = startInBackground }) {
  if (platform !== 'win32') return 'not-windows'
  if ((await probe(port)) !== 'refused') return 'running'
  const saved = readRevive(dir)
  if (saved.stopped) return 'stopped'
  if (now - saved.at < REVIVE_EVERY_MS) return 'recent'
  const plan = autostartPlan({ cli: join(HERE, 'cli.mjs'), port, state, dir, ...autostart })
  if (autostartState(plan) !== 'on') return 'no-autostart'
  if (!takeTry(dir, saved.at, Date.now())) return 'recent'
  writeRevive(dir, { at: now })
  try {
    appendFileSync(join(dir, 'bridge.log'), `${new Date(now).toISOString()} revive: no bridge on port ${port}, starting it again (autostart on)\n`, { mode: 0o600 })
  } catch {}
  start({ port, state })
  return 'started'
}

// `session-pager start --background`, which makes the bridge outside this hook's jobs
// (bridge/detach.mjs). This process waits for nothing: the hook ends at once.
function startInBackground({ port, state }) {
  const args = [join(HERE, 'cli.mjs'), 'start', '--background', '--port', String(port), ...(state ? ['--state', state] : [])]
  const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore', windowsHide: true })
  child.unref()
}
