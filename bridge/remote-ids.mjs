// The Remote Control session of each running Claude Code session, for the phone page's
// 'Claude 앱에서 열기' button (https://claude.ai/code/<id>, built by the plugin itself).
//
// Claude Code keeps one record per running process: <Claude folder>/sessions/<pid>.json, with
// `sessionId` (the session id the hooks carry) and, while Remote Control is on, `bridgeSessionId`
// (seen 2026-12-17, Claude Code 2.1.347). The file is Claude Code's own and not documented. It is
// only read, never written, and only pid, sessionId, bridgeSessionId, startedAt and the update
// times are kept. Next to each record lies <pid>.<hex>.key, a secret: its name never matches
// RECORD, so it is never opened or even looked at. Anything unexpected (no folder, another
// layout, a file being rewritten) means "nothing known": the phone page then shows no button.
// The ids stay in memory (bridge/server.mjs): never in state.json, a log or any other output.
// The same records tell whether a session still runs (running): for a turn held again after the
// bridge restarted (bridge/server.mjs, heldAgain).
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { uptime } from 'node:os'
import { join, resolve } from 'node:path'
import { samePath } from './title.mjs'

// The same check runs in the plugin before it builds the address: a fixed character set, so no
// '/', '?', '#', quote or scheme can get into the link.
export const REMOTE_ID = /^session_[A-Za-z0-9]{20,40}$/
const RECORD = /^\d{1,10}\.json$/
const MAX_BYTES = 64 * 1024
const MAX_FILES = 512
// A record started before this boot is left over from a crash or a forced restart. The slack
// covers the clock and os.uptime() not agreeing to the second.
const BOOT_SLACK_MS = 30_000

// A process that still runs. EPERM: it runs under another user, or it is a system, protected or
// elevated process, which can be a pid used again (the boot check in read() covers part of that).
// ESRCH: the file was left behind.
export function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

const time = (value, none = 0) => (typeof value === 'number' && Number.isFinite(value) ? value : none)

// What one record holds, or null when it does not count: pid equal to the file name and a session
// id. remote: its Remote Control id when it has one of the right shape, else null. Liveness and
// "listed" are checked at each read.
function entryOf(data, name) {
  const pid = data?.pid
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff || `${pid}.json` !== name) return null
  if (typeof data.sessionId !== 'string' || !data.sessionId) return null
  const remote = typeof data.bridgeSessionId === 'string' && REMOTE_ID.test(data.bridgeSessionId) ? data.bridgeSessionId : null
  return { pid, sessionId: data.sessionId, remote, at: time(data.statusUpdatedAt) || time(data.updatedAt), started: time(data.startedAt, null) }
}

// reader.read(listed) -> Map<session id, Remote Control id>, for the ids in `listed` only.
// dirs: the sessions folders to look in. alive and fs: for tests.
// A record is parsed again only when its time or size changed.
export function createRemoteIds(dirs, { alive = processAlive, fs = { lstatSync, readdirSync, readFileSync } } = {}) {
  const folders = []
  for (const dir of dirs ?? []) if (dir && !folders.some((known) => samePath(known, dir))) folders.push(resolve(dir))
  const cache = new Map() // file path -> { stamp, entry }

  function names(dir) {
    try {
      return fs.readdirSync(dir).filter((name) => RECORD.test(name))
    } catch {
      return []
    }
  }

  function record(path, name) {
    let stat
    try {
      stat = fs.lstatSync(path) // a link is not a record
    } catch {
      return null
    }
    if (!stat.isFile() || stat.size > MAX_BYTES) return null
    const stamp = `${stat.mtimeMs}:${stat.size}`
    const known = cache.get(path)
    if (known?.stamp === stamp) return known.entry
    try {
      const text = fs.readFileSync(path, 'utf8')
      if (text.length > MAX_BYTES) return known?.entry ?? null // grew since: try again next time
      const entry = entryOf(JSON.parse(text), name)
      cache.set(path, { stamp, entry })
      return entry
    } catch {
      return known?.entry ?? null // caught mid-write: keep what was read last
    }
  }

  // A record whose process started before this boot is one a crash, a forced restart or a blue
  // screen left behind: its pid may now belong to anything. A record without startedAt still
  // counts (an older layout). Not covered: a pid used again within one boot (it would take the
  // process's real creation time, against procStart), and a Windows shut down and power on with
  // Fast Startup, which probably keeps the uptime running (inference, not tried).
  const live = (entry, boot) => (entry.started === null || entry.started >= boot) && alive(entry.pid)
  const bootTime = () => Date.now() - uptime() * 1000 - BOOT_SLACK_MS

  function read(listed) {
    const ids = new Set(listed ?? [])
    const found = new Map() // session id -> entry
    if (!ids.size) return new Map()
    const boot = bootTime()
    const seen = new Set()
    for (const dir of folders) {
      for (const name of names(dir)) {
        if (seen.size >= MAX_FILES) break
        const path = join(dir, name)
        seen.add(path)
        const entry = record(path, name)
        if (!entry?.remote || !ids.has(entry.sessionId) || !live(entry, boot)) continue
        // Several live records for one session (resumed in another process): the newest counts.
        const other = found.get(entry.sessionId)
        if (!other || entry.at > other.at) found.set(entry.sessionId, entry)
      }
    }
    for (const path of cache.keys()) if (!seen.has(path)) cache.delete(path)
    return new Map([...found].map(([id, entry]) => [id, entry.remote]))
  }

  // Whether a Claude Code process that runs now names session `id` (true or false), or null when
  // no record of the known layout is there at all (a Claude Code that keeps none, or another
  // layout): then nothing can be told. After /clear, a resume into another conversation or quitting,
  // no running process names the old id.
  function running(id) {
    const boot = bootTime()
    let any = false
    let count = 0
    for (const dir of folders) {
      for (const name of names(dir)) {
        if (count++ >= MAX_FILES) return any ? false : null
        const entry = record(join(dir, name), name)
        if (!entry) continue
        any = true
        if (entry.sessionId === id && live(entry, boot)) return true
      }
    }
    return any ? false : null
  }

  return { read, running }
}
