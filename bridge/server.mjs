// Session Pager bridge: receives Claude Code hooks and status-line data on this PC and
// serves a small JSON API to the glasses plugin. Listens on 127.0.0.1 only. The phone reaches
// it through Tailscale Serve: the installed plugin straight to this port (a development build
// of the plugin goes through its dev server's /api proxy).
//
//   node bridge/server.mjs [--port 4177] [--state <dir>]    (`session-pager start` runs it too)
//
// Routes
//   POST /hook               Claude Code HTTP hooks (local callers only)
//   POST /status             status-line wrapper (local callers only)
//   POST /permission         PermissionRequest hook (local callers only); answers when the glasses
//                            decide, or 204 = no decision (the normal dialog stays as it is)
//                            (for a question answered there, the guard mark goes first)
//   POST /stop-wait          background Stop hook (local callers only); answers { text } when the
//                            glasses pick an answer to the turn's closing question, else 204
//                            (the session's guard mark goes first: bridge/guard-hook.mjs)
//   GET  /health             liveness, no data (with the proof below when asked)
//   GET  /api/snapshot?v=N   session list + usage; waits up to 25 s for a change after version N
//   GET  /api/session/<id>   one session with its last answer
//   POST /api/seen/<id>      mark a finished session as read
//   POST /api/seen-all       mark every finished session as read
//   POST /api/decide/<id>    answer a pending permission request from the glasses (owner only)
//   POST /api/approval-mode  turn glasses approval on or off (owner only)
//   POST /api/trace          what the glasses did (gesture and screen names only), for the log
//   GET  /api/hello          no key: "a Session Pager bridge is here" and its version (connection test)
//   POST /api/pair           no signature: the code shown on this PC and the phone's public key (owner only)
//   GET  /api/info           settings and what this phone may do
//   POST /api/settings       language, quick phrases, switches (owner only)
//   POST /api/unpair         this phone asks to be forgotten
//   POST /api/say/<id>       sends one of the stored quick phrases to a session whose turn ended (owner only)
//   GET  /api/history/<id>   the session's last few turns, from its transcript
//   POST /local/pair-code    a new pairing code (local callers only: `session-pager pair`)
//   POST /local/devices      paired phones            (local callers only)
//   POST /local/revoke       forget one paired phone  (local callers only)
//   POST /local/status       what the bridge is doing (local callers only)
//   POST /local/stop         stops a bridge started by `session-pager start` (local callers only)
// /local/* also needs the local token: a file in the data folder that only this PC's user reads.
// /health, /permission, /stop-wait and /local/* prove who answers when the caller sends a nonce
// (bridge/config.mjs, bridgeProof): the hooks and the session-pager command trust nothing else.
// /api/* is answered only under a name a browser cannot be tricked into (an address, localhost,
// a *.ts.net name): a web page that points its own name at 127.0.0.1 is turned away.
// /api/* needs a paired phone's signature in the `x-aw-auth` header (bridge/phone-auth.mjs):
// the phone signs each call with the private key it made at pairing; this PC keeps only the
// public key. The development key the QR link carries signs the same way; tools and tests may
// also send it as it is, in `x-aw-key`. "Owner only" also needs the owner's Tailscale login, which
// Tailscale Serve adds to every request. ?lang=ko|en picks the language of the labels.
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { appSessionsRoot, archivedIds, createAppSessions } from './app-sessions.mjs'
import { ASK_HOLD_MS, HOLD_MS, createApprovals } from './approvals.mjs'
import { AT_HEADER, LOCAL_HEADER, LOCAL_TOKEN_FILE, NONCE_HEADER, PROOF_HEADER, VERSION, bridgeProof, cleanSettings, createSettings, isNonce, keepPrivate, stateDir, workspaceRoot,
  writePrivate } from './config.mjs'
import { createDevices } from './devices.mjs'
import { markName, writeMark } from './guard-hook.mjs'
import { AUTH_HEADER, AUTH_VERSION, createChallenges, devSeed, parseAuth, phoneKeyPair, publicKey, verifySignature } from './phone-auth.mjs'
import { readHistory } from './history.mjs'
import { glassesLine, isLang, localizeItems, localizeSession, localizeSnapshot } from './i18n.mjs'
import { phoneOnlyReason } from './rules.mjs'
import { createStore } from './state.mjs'
import { answerLine } from './stop-hook.mjs'
import { tailnetLogin } from './tailscale.mjs'
import { WRAP_UP, askPhoneOnlyReason, turnEndQuestion, wrapUpAsk } from './turn-ask.mjs'
import { claudeEnv, claudeRoots, savedClaudeDir, transcriptTitle } from './title.mjs'
import { claudeVersion, runUsageCommand, usageState, writeUsageOff } from './usage.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const WORKSPACE = resolve(HERE, '..', '..', '..')
export const STATE_DIR = stateDir() // the workspace's .state while developing, ~/.session-pager when installed
export const DEFAULT_PORT = 4177
const MAX_BODY = 4 * 1024 * 1024 // hooks from this PC: a tool's input can be long
const API_MAX_BODY = 64 * 1024 // a phone sends settings, a choice, a phrase, a trace line
const LONG_POLL_MS = 25_000
const TITLE_RETRY_MS = 60_000
const USAGE_EVERY_MS = 5 * 60_000 // every 5 minutes while the glasses watch
const USAGE_BACKOFF = [1, 3, 12] // after 0, 1, 2+ failures in a row: every 5, 15, 60 minutes
export const usageDelay = (everyMs, failures) => everyMs * USAGE_BACKOFF[Math.min(Math.max(failures, 0), USAGE_BACKOFF.length - 1)]
const WATCHING_MS = 2 * 60_000 // the glasses count as watching for this long after their last poll
const APPROVAL_WATCH_MS = 40_000 // a request is held for the glasses only if they polled this recently
const APP_EVERY_MS = 5000 // how often the desktop app's session records are checked for "archived"
const MAX_LOG = 1024 * 1024
const PAIR_TRIES_PER_MIN = 10
const BAD_KEY_DELAY_MS = 250

// The installed plugin runs in the phone's web view, on another origin than the bridge. The
// signature in the header is the credential (no cookies), so any origin may ask; without one it
// gets nothing but /api/hello and a pairing attempt that needs the code from this PC's screen.
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': `x-aw-key, ${AUTH_HEADER}, content-type`,
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Private-Network': 'true',
  'Access-Control-Max-Age': '600',
}

// A question the session asked with AskUserQuestion (bridge/rules.mjs let it through): the session
// goes on with the pick from the glasses as with a turn-end answer. So one about something risky
// stays on the PC (the turn-end word list, over all the glasses show of it), and the pick goes
// back only with a guard mark, which the session id must be able to name (bridge/guard-hook.mjs).
function questionReason(input) {
  if (!markName(input.session_id)) return '세션 ID 형식'
  const text = (value) => (typeof value === 'string' ? value : '')
  for (const q of input.tool_input.questions) {
    const options = q.options.flatMap((o) => (typeof o === 'string' ? [o] : [text(o?.label), text(o?.description)]))
    const reason = askPhoneOnlyReason([text(q?.header), text(q?.question)].join('\n'), options)
    if (reason) return reason
  }
  return null
}

// The tailnet login of this PC's own user. Tailscale Serve adds the caller's login to every
// request (and strips a copy the caller sent), so a decision must come from the same account.
// Compared in memory only: never logged, stored or sent anywhere.
export const tailscaleLogin = () => tailnetLogin()
// The wrap_up call's event can still be on its way when the turn's Stop hook asks (Claude Code
// does not wait for the event hooks): the Stop hook waits this long for it.
const WRAP_UP_WAIT_MS = 1500

