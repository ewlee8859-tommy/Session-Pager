// Where the bridge keeps its files, and the settings the phone page can change.
//
// Files (all on this PC only, never sent anywhere):
//   key            the development pairing key (development workspace only)
//   local-token    what this PC's own tools show the bridge (new at every start)
//   devices.json   paired phones: a name and the SHA-256 of each phone's key
//   settings.json  language, quick phrases and the switches below
//   usage-off.json there only while the plan usage check is off (bridge/usage.mjs)
//   guard/         a mark for each session that took an answer or a phrase from the glasses
//                  and has not had a typed prompt since (bridge/guard-hook.mjs)
//   state.json, bridge.log, audit.log, approval.json   as before
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { Agent, request } from 'node:http'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { osLang } from './i18n.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

// The version of this bridge: the package.json one folder up (the plugin in the development
// workspace, the package root in an installed copy).
export const VERSION = String(readJson(join(HERE, '..', 'package.json'))?.version ?? '0.0.0')

// Inside the development workspace the state stays in the workspace (.state is git-ignored).
// An installed copy keeps it in the user's home folder. SESSION_PAGER_STATE overrides both.
// here: the bridge folder of the copy that is asked about (this one unless another is named).
export function workspaceRoot(here = HERE) {
  const root = resolve(here, '..', '..', '..')
  return readJson(join(root, 'package.json'))?.name === 'evenhub-workspace' ? root : null
}

export function stateDir(env = process.env) {
  if (env.SESSION_PAGER_STATE) return resolve(env.SESSION_PAGER_STATE)
  const root = workspaceRoot()
  return root ? join(root, '.state', 'session-pager') : join(homedir(), '.session-pager')
}

// The data folder when nothing was asked for (no --state, no SESSION_PAGER_STATE).
export const defaultStateDir = () => stateDir({})

// The data folder a hook or a tool was pointed at: `--state <dir>` among its arguments, else
// the same default the bridge uses (bridge/install.mjs writes --state whenever that differs).
export function stateFromArgs(argv, env = process.env) {
  const at = argv.indexOf('--state')
  return at > -1 && argv[at + 1] ? resolve(argv[at + 1]) : stateDir(env)
}

// The data folder is for this PC's user only: another account on the same PC must not read
// the local token, the logs or the settings. New files are made that way (0600); this also
// tightens what an older version left behind. On Windows the user profile's own access
// rules do this, and chmod changes nothing there.
export const STATE_FILES = ['key', 'local-token', 'devices.json', 'settings.json', 'state.json', 'approval.json', 'statusline-original.json', 'claude-dir.json',
  'usage-off.json', 'revive.json', 'codex-sends.json', 'bridge.log', 'bridge.log.1', 'audit.log', 'audit.log.1']
export const STATE_FOLDERS = ['backup', 'usage-cwd', 'guard', 'revive', 'voice'] // revive: bridge/revive.mjs, takeTry; voice: bridge/voice-setup.mjs
export function keepPrivate(dir) {
  if (process.platform === 'win32') return
  for (const name of STATE_FILES) {
    try {
      chmodSync(join(dir, name), 0o600)
    } catch {}
  }
  // The folder itself only when it is plainly ours: --state may name a folder that holds more.
  try {
    if (/^\.?session-pager$/.test(basename(dir))) chmodSync(dir, 0o700)
  } catch {}
}

