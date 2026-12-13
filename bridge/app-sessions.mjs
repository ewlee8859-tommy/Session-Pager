// Which sessions the Claude desktop app has archived.
//
// The bridge drops a session when its SessionEnd hook arrives or after 12 hours without an event.
// Archiving a session whose process is alive does send SessionEnd (seen 2026-12-06 23:48, 1.5 s
// before the app wrote "archived"). A session whose process the app already stopped has nothing
// left to send: for that one the app's own record is the only word. One record per session:
//   %APPDATA%/Claude/claude-code-sessions/<account>/<organization>/local_<id>.json
// with `cliSessionId` (the session id the hooks carry) and `isArchived` (seen 2026-12-06).
// The file is the app's own and not documented. It is only read, never written, and only those
// two fields are used. Anything unexpected (no folder, another layout, a file being rewritten)
// means "nothing known", and the bridge then behaves as it did before.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const RECORD = /^local_.+\.json$/
const MAX_DEPTH = 3 // root / account / organization / record

// Seen on Windows only. Other systems: off until someone looks at where the app keeps it there.
export function appSessionsRoot(env = process.env, platform = process.platform) {
  return platform === 'win32' && env.APPDATA ? join(env.APPDATA, 'Claude', 'claude-code-sessions') : null
}

// reader.read() -> Map<cliSessionId, { archived, at }>, `at` = when the app last wrote the record.
// A record is parsed again only when its time or size changed.
export function createAppSessions(root) {
  const cache = new Map() // file path -> { stamp, id, archived, at }

  function walk(dir, depth, found) {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (depth < MAX_DEPTH) walk(path, depth + 1, found)
      } else if (entry.isFile() && RECORD.test(entry.name)) found.push(path)
    }
  }

  function record(path) {
    let stat
    try {
      stat = statSync(path)
    } catch {
      return null
    }
    const stamp = `${stat.mtimeMs}:${stat.size}`
    const known = cache.get(path)
    if (known?.stamp === stamp) return known
    try {
      const data = JSON.parse(readFileSync(path, 'utf8'))
      if (typeof data?.cliSessionId !== 'string' || !data.cliSessionId) return null
      const fresh = { stamp, id: data.cliSessionId, archived: data.isArchived === true, at: stat.mtimeMs }
      cache.set(path, fresh)
      return fresh
    } catch {
      return known ?? null // caught mid-write: keep what was read last
    }
  }

  function read() {
    const sessions = new Map()
    if (!root) return sessions
    const found = []
    walk(root, 1, found)
    const live = new Set(found)
    for (const path of cache.keys()) if (!live.has(path)) cache.delete(path)
    for (const path of found) {
      const r = record(path)
      if (!r) continue
      // Two records for one session id: the one written last counts.
      const other = sessions.get(r.id)
      if (!other || r.at > other.at) sessions.set(r.id, { archived: r.archived, at: r.at })
    }
    return sessions
  }

  return { read }
}

// A session the app archived leaves the glasses. One still sending events more than `graceMs`
// after the app wrote "archived" is running somewhere else under the same id (a terminal that
// resumed it): that one stays.
export function archivedIds(sessions, records, graceMs = 60_000) {
  const ids = []
  for (const s of sessions) {
    const r = records.get(s.id)
    if (r?.archived && s.at <= r.at + graceMs) ids.push(s.id)
  }
  return ids
}