// When the hook that sent a request started (bridge/config.mjs, AT_HEADER), or null when it
// did not say or the time cannot be one (a hook gives up within seconds of starting).
export function hookAt(req, now = Date.now()) {
  const at = Number(req.headers[AT_HEADER])
  return req.headers[AT_HEADER] && Number.isFinite(at) && at > now - 60_000 && at < now + 5_000 ? at : null
}
// A hook of this program always says when it started. A time that cannot be one (the PC slept
// between the hook's start and its request, or a clock is off) leaves the order of the events
// unknown. A request that says nothing (a caller from before 1.0.0, a test) is ordered as it
// arrives.
export const hookTimeBad = (req, now = Date.now()) => Boolean(req.headers[AT_HEADER]) && hookAt(req, now) === null

// The development pairing key lives only on this PC (.state is git-ignored) and in the QR link.
// An installed bridge has none (`key: null`): phones pair with a code and get their own key.
export function loadKey(dir = STATE_DIR) {
  const file = join(dir, 'key')
  if (existsSync(file)) return readFileSync(file, 'utf8').trim()
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const key = randomBytes(24).toString('base64url')
  writeFileSync(file, `${key}\n`, { mode: 0o600 })
  return key
}

function sameSecret(a, b) {
  const x = Buffer.from(String(a ?? ''))
  const y = Buffer.from(String(b ?? ''))
  return x.length === y.length && timingSafeEqual(x, y)
}

// The names /api/* answers under. Tailscale Serve keeps the name the phone asked for
// (<pc>.<tailnet>.ts.net); the simulator, the dev server and a LAN test use an address or
// localhost. Any other name is a web page that made its own name resolve to this PC (DNS
// rebinding): such a page could send any header, a made-up Tailscale login included.
// `extra`: names the owner allows on top (SESSION_PAGER_HOSTS, comma-separated).
export function knownHost(header, extra = []) {
  const host = String(header ?? '').trim().toLowerCase()
  if (!host || /[^a-z0-9.:\[\]-]/.test(host)) return false
  const name = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.replace(/:\d{1,5}$/, '')
  if (name === 'localhost' || name === '[::1]') return true
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(name)) return true
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net$/.test(name)) return true
  return extra.includes(name)
}
export const extraHosts = (env = process.env) => String(env.SESSION_PAGER_HOSTS ?? '').toLowerCase().split(',').map((name) => name.trim()).filter(Boolean)

const readBody = async (req, max = MAX_BODY) => (await readBytes(req, max)).toString('utf8')
function readBytes(req, max = MAX_BODY) {
  return new Promise((ok, fail) => {
    // A length that says too much is refused before anything is read (Node drops the unread
    // body after the answer).
    if (Number(req.headers['content-length'] ?? 0) > max) {
      fail(Object.assign(new Error('body too large'), { status: 413 }))
      return
    }
    const parts = []
    let size = 0
    const take = (chunk) => {
      size += chunk.length
      if (size <= max) return void parts.push(chunk)
      // Too much after all: keep nothing, let the rest run out, and answer 413 (closing the
      // connection now could lose that answer).
      parts.length = 0
      req.off('data', take)
      req.resume()
      fail(Object.assign(new Error('body too large'), { status: 413 }))
    }
    req.on('data', take)
    req.on('end', () => ok(Buffer.concat(parts)))
    req.on('error', fail)
  })
}