// fs.rmSync of Node 24 on Windows deletes nothing under a path with letters outside ASCII (José),
// or ends the process (홍길동), without an error (2026-12-08, Node 24.13.0). unlink and rmdir work
// there, so this program deletes with them only. A file that is not there is no error.
export function removeFile(file) {
  try {
    unlinkSync(file)
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
}
// A link of any kind: a symbolic link, or on Windows any reparse point. lstat there takes a
// junction written as a volume path (\??\Volume{…}\, as a volume mount point is) for a plain
// folder, and finds nothing at all when that volume is not there; the listing of the folder it is
// in marks every reparse point as a link.
export function isLink(path) {
  let stat
  try {
    stat = lstatSync(path)
  } catch {
    return process.platform === 'win32' && listedAsLink(path)
  }
  if (stat.isSymbolicLink()) return true
  if (process.platform !== 'win32' || !stat.isDirectory()) return false
  return listedAsLink(path)
}
function listedAsLink(path) {
  const full = resolve(path)
  const parent = dirname(full)
  if (parent === full) return false
  const name = basename(full).toLowerCase()
  try {
    return readdirSync(parent, { withFileTypes: true }).some((entry) => entry.name.toLowerCase() === name && entry.isSymbolicLink())
  } catch {
    return false
  }
}
// The code of the stat that follows a path to what it leads to; null when that is there.
export function statCode(path) {
  try {
    statSync(path)
    return null
  } catch (error) {
    return error?.code ?? String(error)
  }
}
// What a failed look at a path says: GONE, not there now; DENIED, there but not to be read.
export const GONE = ['ENOENT', 'ENOTDIR']
export const DENIED = ['EPERM', 'EACCES']
// A link that leads nowhere: what it names is not there (a drive not attached, a folder deleted).
// Not a link to a folder that is there but may not be read: that is no reason to delete the link
// (review 16: the advice to delete it left the user's status line unrestored and the data behind).
export const leadsNowhere = (path) => isLink(path) && GONE.includes(statCode(path))
// Where a link leads; null when that cannot be read. Node hands a Windows junction to a drive
// back as a plain path, and gives EINVAL for one written as a volume path (2026-12-08, Node
// 24.13.0). A symbolic link may lead to a path relative to its own folder (macOS, Linux).
export function linkTarget(path) {
  try {
    const target = readlinkSync(path)
    return isAbsolute(target) ? target : resolve(dirname(resolve(path)), target)
  } catch {
    return null
  }
}
// Takes out a file, or a link of any kind as a link: what it points at stays.
function removeLink(path) {
  try {
    unlinkSync(path)
  } catch (error) {
    // A directory link (a junction on Windows) may need rmdir, which takes out the link only.
    if (!['EPERM', 'EISDIR'].includes(error?.code)) throw error
    try {
      rmdirSync(path)
    } catch (again) {
      throw again?.code === 'ENOTDIR' ? error : again
    }
  }
}
// Empties a folder that is no link and takes it out. A link inside is taken out as a link, never
// followed (the listing marks every reparse point on Windows: a mount point inside stays whole).
// What cannot be taken out (a file another program holds) stays; the rest goes, then the first
// error is thrown.
function emptyAndRemove(dir) {
  let first = null
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const child = join(dir, entry.name)
    try {
      if (entry.isDirectory() && !entry.isSymbolicLink()) emptyAndRemove(child)
      else removeLink(child)
    } catch (error) {
      first ??= error
    }
  }
  if (first) throw first
  rmdirSync(dir)
}
// A folder and all in it. A link is taken out as a link: what it points at stays.
export function removeTree(path) {
  let stat
  try {
    stat = lstatSync(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  if (stat.isDirectory() && !isLink(path)) emptyAndRemove(path)
  else removeLink(path)
}

// A path inside a command this program prints, so that it runs as printed. Windows: in double
// quotes (PowerShell and cmd alike); in single quotes when PowerShell would read something inside
// double quotes ($, a backtick, a typographic double quote), which makes the line PowerShell's
// only. Elsewhere: in double quotes, or in single quotes when a shell would read something inside
// double quotes.
// On Windows a path that ends in a backslash (a drive root such as E:\) gets it twice before the
// closing quote: a program started from cmd reads \" as a quote that goes on (review 15). In single
// quotes too: Windows PowerShell 5.1 hands an argument with a space on in double quotes, and the
// program then reads the same \" (review 16: a share root such as \\srv\x$ y\).
export function quoted(path, platform = process.platform) {
  const text = String(path)
  if (platform === 'win32') return /[$`\u201C\u201D\u201E]/.test(text) ? `'${text.replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&').replace(/\\+$/, '$&$&')}'` : `"${text.replace(/\\+$/, '$&$&')}"`
  return /[$`"\\!]/.test(text) ? `'${text.replace(/'/g, "'\\''")}'` : `"${text}"`
}
// A path a command line can hold without quotes. The backslash only on Windows: a POSIX shell
// drops it (review 14).
export const bare = (path, platform = process.platform) => (platform === 'win32' ? /^[\p{L}\p{N}_.:\\/~+@-]+$/u : /^[\p{L}\p{N}_.:/~+@-]+$/u).test(String(path))
// A program path as the start of a command line: bare when nothing in it needs quotes, else as
// quoted() writes it.
export const bareOrQuoted = (path, platform = process.platform) => (bare(path, platform) ? String(path) : quoted(path, platform))
// A starter as a command line that runs as printed: bare when nothing in its path needs quotes (it
// then runs in PowerShell and in cmd alike), and when no path the line goes on with has a sign
// cmd reads (& | < > ^ %): PowerShell hands a path without spaces to a .cmd bare, and cmd then
// reads it again (review 14). Else, on Windows, node and the program the starter runs (cli): a
// quoted path alone is only a string in PowerShell, and cmd takes no call operator. Elsewhere the
// starter quoted.
export function runnable(starter, cli, platform = process.platform, paths = []) {
  if (bare(starter, platform) && !(platform === 'win32' && paths.some((p) => /[&|<>^%]/.test(String(p))))) return starter
  return platform === 'win32' ? `node ${quoted(cli, platform)}` : quoted(starter, platform)
}
// How to type a command of this program again: the starter next to an installed copy (setup puts
// it in .session-pager in the home folder), else node and this copy's cli.mjs. paths: the paths
// the command goes on with.
export function programCommand(here, home, paths = [], platform = process.platform) {
  const copy = join(home, '.session-pager')
  const cli = join(here, 'cli.mjs')
  if (resolve(here) === resolve(join(copy, 'app', 'bridge'))) return runnable(join(copy, platform === 'win32' ? 'session-pager.cmd' : 'session-pager'), cli, platform, paths)
  return `node ${quoted(cli, platform)}`
}

// Writes a file only this PC's user may read, replacing an older one whatever its mode was.
export function writePrivate(file, text) {
  removeFile(`${file}.tmp`)
  writeFileSync(`${file}.tmp`, text, { mode: 0o600 })
  renameSync(`${file}.tmp`, file)
}

// What this PC's own tools (bridge/cli.mjs) send with every /local/* call. The bridge writes a
// new one at every start; only someone who can read the data folder has it. Without it,
// another account or a container on this PC, which can reach 127.0.0.1 as well, could ask
// for a pairing code.
export const LOCAL_TOKEN_FILE = 'local-token'
export const LOCAL_HEADER = 'x-aw-local'
export function readLocalToken(dir) {
  try {
    return readFileSync(join(dir, LOCAL_TOKEN_FILE), 'utf8').trim()
  } catch {
    return ''
  }
}

// Proof that an answer comes from this PC's bridge and not from another program that opened
// the port while the bridge was off (another account on the same PC, say). The asker sends a
// new random nonce; the bridge answers with HMAC-SHA256(local token, nonce + "\n" + SHA-256 of
// the body). Only someone who can read the local token makes it, and the token never travels.
// The hooks and the status line (bridge/event-hook.mjs, permission-hook.mjs, stop-hook.mjs,
// statusline.mjs) send nothing of a session before it, and use an answer only with it; this
// PC's own tools (bridge/cli.mjs) check it before they send the token at all.
export const NONCE_HEADER = 'x-aw-nonce'
export const PROOF_HEADER = 'x-aw-proof'
export const newNonce = () => randomBytes(32).toString('hex')
export const isNonce = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)

// When the hook that sends a request started (ms since 1970, with a fraction). Claude Code runs
// one hook process per event and does not wait for the event hooks, so their requests can reach
// the bridge out of order; the bridge orders them by this (bridge/state.mjs, applyHook).
export const AT_HEADER = 'x-aw-at'
export const hookStart = () => String(performance.timeOrigin)
// The Stop hook asks again (bridge/stop-hook.mjs): the bridge went away while it held the turn, or
// was not there when the turn ended. Sent with the same input and the same AT_HEADER as before.
export const AGAIN_HEADER = 'x-aw-again'

export function bridgeProof(token, nonce, body) {
  const digest = createHash('sha256').update(body).digest('hex')
  return createHmac('sha256', token).update(`${nonce}\n${digest}`).digest('hex')
}

export function provenByBridge(token, nonce, body, proof) {
  if (!token || !isNonce(nonce) || typeof proof !== 'string') return false
  const want = Buffer.from(bridgeProof(token, nonce, body))
  const got = Buffer.from(proof)
  return want.length === got.length && timingSafeEqual(want, got)
}