// dump: a folder to write every raw hook/status body to (debugging only; it holds prompts and answers).
// Only the development workspace uses it: an installed copy ignores it, whatever is asked.
// key: the development pairing key; null = paired phones only. An installed copy has none
// unless one is handed in: only the development workspace makes one by itself.
export async function startBridge({ port = DEFAULT_PORT, dir = STATE_DIR, key = workspaceRoot() ? loadKey(dir) : null, now, quiet = false, dump = process.env.SESSION_PAGER_DUMP, titleRoots = [...claudeRoots(), ...savedClaudeDir(dir)],
  // usageCheck: null turns the plan usage check off (tests, e2e). usageEnv: the environment it would
  // run in (bridge/usage.mjs, usageState). usageVersion: what `claude --version` says, for the record
  // left when the check turns itself off.
  usageCheck = () => runUsageCommand({ cwd: join(dir, 'usage-cwd'), env: claudeEnv(dir) }), usageEveryMs = USAGE_EVERY_MS, usageEnv = process.env,
  usageVersion = () => claudeVersion({ cwd: join(dir, 'usage-cwd'), env: claudeEnv(dir) }),
  // approvalLogin: async () => the owner's tailnet login; false = no login check (simulator, tests, never with --lan).
  approvalLogin = tailscaleLogin, approvalHoldMs = HOLD_MS, approvalWatchMs = APPROVAL_WATCH_MS, askHoldMs = ASK_HOLD_MS,
  // wrapUpWaitMs: how long a Stop hook waits for its turn's wrap_up call when none was noted yet.
  wrapUpWaitMs = WRAP_UP_WAIT_MS,
  // appSessions: the folder of the desktop app's session records (app-sessions.mjs); null = do not look.
  appSessions = appSessionsRoot(), appEveryMs = APP_EVERY_MS,
  // onStop: called for POST /local/stop (the command-line tool's `stop`); without it that route answers 404.
  onStop = null,
  // hosts: names /api/* also answers under, besides addresses, localhost and *.ts.net.
  hosts = extraHosts() } = {}) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  keepPrivate(dir)
  const localToken = randomBytes(32).toString('base64url')
  let tokenWritten = false // the hooks read it from the data folder to check the bridge's proof
  const dumpDir = workspaceRoot() && dump ? dump : null
  const store = createStore(now ? { now } : {})
  const settings = createSettings(dir)
  const devices = createDevices({ dir })
  const challenges = createChallenges({ now })
  // The development key signs as a phone of its own (bridge/phone-auth.mjs, devSeed).
  const devPair = key ? phoneKeyPair(devSeed(key)) : null
  const devSigner = devPair ? { device: null, key: publicKey(devPair.publicKey), id: devPair.id } : null
  // Something can answer on the glasses: a paired phone, or the development key.
  const phonePaired = () => devSigner !== null || devices.list().length > 0
  const stateFile = join(dir, 'state.json')
  const logFile = join(dir, 'bridge.log')
  try {
    store.load(JSON.parse(readFileSync(stateFile, 'utf8')))
  } catch {}

  // One older file is kept beside each log; a log never grows past MAX_LOG.
  function append(file, text) {
    try {
      if (existsSync(file) && statSync(file).size > MAX_LOG) renameSync(file, `${file}.1`)
      appendFileSync(file, text, { mode: 0o600 })
    } catch {}
  }
  // Event names, session ids and sizes only: no prompts or answers in the log.
  function log(line) {
    const text = `${new Date().toISOString()} ${line}\n`
    if (!quiet) process.stdout.write(text)
    append(logFile, text)
  }
  // The same line again and again (someone knocking): once a minute, with a count.
  const repeats = new Map()
  function logRepeated(line) {
    const seen = repeats.get(line) ?? { at: 0, count: 0 }
    seen.count += 1
    if (Date.now() - seen.at > 60_000) {
      log(seen.count > 1 ? `${line} (${seen.count} times)` : line)
      seen.at = Date.now()
      seen.count = 0
    }
    repeats.set(line, seen)
  }

  let saveTimer = null
  function scheduleSave() {
    clearTimeout(saveTimer)
    saveTimer = setTimeout(() => {
      try {
        writePrivate(stateFile, JSON.stringify(store.save()))
      } catch (error) {
        log(`save failed: ${error.message}`)
      }
    }, 500)
  }

  const waiters = new Set()
  function changed() {
    scheduleSave()
    const snap = snapshot()
    for (const w of waiters) w(snap)
    waiters.clear()
  }
  // A phone removed (on this PC, or by itself) gets nothing more: its long polls end at once.
  function forgetPhone(id) {
    if (!devices.revoke(id)) return false
    for (const w of [...waiters]) if (w.device === id) w(null)
    // The last phone gone: nothing can answer on the glasses any more.
    if (!phonePaired()) approvals.releaseHeld('no phone paired')
    return true
  }

  // Permission requests the glasses may answer. Every decision goes to audit.log
  // (time, outcome, session, project, command summary); bridge.log gets no command text.
  const auditFile = join(dir, 'audit.log')
  function audit(outcome, entry) {
    const where = entry.glasses ? 'glasses' : `phone-only(${entry.reason})`
    const picked = entry.picked ? ` -> ${entry.picked}` : ''
    append(auditFile, `${new Date().toISOString()} ${outcome} ${entry.sessionId.slice(0, 8)} ${entry.project} ${where} ${`${entry.summary}${picked}`.replace(/\s+/g, ' ')}\n`)
    log(`${entry.via === 'stop' ? 'turn-end ask' : 'permission'} ${outcome} ${entry.sessionId.slice(0, 8)} ${entry.tool} ${entry.glasses ? 'glasses' : 'phone-only'}`)
  }
  const approvals = createApprovals({ holdMs: approvalHoldMs, askHoldMs, audit, lang: () => settings.get().lang, onChange: () => {
    store.touch()
    changed()
  } })
  // A session whose closing question waits for the glasses sorts right after the ones that wait
  // for a tool approval, whatever its own state says (it reads as finished on the PC).
  // A finished or idle session already read leaves the list after the time set on the phone
  // (settings.doneHideHours); it comes back with its next event.
  const hidden = (s, nowMs, hideMs) => (s.state === 'done' || s.state === 'idle') && !s.unread && nowMs - s.at > hideMs
  // The stored phrases that can be sent. A phrase stored before the word list grew (review 14) is
  // refused when sent: it is not offered on the glasses, and no turn waits for it. It stays stored
  // (the settings page names it) rather than the settings going for one phrase.
  const sendable = () => settings.get().phrases.filter((p) => !askPhoneOnlyReason(p))
  function snapshot() {
    const snap = store.snapshot()
    const current = settings.get()
    const hideMs = current.doneHideHours * 60 * 60_000
    snap.sessions = snap.sessions.filter((s) => !hidden(s, snap.now, hideMs))
    const list = approvals.list()
    const asking = new Set(list.filter((a) => a.via === 'stop' && a.glasses).map((a) => a.sessionId))
    if (asking.size) {
      const rank = (s) => (s.state === 'approval' ? 0 : asking.has(s.id) ? 1 : 2)
      snap.sessions = snap.sessions.map((s, i) => [s, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([s]) => s)
    }
    // say: phrases the glasses may send, and the sessions whose ended turn still takes one.
    // endIds: the latest turn of each listed session once it has ended, held for a phrase or not
    // (review 12): 할 일 on the glasses names the turn whose answer it shows, and a phrase never
    // goes to a later turn.
    const say = glassesApproval && current.say
    const endIds = say ? Object.fromEntries(snap.sessions.filter((s) => turnEnds.has(s.id)).map((s) => [s.id, turnEnds.get(s.id).id])) : {}
    return { ...snap, approvals: list, glassesApproval, lang: current.lang, say, phrases: say ? sendable() : [], sayable: say ? approvals.sayable() : [], sayIds: say ? approvals.sayIds() : {}, endIds }
  }
  const hiddenCount = () => {
    const snap = store.snapshot()
    const hideMs = settings.get().doneHideHours * 60 * 60_000
    return snap.sessions.filter((s) => hidden(s, snap.now, hideMs)).length
  }
  let lastHidden = hiddenCount()

  // The "next step" question of the turn in progress, by session (the app's wrap_up tool call).
  // Used once, by that turn's Stop hook; a new prompt or the session's end drops it. The events
  // can arrive out of order (at: when each one's hook started): a new prompt drops only a
  // wrap_up made before it, and a wrap_up made before the last prompt is old.
  const wrapUps = new Map()
  // When a session last moved on (a new prompt, its end, a failed turn): the newest hook start of
  // one (at), the arrival number of the last one (seq), of the last without a time (untimed) and of
  // the last whose time could not be one (bad: hookTimeBad).
  const MOVES = new Set(['UserPromptSubmit', 'SessionEnd', 'StopFailure'])
  const movedOn = new Map()
  let moveSeq = 0
  const startedAt = Date.now() // moves before it are not known here
  let movesLost = false // movedOn was trimmed: a session's moves may be gone
  // What the trimmed records held, merged as if of one session (newest at, seq, untimed), and when
  // a trimmed last move whose time could not be one arrived (badAt). A session whose record went
  // and was made again by an older move that came late is not known to have stayed (review 16).
  const dropped = { at: -Infinity, seq: 0, untimed: 0, badAt: -Infinity }
  const wrapUpWaiters = new Map() // session id -> { at, resolve } of the Stop hook waiting for its wrap_up
  const stopTurns = new Map() // session id -> { at, seq } of the newest Stop hook here
  // session id -> { id, at } of its latest turn once it has ended (its Stop hook reached
  // /stop-wait): dropped when the session goes on (a new prompt, its end, a failed turn, an
  // answer or a phrase from the glasses). A held turn's entry takes the same id.
  const turnEnds = new Map()
  function turnGoesOn(id, at = null) {
    const end = turnEnds.get(id)
    if (!end || (at !== null && end.at !== null && at < end.at)) return
    turnEnds.delete(id)
    changed()
  }
  const keepNewest = (map, id, value) => {
    map.delete(id) // (newest last, for the trim)
    map.set(id, value)
    for (const old of map.keys()) {
      if (map.size <= 256) break
      const gone = map.get(old)
      map.delete(old)
      if (map !== movedOn) continue
      movesLost = true
      dropped.at = Math.max(dropped.at, gone.at)
      dropped.seq = Math.max(dropped.seq, gone.seq)
      dropped.untimed = Math.max(dropped.untimed, gone.untimed)
      if (gone.bad === gone.seq) dropped.badAt = Math.max(dropped.badAt, gone.badAt)
    }
  }
  function noteWrapUp(input, at = null, bad = false) {
    const id = typeof input?.session_id === 'string' ? input.session_id : ''
    if (!id) return
    const event = input.hook_event_name
    if (event === 'PreToolUse' && input.tool_name === WRAP_UP) {
      if (at !== null && at < (movedOn.get(id)?.at ?? -Infinity)) return
      const asked = { ...wrapUpAsk(input.tool_input), hookAt: at }
      wrapUps.set(id, asked)
      log(`next-step ${id.slice(0, 8)} question=${asked.ask ? 'yes' : 'no'} replies=${asked.labels.length} app-buttons=${asked.appButtons}`)
      wrapUpWaiters.get(id)?.resolve()
    } else if (MOVES.has(event)) {
      moveSeq += 1
      const was = movedOn.get(id)
      keepNewest(movedOn, id, { at: Math.max(at ?? -Infinity, was?.at ?? -Infinity), seq: moveSeq, untimed: at === null ? moveSeq : (was?.untimed ?? 0), bad: bad ? moveSeq : (was?.bad ?? 0), badAt: bad ? Date.now() : (was?.badAt ?? -Infinity) })
      turnGoesOn(id, at)
      // A Stop hook waiting for its turn's wrap_up: the session went on after it, decide now.
      const waiting = wrapUpWaiters.get(id)
      if (waiting && (at === null || waiting.at === null || at >= waiting.at)) waiting.resolve()
      const kept = wrapUps.get(id)
      if (at !== null && typeof kept?.hookAt === 'number' && at < kept.hookAt) return
      wrapUps.delete(id)
    }
  }
  // Did the session move on after the Stop hook `turn` started (or, for an event without a time,
  // arrive after it)?
  const movedAfter = (moved, turn) => {
    if (!moved) return false
    if (turn.at !== null && moved.at >= turn.at) return true
    return moved.untimed > turn.seq || (turn.at === null && moved.seq > turn.seq)
  }
  const movedSince = (id, turn) => movedAfter(movedOn.get(id), turn)
  // Could a trimmed move be one of any session after the Stop hook `turn` started? A trimmed last
  // move whose time could not be one started before it arrived here, so one that arrived before
  // the Stop hook started does not count.
  const droppedSince = (turn) => movesLost && (movedAfter(dropped, turn) || (turn.at !== null && dropped.badAt >= turn.at))
  // This turn's wrap_up question, or null when none comes within wrapUpWaitMs (or the session moves
  // on first). Taken once, and only by the newest Stop hook of the session (ours()).
  async function takeWrapUp(id, turn, ours) {
    // The session already went on: this turn's wrap_up is not coming, and one that is here belongs
    // to the next turn (its own Stop hook takes it).
    if (movedSince(id, turn)) return null
    if (!wrapUps.has(id) && wrapUpWaitMs > 0) {
      wrapUpWaiters.get(id)?.resolve() // an older Stop hook still waiting here: it is no longer ours
      await new Promise((ok) => {
        const waiter = {
          at: turn.at,
          resolve: () => {
            clearTimeout(timer)
            if (wrapUpWaiters.get(id) === waiter) wrapUpWaiters.delete(id)
            ok()
          },
        }
        const timer = setTimeout(waiter.resolve, wrapUpWaitMs)
        wrapUpWaiters.set(id, waiter)
      })
    }
    if (!ours() || movedSince(id, turn)) return null
    const asked = wrapUps.get(id) ?? null
    // Made after this Stop hook started: the next turn's (a turn calls wrap_up before it ends).
    if (asked && turn.at !== null && typeof asked.hookAt === 'number' && asked.hookAt > turn.at) return null
    wrapUps.delete(id)
    return asked
  }

  // On by default once the permission hook is installed; the glasses menu turns it off.
  const modeFile = join(dir, 'approval.json')
  let glassesApproval = true
  try {
    glassesApproval = JSON.parse(readFileSync(modeFile, 'utf8')).on !== false
  } catch {}

  // Asked once; if Tailscale did not answer, again at most once a minute.
  let ownerLogin = null
  let loginChecked = 0
  let loginAsking = null
  function refreshLogin() {
    if (approvalLogin === false || ownerLogin) return Promise.resolve()
    if (loginAsking) return loginAsking
    if (Date.now() - loginChecked < 60_000) return Promise.resolve()
    loginChecked = Date.now()
    loginAsking = Promise.resolve().then(approvalLogin).catch(() => null).then((login) => {
      ownerLogin = typeof login === 'string' && login ? login.toLowerCase() : null
      loginAsking = null
      if (!ownerLogin) log('tailscale login not found: glasses approval stays off')
    })
    return loginAsking
  }
  void refreshLogin()
  const fromOwner = (req) =>
    approvalLogin === false || (ownerLogin !== null && String(req.headers['tailscale-user-login'] ?? '').toLowerCase() === ownerLogin)

  // null = the glasses may answer this request; else why it is left to the PC or phone.
  let lastOwnerPoll = 0
  function phoneOnly(input) {
    if (!glassesApproval) return '안경 승인 꺼짐'
    if (approvalLogin !== false && !ownerLogin) return 'Tailscale 계정 확인 불가'
    if (Date.now() - lastOwnerPoll > approvalWatchMs) return '안경이 연결되기 전에 온 요청'
    const reason = phoneOnlyReason(input.tool_name, input.tool_input, input.cwd)
    return reason || input.tool_name !== 'AskUserQuestion' ? reason : questionReason(input)
  }

  // Session titles from transcripts: for a session still without a name (at most once a
  // minute), and after every answer (the app may have renamed it). Runs after the hook reply.
  const titleChecked = new Map()
  async function lookUpTitle(input) {
    const id = typeof input?.session_id === 'string' ? input.session_id : ''
    if (!id || input.hook_event_name === 'SessionEnd') return
    const last = titleChecked.get(id) ?? 0
    const due = input.hook_event_name === 'Stop' || (!store.named(id) && Date.now() - last >= TITLE_RETRY_MS)
    if (!due) return
    titleChecked.set(id, Date.now())
    const title = await transcriptTitle(input.transcript_path, titleRoots)
    if (title && store.applyTitle(id, title)) changed()
  }

  // A session archived in the desktop app leaves the list as if it had ended, whether or not a
  // SessionEnd hook came with the archive.
  const appRecords = createAppSessions(appSessions)
  function dropArchived() {
    let records
    try {
      records = appRecords.read()
    } catch (error) {
      return log(`app sessions unreadable: ${error.message}`)
    }
    for (const id of archivedIds(store.snapshot().sessions, records)) {
      const input = { hook_event_name: 'SessionEnd', session_id: id }
      const updated = store.applyHook(input)
      log(`archived in app ${id.slice(0, 8)}${updated ? ' *' : ''}`)
      noteWrapUp(input)
      approvals.sessionEvent(input)
      titleChecked.delete(id)
      if (updated) changed()
    }
  }

  // Plan usage while the glasses watch: right after they connect, then every usageEveryMs
  // (longer after failures in a row). usageCheck = null turns it off (tests, e2e).
  // It turns itself off for good when a run reached the model (cost or turns): the data folder
  // keeps that (usage-off.json), so a restart does not run it again; `session-pager usage on`
  // removes it. It does not run where Claude Code is billed by the token or through a cloud
  // provider (bridge/usage.mjs, usageState): such accounts have no plan usage lines.
  let lastPoll = 0
  let lastUsage = 0
  let usageRunning = false
  let usageFailures = 0
  let usageHeld = null // the off record, when the data folder could not keep it
  let usageOffLogged = null
  const usageNow = () => usageState(dir, usageEnv, usageHeld)
  async function checkUsage() {
    if (!usageCheck || usageRunning || Date.now() - lastPoll > WATCHING_MS) return
    if (Date.now() - lastUsage < usageDelay(usageEveryMs, usageFailures)) return
    const state = usageNow()
    if (!state.on) {
      const why = state.detail ?? state.reason
      if (usageOffLogged !== why) log(`usage check off (${why})`)
      usageOffLogged = why
      return
    }
    usageOffLogged = null
    usageRunning = true
    lastUsage = Date.now()
    try {
      const usage = await usageCheck()
      usageFailures = 0
      if (store.applyUsage(usage)) changed()
      log(`usage ${usage.fiveHour?.percent ?? '-'}% / ${usage.weekly?.percent ?? '-'}%`)
    } catch (error) {
      if (error?.reachedModel) {
        const off = { reason: 'model', at: new Date().toISOString(), claudeVersion: await Promise.resolve().then(usageVersion).catch(() => null) }
        try {
          writeUsageOff(dir, off)
        } catch {
          usageHeld = off
        }
        log('usage check turned off: the command reached the model (session-pager usage on turns it back on)')
      } else {
        usageFailures += 1
        log(`usage check failed: ${error?.message ?? error}${usageFailures > 1 ? ` (${usageFailures} in a row)` : ''}`)
      }
    } finally {
      usageRunning = false
    }
  }

  // res.awNonce: the caller asked for the proof (bridge/config.mjs, bridgeProof).
  const send = (res, status, body, headers = {}) => {
    const text = body === undefined ? '' : JSON.stringify(body)
    const proof = res.awNonce ? { [PROOF_HEADER]: bridgeProof(localToken, res.awNonce, text) } : {}
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...(res.awCors ? CORS : {}), ...proof, ...headers })
    res.end(text)
  }
  const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms))

  // Pairing attempts and wrong keys, counted for everyone together (behind Tailscale Serve every
  // caller has the same address). A phone's key is 256 random bits; the six-digit code is what
  // needs the limit, and it also dies after five wrong tries (bridge/devices.mjs).
  let pairTries = []
  let badKeys = 0
  let badKeysLogged = 0
  function pairAllowed() {
    const t = Date.now()
    pairTries = pairTries.filter((at) => t - at < 60_000)
    if (pairTries.length >= PAIR_TRIES_PER_MIN) return false
    pairTries.push(t)
    return true
  }
  async function badKey(res) {
    badKeys += 1
    if (Date.now() - badKeysLogged > 60_000) {
      log(`requests with a wrong key: ${badKeys} so far`)
      badKeysLogged = Date.now()
    }
    await sleep(BAD_KEY_DELAY_MS)
    return send(res, 401, { error: 'pairing key' })
  }

  // What the settings page shows. `device` = the paired phone asking (null with the development key).
  // refusedPhrases: stored phrases the glasses never offer (see sendable).
  const info = (req, device) => {
    const current = settings.get()
    return {
      app: 'session-pager', version: VERSION, lang: current.lang, say: current.say, phrases: current.phrases, customPhrases: current.customPhrases,
      refusedPhrases: current.phrases.filter((p) => askPhoneOnlyReason(p)),
      doneHideHours: current.doneHideHours, glassesApproval, owner: fromOwner(req), loginKnown: approvalLogin === false || ownerLogin !== null,
      device: device ? { id: device.id, name: device.name } : null, devices: devices.list().length,
    }
  }

  // Hooks and the status line come from Claude Code on this PC. Refuse anything a
  // browser could send (Origin header, non-JSON) or a rebound host name could reach.
  function localOnly(req) {
    const host = (req.headers.host ?? '').toLowerCase()
    const okHost = host === `127.0.0.1:${actualPort}` || host === `localhost:${actualPort}`
    const json = (req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')
    // Tailscale Serve and other proxies mark what they pass on: such a request is not local.
    const proxied = req.headers['x-forwarded-for'] || req.headers['x-forwarded-host'] || req.headers['tailscale-user-login']
    return okHost && json && !req.headers.origin && !proxied
  }

  let actualPort = port
  let funnelLogged = 0
  // One request. Whatever goes wrong in it is answered and logged: it never ends the bridge.
  const handleRequest = async (req, res) => {
    let url
    try {
      url = new URL(req.url ?? '/', 'http://bridge')
    } catch {
      // A request target that is no URL path (`//x:99999`, say).
      res.writeHead(400)
      return res.end()
    }
    const path = url.pathname
    res.awCors = path.startsWith('/api/')
    // Only this PC's own callers get the proof; it is never sent to the phone.
    const nonce = req.headers[NONCE_HEADER]
    if (isNonce(nonce) && (path === '/health' || path === '/permission' || path === '/stop-wait' || path.startsWith('/local/'))) res.awNonce = nonce
    try {
      // Tailscale Funnel would put this bridge on the public internet. Tailscale marks what it
      // passes on that way (and strips a copy a caller sent): none of it is served.
      if (req.headers['tailscale-funnel-request']) {
        if (Date.now() - funnelLogged > 60_000) {
          funnelLogged = Date.now()
          log('refused a request that came through Tailscale Funnel (turn Funnel off for this port)')
        }
        return send(res, 403, { error: 'not over funnel' })
      }
      if (req.method === 'GET' && path === '/health') return send(res, 200, { ok: true, version: store.version() })

      // Local tools on this PC (bridge/cli.mjs): pairing codes and paired phones.
      if (req.method === 'POST' && path.startsWith('/local/')) {
        if (!localOnly(req)) return send(res, 403, { error: 'local JSON only' })
        // Only this PC's own user: whoever can read the token in the data folder.
        if (!sameSecret(req.headers[LOCAL_HEADER], localToken)) {
          logRepeated(`${path} refused: no local token`)
          return send(res, 403, { error: 'local token' })
        }
        let body
        try {
          body = JSON.parse((await readBody(req)) || '{}')
        } catch {
          return send(res, 400, { error: 'bad json' })
        }
        if (path === '/local/pair-code') {
          const issued = devices.startPairing()
          log('pairing code issued') // the code itself is shown by the tool that asked, never logged
          return send(res, 200, issued)
        }
        if (path === '/local/devices') return send(res, 200, { devices: devices.list() })
        if (path === '/local/revoke') {
          const ok = forgetPhone(String(body.id ?? ''))
          if (ok) log(`paired phone removed ${String(body.id).slice(0, 12)}`)
          return send(res, 200, { ok })
        }
        if (path === '/local/status') {
          await refreshLogin()
          const current = settings.get()
          return send(res, 200, {
            app: 'session-pager', version: VERSION, port: actualPort, state: dir, lang: current.lang, say: current.say, doneHideHours: current.doneHideHours,
            glassesApproval, loginKnown: approvalLogin === false || ownerLogin !== null, devKey: Boolean(key), devices: devices.list(),
            sessions: store.snapshot().sessions.length, glassesSeenMsAgo: lastPoll ? Date.now() - lastPoll : null, pairing: devices.pairingActive(),
            usage: usageCheck ? usageNow() : { on: false, reason: 'none' },
          })
        }
        if (path === '/local/stop' && onStop) {
          log('stop asked by the local tool')
          send(res, 200, { ok: true })
          return void setTimeout(onStop, 50)
        }
        return send(res, 404, { error: 'not found' })
      }

      if (req.method === 'POST' && (path === '/hook' || path === '/status')) {
        if (!localOnly(req)) return send(res, 403, { error: 'local JSON only' })
        const raw = await readBody(req)
        let input
        try {
          input = JSON.parse(raw)
        } catch {
          return send(res, 400, { error: 'bad json' })
        }
        if (dumpDir) {
          mkdirSync(dumpDir, { recursive: true })
          writeFileSync(join(dumpDir, `${Date.now()}-${path === '/hook' ? input.hook_event_name : 'status'}.json`), raw)
        }
        const at = path === '/hook' ? hookAt(req) : null
        const updated = path === '/hook' ? store.applyHook(input, at) : store.applyStatus(input)
        log(`${path === '/hook' ? input.hook_event_name : 'status'} ${String(input.session_id ?? '').slice(0, 8)} ${raw.length}B${path === '/status' ? (input.rate_limits ? ' limits' : ' no-limits') : ''}${updated ? ' *' : ''}`)
        if (updated) changed()
        if (path === '/hook') {
          noteWrapUp(input, at, hookTimeBad(req))
          approvals.sessionEvent(input, at) // the session moved on: its pending requests are over
          void lookUpTitle(input)
        }
        // Empty 2xx body = no decision: the session carries on exactly as without the hook.
        res.writeHead(200)
        return res.end()
      }

      // The PermissionRequest hook (bridge/permission-hook.mjs) waits here for the glasses.
      // 204 = no decision: Claude Code's own dialog decides, exactly as without the hook.
      if (req.method === 'POST' && path === '/permission') {
        if (!localOnly(req)) return send(res, 403, { error: 'local JSON only' })
        // Without the token in the data folder the hook could not check this bridge's answer.
        if (!tokenWritten) {
          res.writeHead(204)
          return res.end()
        }
        let input
        try {
          input = JSON.parse(await readBody(req))
        } catch {
          return send(res, 400, { error: 'bad json' })
        }
        if (input?.hook_event_name !== 'PermissionRequest' || typeof input.session_id !== 'string') {
          res.writeHead(204)
          return res.end()
        }
        await refreshLogin()
        // Answered on the PC while the login was looked up: the hook is gone, nothing to show.
        if (res.destroyed) return
        const reason = phoneOnly(input)
        const at = hookAt(req)
        const { entry, wait } = approvals.add(input, { glasses: !reason, reason, hookAt: at })
        audit('requested', entry)
        // The session list shows it as waiting: '승인 대기' for a tool, '입력 대기' for a question.
        if (store.applyHook({ session_id: input.session_id, cwd: input.cwd, hook_event_name: 'Notification',
          notification_type: entry.kind === 'question' ? 'elicitation_dialog' : 'permission_prompt', message: entry.summary }, at, { held: true })) changed()
        // The hook went away first (answered on the PC, or its own timeout): nothing left to decide.
        res.on('close', () => {
          if (!res.writableEnded) approvals.release(entry.id, 'hook ended')
        })
        const output = await wait
        if (res.destroyed) return
        // A question answered on the glasses: from here until the user types in this session, the
        // guard (bridge/guard-hook.mjs) denies what the glasses could not approve as a command. The
        // mark goes first; without it the session would go on with the answer unguarded, so the
        // PC's dialog decides.
        if (output && entry.kind === 'question' && output.hookSpecificOutput?.decision?.behavior === 'allow' && !writeMark(dir, input.session_id, 'answer')) {
          log(`permission ${input.session_id.slice(0, 8)} the guard mark could not be written: no decision`)
          res.writeHead(204)
          return res.end()
        }
        if (output) return send(res, 200, output)
        res.writeHead(204)
        return res.end()
      }

      // The background Stop hook (bridge/stop-hook.mjs) waits here when its turn ended with a
      // question. 200 { text } = the owner's pick on the glasses (the hook wakes the session with
      // it); 204 = nothing to do. Unlike a permission request, nothing on the PC waits for this,
      // so the question is kept even while the glasses are away.
      if (req.method === 'POST' && path === '/stop-wait') {
        if (!localOnly(req)) return send(res, 403, { error: 'local JSON only' })
        if (!tokenWritten) {
          res.writeHead(204)
          return res.end()
        }
        let input
        try {
          input = JSON.parse(await readBody(req))
        } catch {
          return send(res, 400, { error: 'bad json' })
        }
        const none = () => {
          res.writeHead(204)
          res.end()
        }
        if (input?.hook_event_name !== 'Stop' || typeof input.session_id !== 'string') return none()
        const id = input.session_id
        const short = id.slice(0, 8)
        // An answer goes on only with its mark for the guard (below), which the session id names.
        if (!markName(id)) {
          log('stop-wait a session id that cannot name a guard mark: nothing')
          return none()
        }
        const turn = { at: hookAt(req), seq: moveSeq, bad: hookTimeBad(req) }
        const at = turn.at
        // Two Stop hooks of one session close together: only the newest turn may ask.
        const newest = stopTurns.get(id)
        if (newest && at !== null && newest.at !== null && at < newest.at) {
          log(`stop-wait ${short} an older turn's: nothing`)
          return none()
        }
        keepNewest(stopTurns, id, turn)
        // The order of this turn's end and the session's last move cannot be told: a time one of
        // their hooks gave could not be one (review 14). A queued next prompt may have come first,
        // so this end is not named and takes no phrase; a question keeps only its own options.
        // A turn that ended before this bridge started may have been followed by a prompt the old
        // bridge got, whatever moves of the session reached this one since: a late older one says
        // nothing about that (review 15 and 16: after a restart a stale end was named and took a
        // phrase). The same once moves were trimmed: for a session with no move known, and while
        // a trimmed move may be newer than this end (the session's record may have gone and been
        // made again by a late older move). Decided once: a move that comes during the wait for
        // the wrap_up does not make the order known again (review 16: the end was then held
        // without being named). A Stop hook that says no time is ordered as it arrives: after all
        // the old bridge got.
        let unknownOrder = false
        const unordered = () => {
          if (unknownOrder) return true
          const moved = movedOn.get(id)
          unknownOrder = turn.bad || (turn.at !== null && turn.at < startedAt) || (moved ? moved.bad === moved.seq : movesLost) || droppedSince(turn)
          return unknownOrder
        }
        // This turn has ended, whatever is decided below: the glasses bind 할 일 to this id. Not
        // when the session went on before this hook got here (its next prompt came first).
        const endId = randomBytes(9).toString('base64url')
        if (!movedSince(id, turn) && !unordered()) {
          keepNewest(turnEnds, id, { id: endId, at })
          changed()
        }
        const ours = () => stopTurns.get(id) === turn
        res.on('close', () => {
          if (ours()) stopTurns.delete(id)
        })
        const wrapUp = await takeWrapUp(id, turn, ours)
        if (res.destroyed) return
        const asked = turnEndQuestion(input, wrapUp, settings.get().lang)
        await refreshLogin()
        // While this hook waited: a newer turn's Stop hook took over, or the session went on (its
        // next prompt, its end, a failed turn). Then this turn's question is no longer open.
        if (!ours()) {
          log(`stop-wait ${short} a newer turn ended: nothing`)
          return none()
        }
        if (movedSince(id, turn)) {
          if (turnEnds.get(id)?.id === endId) {
            turnEnds.delete(id)
            changed()
          }
          approvals.endAsks(id, 'session moved on')
          log(`stop-wait ${short} the session moved on: nothing`)
          return none()
        }
        // Its order became unknown while it waited (moves were trimmed meanwhile): no longer
        // named, as it would not have been had that been so when it came.
        if (unordered() && turnEnds.get(id)?.id === endId) {
          turnEnds.delete(id)
          changed()
        }
        // No phone paired: nothing can answer on the glasses (a phone paired later answers the
        // turns that end after it).
        const off = !glassesApproval ? '안경 승인 꺼짐' : !phonePaired() ? '연결된 폰 없음' : approvalLogin !== false && !ownerLogin ? 'Tailscale 계정 확인 불가' : null
        // A question whose text or end names something risky is left to the PC (turnEndQuestion):
        // its options are not offered on the glasses. The phrases are, on every turn, a risky one
        // too (owner 2026-12-08 and 2026-12-13: "빠른 글은 무조건 열어 놓아라", to stop a session,
        // say). A phrase cannot approve the risky work: the phrases themselves never name it
        // (sendable), and the guard (guard-hook.mjs) holds such commands until the user types in
        // that session.
        const question = asked && !asked.skip ? asked : null
        const leftToPc = asked?.skip ? ` (question left to the PC: ${asked.skip})` : ''
        // No question: the turn stays open for a phrase from the glasses ("말 보내기") when that
        // is on and there is a phrase to send. Also while the glasses are away, as a question is
        // (owner 2026-12-08: a phrase in every situation): the glasses put on later can still send
        // the next request to a session that stopped.
        const noPhrase = question || off ? null
          : unordered() ? 'order unknown'
            : !settings.get().say ? 'phrases off'
              : !sendable().length ? 'no phrases'
                : null
        if (off || (!question && noPhrase)) {
          // A new turn ended: whatever this session asked before is no longer the open question.
          approvals.endAsks(input.session_id, 'new turn ended')
          log(`stop-wait ${short} ${off ? `left to the PC (${off})` : `no question, no phrase (${noPhrase})${leftToPc}`}`)
          return none()
        }
        const { entry, wait } = question ? approvals.addAsk(input, question, { hookAt: at, noSay: unordered() ? '순서를 알 수 없는 턴 끝' : null, id: endId }) : approvals.addOpen(input, { hookAt: at, id: endId })
        if (question) audit('requested', entry)
        else log(`stop-wait ${short} open for a phrase${leftToPc}`)
        // The hook went away first (its own timeout, or the session closed): nothing left to pick.
        res.on('close', () => {
          if (!res.writableEnded) approvals.release(entry.id, 'hook ended')
        })
        const output = await wait
        if (res.destroyed) return
        if (!output) return none()
        // A line the Stop hook would not pass on (bridge/i18n.mjs builds none: one line within
        // MAX_LINE) reaches no session, so it leaves no mark.
        if (answerLine(output) === null) {
          log(`stop-wait ${short} a line the Stop hook would not pass on: nothing`)
          return none()
        }
        // From here until the user types in this session, the guard (bridge/guard-hook.mjs) denies
        // what the glasses could not approve as a command. The mark goes first; without it the
        // session would go on with the answer unguarded, so it gets nothing.
        if (!writeMark(dir, id, glassesLine(output.text)?.kind ?? 'answer')) {
          log(`stop-wait ${short} the guard mark could not be written: nothing`)
          return none()
        }
        return send(res, 200, output)
      }

      if (path.startsWith('/api/')) {
        if (!knownHost(req.headers.host, hosts)) {
          logRepeated('refused a request made under an unknown host name')
          return send(res, 403, { error: 'host' })
        }
        if (req.method === 'OPTIONS') {
          res.writeHead(204, CORS)
          return res.end()
        }
        // Without a key: is a bridge here (and a challenge for the phone to sign with), and pairing.
        if (req.method === 'GET' && path === '/api/hello') {
          return send(res, 200, { app: 'session-pager', version: VERSION, pairing: devices.pairingActive(), auth: AUTH_VERSION, challenge: challenges.issue() })
        }
        if (req.method === 'POST' && path === '/api/pair') {
          await refreshLogin()
          if (!fromOwner(req)) {
            logRepeated("pair refused: not the owner's Tailscale login")
            return send(res, 403, { error: 'owner' })
          }
          // Counted after the owner check: someone else in the tailnet cannot use up the tries.
          if (!pairAllowed()) return send(res, 429, { error: 'slow down' })
          let body
          try {
            body = JSON.parse((await readBody(req, API_MAX_BODY)) || '{}')
          } catch (error) {
            return send(res, error.status ?? 400, { error: error.status ? 'too large' : 'bad json' })
          }
          // The 0.1 plugin asks for a key this PC makes; this one sends its own public key.
          if (typeof body.key !== 'string') {
            logRepeated('a phone tried to pair without its own key: the plugin on it needs an update')
            return send(res, 426, { error: 'update the plugin' })
          }
          const result = devices.pair({ code: body.code, name: body.name, key: body.key, proof: body.proof })
          log(`pair ${result.ok ? `ok ${result.device.id}` : result.error}`)
          if (!result.ok) return send(res, result.error === 'wrong' ? 403 : result.error === 'key' ? 400 : 409, { error: result.error })
          return send(res, 200, { device: { id: result.device.id, name: result.device.name }, lang: settings.get().lang })
        }

        // A paired phone is the owner's (pairing needs the owner's login). A call that Tailscale
        // passes on under another account's login is refused first, before its header or body
        // is looked at: someone else in the tailnet gets nothing here, a good signature or not.
        const caller = req.headers['tailscale-user-login']
        if (approvalLogin !== false && caller !== undefined) {
          await refreshLogin()
          if (ownerLogin && String(caller).toLowerCase() !== ownerLogin) {
            logRepeated("refused a call made under another Tailscale login")
            return send(res, 403, { error: 'owner only' })
          }
        }
        // Everything else: a paired phone's signature (bridge/phone-auth.mjs). Who signed and
        // the challenge are checked from the header; only then is the body read (at most
        // API_MAX_BODY), once, because the signature covers it.
        let device = null
        let sent = ''
        const given = req.headers['x-aw-key']
        if (given !== undefined) {
          // The key itself: only the development key (tools and tests on this PC; an installed
          // bridge has none).
          if (!(key && sameSecret(given, key))) return badKey(res)
          if (req.method === 'POST') sent = await readBody(req, API_MAX_BODY)
        } else {
          const auth = parseAuth(req.headers[AUTH_HEADER])
          if (!auth) return badKey(res)
          const signer = devices.byKeyId(auth.keyId) ?? (devSigner?.id === auth.keyId ? devSigner : null)
          // No phone of this PC: the phone shows "pair again" (and keeps its key).
          if (!signer) return badKey(res)
          // A challenge this bridge did not give, gave before it restarted, or that ran out, or a
          // counter already used: the phone asks for a new challenge.
          if (!challenges.fresh(auth.challenge, auth.counter)) return send(res, 401, { error: 'challenge' })
          const bytes = req.method === 'POST' ? await readBytes(req, API_MAX_BODY) : Buffer.alloc(0)
          if (!verifySignature(signer.key, req.method, req.url, auth, bytes)) {
            // A phone this PC knows, but the call is not what it signed: something on the way
            // changed it, or someone made it up. The phone keeps its key and says so.
            logRepeated(`refused a call whose signature does not match phone ${signer.device?.id ?? 'dev'}`)
            return send(res, 401, { error: 'signature' })
          }
          // Removed while its body was on the way: nothing is done for it.
          if (signer.device && !devices.byId(signer.device.id)) return badKey(res)
          if (!challenges.take(auth.challenge, auth.counter)) return send(res, 401, { error: 'challenge' })
          device = signer.device
          sent = bytes.toString('utf8')
        }
        if (device) devices.touch(device)
        const asked = url.searchParams.get('lang')
        const lang = isLang(asked) ? asked : settings.get().lang

        if (req.method === 'GET' && path === '/api/info') {
          await refreshLogin()
          return send(res, 200, info(req, device))
        }
        if (req.method === 'POST' && path === '/api/unpair') {
          if (device && forgetPhone(device.id)) log(`paired phone left ${device.id}`)
          return send(res, 200, { ok: true })
        }
        if (req.method === 'GET' && path === '/api/snapshot') {
          if (Date.now() - lastPoll > WATCHING_MS) log('glasses connected')
          lastPoll = Date.now()
          if (fromOwner(req)) lastOwnerPoll = lastPoll
          void checkUsage()
          const since = Number(url.searchParams.get('v') ?? 0)
          const snap = snapshot()
          if (snap.version !== since) return send(res, 200, localizeSnapshot(snap, lang))
          // Long poll: answer on the next change or after LONG_POLL_MS with the same version.
          let done = false
          const finish = (s) => {
            if (done) return
            done = true
            clearTimeout(timer)
            waiters.delete(finish)
            // Removed while it waited: no more session text for it.
            if (device && !devices.byId(device.id)) return send(res, 401, { error: 'pairing key' })
            send(res, 200, localizeSnapshot(s, lang))
          }
          finish.device = device?.id ?? null
          const timer = setTimeout(() => finish(snapshot()), LONG_POLL_MS)
          waiters.add(finish)
          req.on('close', () => {
            done = true
            clearTimeout(timer)
            waiters.delete(finish)
          })
          return
        }
        if (req.method === 'POST' && path === '/api/trace') {
          // Gestures and screens as the real glasses report them: names and numbers, no session text.
          const text = sent.replace(/[^\w =:/.,+-]/g, '').slice(0, 160)
          if (text) log(`glasses: ${text}`)
          return send(res, 200, { ok: true })
        }
        if (req.method === 'POST' && path === '/api/seen-all') {
          if (store.markAllSeen()) changed()
          return send(res, 200, { ok: true })
        }
        if (req.method === 'POST' && (path.startsWith('/api/decide/') || path.startsWith('/api/say/') || path === '/api/approval-mode' || path === '/api/settings')) {
          await refreshLogin()
          if (!fromOwner(req)) {
            // The login itself is never logged, only that it did not match.
            log(`${path.split('/')[2]} refused: not the owner's Tailscale login`)
            return send(res, 403, { error: 'owner only' })
          }
          let body
          try {
            body = JSON.parse(sent || '{}')
          } catch {
            return send(res, 400, { error: 'bad json' })
          }
          if (path === '/api/approval-mode') {
            if (typeof body.on !== 'boolean') return send(res, 400, { error: 'on' })
            glassesApproval = body.on
            try {
              writePrivate(modeFile, `${JSON.stringify({ on: glassesApproval })}\n`)
            } catch {}
            log(`glasses approval ${glassesApproval ? 'on' : 'off'}`)
            if (!glassesApproval) approvals.releaseHeld('turned off')
            store.touch()
            changed()
            return send(res, 200, { ok: true, on: glassesApproval })
          }
          if (path === '/api/settings') {
            // A phrase that would be refused when sent is not stored either. One stored before the
            // word list grew stays as it is (it is not offered, sendable, and is refused when sent),
            // so the list around it can still change (review 15: with two of them stored the page
            // could remove neither, nor add another).
            const kept = settings.get().phrases
            const checked = cleanSettings(body, (phrase) => (kept.includes(phrase) ? null : askPhoneOnlyReason(phrase)))
            if (!checked.ok) return send(res, 400, { error: checked.error, detail: checked.detail })
            settings.set(checked.value)
            log(`settings changed: ${Object.keys(checked.value).join(', ') || 'nothing'}`)
            if (checked.value.say === false) approvals.releaseHeld('phrases turned off', { asks: false, open: true })
            else if (!sendable().length) approvals.releaseHeld('no phrases', { asks: false, open: true })
            store.touch()
            changed()
            return send(res, 200, info(req, device))
          }
          if (path.startsWith('/api/say/')) {
            const sessionId = path.slice('/api/say/'.length)
            if (!/^[\w-]{1,80}$/.test(sessionId)) return send(res, 404, { error: 'not found' })
            const current = settings.get()
            if (!glassesApproval || !current.say) return send(res, 409, { error: 'off' })
            // Only a phrase the owner stored on the settings page: the phone sends no free text.
            if (typeof body.text !== 'string' || !current.phrases.includes(body.text)) return send(res, 400, { error: 'phrase' })
            if (askPhoneOnlyReason(body.text)) return send(res, 409, { error: 'risky' })
            // The turn the glasses showed (plugins from 1.0.0 send it): a later turn takes none.
            if (body.entry !== undefined && (typeof body.entry !== 'string' || !/^[\w-]{1,40}$/.test(body.entry))) return send(res, 400, { error: 'entry' })
            const result = approvals.say(sessionId, body.text, body.entry ?? null)
            log(`say ${result.status} ${sessionId.slice(0, 8)}`)
            if (result.status !== 200) return send(res, result.status, { error: result.error })
            turnGoesOn(sessionId)
            if (store.wake(sessionId)) changed()
            return send(res, 200, { ok: true })
          }
          const id = path.slice('/api/decide/'.length)
          if (!/^[\w-]{1,40}$/.test(id)) return send(res, 404, { error: 'not found' })
          const result = approvals.decide(id, body)
          log(`decide ${result.status} ${id.slice(0, 6)} ${typeof body.choice === 'string' ? body.choice.slice(0, 8) : '?'}`)
          if (result.status !== 200) return send(res, result.status, { error: result.error })
          // Answered on the glasses: show the session as working again at once.
          if (result.entry.via === 'stop') turnGoesOn(result.entry.sessionId)
          const woke = result.entry.via === 'stop' ? store.wake(result.entry.sessionId) : store.resume(result.entry.sessionId)
          if (woke) changed()
          return send(res, 200, { ok: true })
        }
        const match = path.match(/^\/api\/(session|seen|history)\/([\w-]{1,80})$/)
        if (match && req.method === 'GET' && match[1] === 'session') {
          const s = store.session(match[2])
          return s ? send(res, 200, { now: Date.now(), session: localizeSession(s, lang) }) : send(res, 404, { error: 'no session' })
        }
        if (match && req.method === 'GET' && match[1] === 'history') {
          const file = store.transcript(match[2])
          const items = file ? await readHistory(file, titleRoots) : null
          // Removed while the transcript was read: no session text for it.
          if (device && !devices.byId(device.id)) return send(res, 401, { error: 'pairing key' })
          return items ? send(res, 200, { now: Date.now(), items: localizeItems(items, lang) }) : send(res, 404, { error: 'no history' })
        }
        if (match && req.method === 'POST' && match[1] === 'seen') {
          if (store.markSeen(match[2])) changed()
          return send(res, 200, { ok: true })
        }
      }
      return send(res, 404, { error: 'not found' })
    } catch (error) {
      log(`error ${req.method} ${path}: ${error.message}`)
      if (!res.headersSent) send(res, error.status ?? 500, { error: 'bridge error' })
    }
  }
  const server = createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      try {
        log(`error ${req.method}: ${error?.message ?? error}`)
        if (!res.headersSent) res.writeHead(500)
        res.end()
      } catch {}
    })
  })

  let watching = false
  const usageTimer = setInterval(() => {
    const now = Date.now() - lastPoll <= WATCHING_MS
    if (watching && !now) log('glasses stopped polling') // phone locked, app in the background, or Tailscale off
    watching = now
    void checkUsage()
  }, Math.min(30_000, usageEveryMs))
  // A held request needs someone looking at the glasses: when they stop polling, hand it back.
  const heldTimer = setInterval(() => {
    if (Date.now() - lastOwnerPoll > approvalWatchMs) approvals.releaseHeld('glasses went away', { asks: false })
  }, Math.min(5000, approvalWatchMs))
  const pruneTimer = setInterval(() => {
    let moved = store.prune()
    // A session that has just passed the hide time: the list the glasses hold is out of date.
    const nowHidden = hiddenCount()
    if (nowHidden !== lastHidden) {
      lastHidden = nowHidden
      moved = store.touch() || moved
    }
    if (moved) changed()
  }, 10 * 60 * 1000)
  const deviceTimer = setInterval(() => devices.flush(), 60_000)
  const appTimer = appSessions ? setInterval(dropArchived, appEveryMs) : null

  try {
    await new Promise((ok, fail) => {
      server.once('error', fail)
      server.listen(port, '127.0.0.1', ok)
    })
  } catch (error) {
    clearInterval(pruneTimer) // e.g. EADDRINUSE: leave nothing running
    clearInterval(deviceTimer)
    clearInterval(appTimer)
    clearInterval(usageTimer)
    clearInterval(heldTimer)
    throw error
  }
  actualPort = server.address().port
  // Written only now: a start that found the port taken must not replace the running bridge's token.
  try {
    writePrivate(join(dir, LOCAL_TOKEN_FILE), `${localToken}\n`)
    tokenWritten = true
  } catch (error) {
    log(`local token not written (${error.code ?? error.message}): the session-pager command and the waiting hooks cannot reach this bridge`)
  }
  log(`bridge listening on http://127.0.0.1:${actualPort}`)
  if (devices.dropped()) log(`forgot ${devices.dropped()} phone(s) paired by an older version: pair them again`)
  if (appSessions) dropArchived() // sessions archived while the bridge was off

  return {
    port: actualPort,
    key,
    localToken,
    store,
    approvals,
    settings,
    devices,
    // The PC process dying: stops listening and cuts every connection without telling anyone
    // (close() tells the glasses first). For tests; call close() afterwards to release the rest.
    drop() {
      server.close()
      server.closeAllConnections?.()
    },
    async close() {
      clearInterval(pruneTimer)
      clearInterval(deviceTimer)
      devices.flush()
      clearInterval(appTimer)
      clearInterval(usageTimer)
      clearInterval(heldTimer)
      approvals.close() // every waiting hook gets "no decision"
      clearTimeout(saveTimer)
      for (const w of waiters) w(snapshot())
      waiters.clear()
      await new Promise((ok) => server.close(ok))
      server.closeAllConnections?.()
    },
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const arg = (name) => {
    const i = process.argv.indexOf(name)
    return i > -1 ? process.argv[i + 1] : undefined
  }
  const port = Number(arg('--port') ?? DEFAULT_PORT)
  const dir = arg('--state') ? resolve(arg('--state')) : STATE_DIR
  // The development key exists only in the development workspace (startBridge's default).
  const bridge = await startBridge({ port, dir, ...(process.argv.includes('--no-dev-key') ? { key: null } : {}) })
  const stop = async () => {
    await bridge.close()
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}