// A hook's bridge address: the argument that is one (`--state <dir>` may come before it).
export function bridgeUrl(args, fallback) {
  const given = args.find((arg, i) => /^https?:\/\//i.test(arg) && args[i - 1] !== '--state')
  return new URL(given ?? fallback)
}

// One request from a hook to the bridge on this PC (127.0.0.1, whatever else was asked). The
// session's text goes only to a bridge that proved first that it is the bridge of `dir`: a
// GET /health with a new nonce, then the request itself on the same connection (a new one is
// not used). A program that opened the port while the bridge was off gets that first request,
// which carries nothing. Resolves with the body of a 200 answer that carries the proof too,
// else null: nothing there, an error, "no decision", no proof. timeout: ms for all of it (0: none).
// headers: more headers for the request itself (not for the first one).
// detail: resolves with { state, body } instead (the Stop hook, which waits for a bridge that went
// away: bridge/stop-hook.mjs). state: 'answer' (that body), 'refused' (nothing listens on the port),
// 'lost' (the request went to the bridge, which had proved itself, and the connection broke before
// its answer: it stopped or ended while it held it), 'gone' (cut before the request went: the
// first request reset, or the proven connection closed before the second: maybe a bridge that is
// stopping), 'other' (no proof on the first request, no answer to it within healthTimeout, or
// another error there: not this folder's bridge, or not yet), 'none' (anything else: no local
// token, "no decision", no proof on the answer). healthTimeout: ms for the first request (0: none).
export function askBridge({ port, path, input, dir, timeout = 0, headers: extra = {}, detail = false, healthTimeout = 0 }) {
  const result = (body, state) => (detail ? { state, body } : body)
  const token = readLocalToken(dir)
  if (!token) return Promise.resolve(result(null, 'none'))
  const agent = new Agent({ keepAlive: true, maxSockets: 1 })
  return new Promise((ok) => {
    let timer = null
    let health = null
    const done = (value, state = value === null ? 'none' : 'answer') => {
      clearTimeout(timer)
      clearTimeout(health)
      agent.destroy()
      ok(result(value, state))
    }
    if (timeout) timer = setTimeout(() => done(null), timeout)
    // then(res, body) once the whole answer is in. sameConnection: send only on the connection
    // the first answer came on. broken(error): the state for an error on the way.
    const ask = (method, target, body, nonce, sameConnection, then, broken) => {
      const headers = { [NONCE_HEADER]: nonce, ...(body === null ? {} : { ...extra, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }) }
      const req = request({ host: '127.0.0.1', port, path: target, method, agent, headers }, (res) => {
        const parts = []
        res.on('data', (chunk) => parts.push(chunk))
        res.on('end', () => then(res, Buffer.concat(parts)))
        res.on('error', (error) => done(null, broken(error)))
      })
      req.on('error', (error) => done(null, broken(error)))
      if (!sameConnection) return void req.end()
      req.on('socket', () => {
        if (req.reusedSocket) return void req.end(body)
        req.destroy()
        done(null, 'gone') // the proven connection was closed before this request
      })
    }
    const first = newNonce()
    if (healthTimeout) health = setTimeout(() => done(null, 'other'), healthTimeout)
    ask('GET', '/health', null, first, false, (res, text) => {
      clearTimeout(health)
      if (res.statusCode !== 200 || !provenByBridge(token, first, text, res.headers[PROOF_HEADER])) return done(null, 'other')
      const second = newNonce()
      setImmediate(() => ask('POST', path, input, second, true, (answer, body) => {
        if (answer.statusCode !== 200 || !body.length) return done(null)
        done(provenByBridge(token, second, body, answer.headers[PROOF_HEADER]) ? body.toString('utf8') : null)
      }, () => 'lost'))
    }, (error) => (error?.code === 'ECONNREFUSED' ? 'refused' : error?.code === 'ECONNRESET' ? 'gone' : 'other'))
  })
}

// Quick phrases the glasses can send to a session whose turn has ended. One list row each.
export const DEFAULT_PHRASES = {
  // The second one is for a turn that ended without a question: the session asks again with
  // choices the glasses can pick.
  ko: ['계속해', '다음 할 일을 선택지로 물어봐 줘', '이대로 진행해', '테스트 돌려 줘', '지금까지 한 일을 요약해 줘', '멈추고 기다려'],
  en: ['Continue', 'Ask me what next, with choices', 'Go ahead as planned', 'Run the tests', 'Summarize what you did', 'Stop and wait'],
}
export const MAX_PHRASES = 8
export const MAX_PHRASE_CHARS = 40
export const MAX_PHRASE_BYTES = 57 // a list row holds 63 bytes; "8. " takes three
export const DONE_HIDE_HOURS = [1, 3, 12]
// How long a session whose turn ended takes an answer or a phrase from the glasses (owner
// 2026-12-17: "언제든 깨우는 옵션"): 'hour' or 'any', until the Stop hook's own limit.
export const SAY_HOLDS = ['hour', 'any']
// How long one may talk to the glasses at a time, in seconds (owner 2026-12-30: "몇초까지 할지를 정하는
// 옵션"). A tap ends it before that. bridge/voice.mjs has room for the text of the longest.
export const TALK_SECONDS = [20, 30, 40]
// The background Stop hook's limit in seconds (bridge/install.mjs, stop-hook.mjs). Seven days:
// 'any' holds until the next prompt, a new turn or the session's end, and this is only the
// backstop. Kept far below the largest timer (about 24.8 days).
export const TURN_END_HOOK_S = 604_800

// codex: conversations of the Codex desktop app in the list too (bridge/codex.mjs).
const DEFAULTS = { lang: null, say: true, phrases: null, doneHideHours: 12, sayHold: 'hour', talkSeconds: 20, codex: false }

// One phrase as it will be stored, or null when it cannot be a list row.
export function cleanPhrase(value) {
  if (typeof value !== 'string') return null
  const text = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
  if (!text || [...text].length > MAX_PHRASE_CHARS || Buffer.byteLength(text) > MAX_PHRASE_BYTES) return null
  return text
}

// Checks a change sent by the phone page. Returns { ok, value } with only the valid keys, or
// { ok: false, error } naming the first bad one. `risky` tells whether a phrase would be
// refused when sent (bridge/turn-ask.mjs): such a phrase is not stored.
export function cleanSettings(patch, risky = () => null) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, error: 'body' }
  const value = {}
  if ('lang' in patch) {
    if (patch.lang !== 'ko' && patch.lang !== 'en') return { ok: false, error: 'lang' }
    value.lang = patch.lang
  }
  if ('say' in patch) {
    if (typeof patch.say !== 'boolean') return { ok: false, error: 'say' }
    value.say = patch.say
  }
  if ('doneHideHours' in patch) {
    if (!DONE_HIDE_HOURS.includes(patch.doneHideHours)) return { ok: false, error: 'doneHideHours' }
    value.doneHideHours = patch.doneHideHours
  }
  if ('sayHold' in patch) {
    if (!SAY_HOLDS.includes(patch.sayHold)) return { ok: false, error: 'sayHold' }
    value.sayHold = patch.sayHold
  }
  if ('talkSeconds' in patch) {
    if (!TALK_SECONDS.includes(patch.talkSeconds)) return { ok: false, error: 'talkSeconds' }
    value.talkSeconds = patch.talkSeconds
  }
  if ('codex' in patch) {
    if (typeof patch.codex !== 'boolean') return { ok: false, error: 'codex' }
    value.codex = patch.codex
  }
  if ('phrases' in patch) {
    if (patch.phrases === null) value.phrases = null // back to the defaults of the language
    else {
      if (!Array.isArray(patch.phrases) || patch.phrases.length > MAX_PHRASES) return { ok: false, error: 'phrases' }
      const list = []
      for (const item of patch.phrases) {
        const phrase = cleanPhrase(item)
        if (!phrase) return { ok: false, error: 'phrase', detail: String(item).slice(0, MAX_PHRASE_CHARS) }
        const reason = risky(phrase)
        if (reason) return { ok: false, error: 'risky', detail: phrase, reason }
        if (!list.includes(phrase)) list.push(phrase)
      }
      value.phrases = list
    }
  }
  return { ok: true, value }
}

export function createSettings(dir) {
  const file = join(dir, 'settings.json')
  let stored = { ...DEFAULTS }
  const saved = readJson(file)
  if (saved && typeof saved === 'object') {
    const checked = cleanSettings(saved)
    if (checked.ok) stored = { ...stored, ...checked.value }
  }

  // What the bridge works with: defaults filled in.
  function get() {
    const lang = stored.lang ?? osLang()
    return { lang, say: stored.say, doneHideHours: stored.doneHideHours, sayHold: stored.sayHold, talkSeconds: stored.talkSeconds, codex: stored.codex, phrases: stored.phrases ?? DEFAULT_PHRASES[lang], customPhrases: stored.phrases !== null }
  }

  function set(value) {
    stored = { ...stored, ...value }
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      writePrivate(file, `${JSON.stringify(stored, null, 2)}\n`)
    } catch {}
    return get()
  }

  return { get, set, exists: () => existsSync(file) }
}
