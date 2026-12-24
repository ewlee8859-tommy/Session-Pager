// Sends a quick phrase to a conversation of the Codex desktop app, and takes it back when it does
// not get in.
//
// Codex keeps a queue of messages per conversation (`codex queue`; thread/queue/* of its app
// server, both experimental). The app runs a queued message as soon as it has the conversation
// loaded, which may be days later: measured 2026-12-24, a message queued while the app was off ran
// nine seconds after the app was started again, although nobody opened the conversation. A phrase
// from the glasses must not run then. So:
//   1. nothing is queued when that conversation already has messages waiting (the user's own: ours
//      would run behind them), or when this version of codex cannot take one back,
//   2. the id it is queued under is written down first (codex-sends.json, no text), then the queue's
//      own id for it,
//   3. the conversation's record says when it got in: its turn carries our id ('sent'),
//   4. not in after WAIT_MS, or another turn began there: it is taken out of the queue ('failed').
//      Taken out is not yet "never ran": the app takes a message some 20 ms before its turn begins,
//      and a delete in between is answered with yes (measured 2026-12-24 with two app servers of
//      0.179: 1 of 23). So the record is watched a little longer before 'failed' is said,
//   5. nothing certain: 'unknown', and looked at again until it is, also after a restart of this
//      program.
// A phrase told as failed never runs later; one that may still run is never told as failed.
// Only what is written down here is ever taken out: the queue may hold messages of the user's own.
//
// The program used is the one inside the app (Windows: the package's folder, which changes with
// every version). Never another codex on PATH: an older one would open the same databases.
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { codexRecords, recordHas, turnsSince } from './codex.mjs'
import { writePrivate } from './config.mjs'

export const SENDS_FILE = 'codex-sends.json'
const WAIT_MS = 20_000 // measured: the app looks into the queue at most every 10 s
const SETTLE_MS = 15_000 // it left the queue, or a queued turn began: how long our id may take to be written (4 s seen)
const SURE_MS = 5000 // after it was taken out: how long a turn that had it already may take to begin (20 ms seen)
const LOOK_MS = 1000
const RPC_MS = 15_000 // one call of the app server (measured: 0.3 s to start it, a few ms a call)
const CLOSE_MS = 3000 // what the bridge's own end may wait for a phrase to be taken back
const RETRY_MS = [5000, 15_000, 60_000, 10 * 60_000, 60 * 60_000] // the last one repeats
const SHOW_MS = 60 * 60_000 // how long what became of a phrase is told
const PAGES = 20
const PACKAGES = String.raw`HKCU\Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages`
const PACKAGE = /^OpenAI\.Codex_(\d+(?:\.\d+){1,3})_(?:x64|arm64)__2p2nqsd0c76g0$/ // the last part is the publisher's

const reg = (args) => new Promise((ok) => {
  execFile(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe'), args, { windowsHide: true, timeout: 5000, encoding: 'utf8' }, (error, out) => ok(error ? '' : out))
})
const newer = (a, b) => {
  for (let i = 0; i < 4; i += 1) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (b[i] ?? 0) - (a[i] ?? 0)
  return 0
}

// The codex program of the installed desktop app, null when there is none. Asked anew for every
// phrase (55 ms): the app updates itself, and its folder goes with the old version.
export async function findCodex({ query = reg, exists = existsSync, platform = process.platform } = {}) {
  if (platform !== 'win32') return null
  const found = (await query(['query', PACKAGES, '/f', 'OpenAI.Codex_', '/k'])).split(/\r?\n/).map((line) => line.trim().split('\\').at(-1))
    .flatMap((name) => (PACKAGE.test(name) ? [{ name, version: PACKAGE.exec(name)[1].split('.').map(Number) }] : []))
    .sort((a, b) => newer(a.version, b.version))
  for (const { name } of found) {
    const folder = /PackageRootFolder\s+REG_SZ\s+(.+)/.exec(await query(['query', `${PACKAGES}\\${name}`, '/v', 'PackageRootFolder']))?.[1].trim()
    const program = folder && join(folder, 'app', 'resources', 'codex.exe')
    if (program && exists(program)) return [program]
  }
  return null
}

// One short-lived app server: started, asked and ended. It loads no conversation, so it runs none
// of the queue itself (checked). use(call) gets call(method, params) -> result.
export async function withServer(command, { home, cwd, version = '0' }, use) {
  const child = spawn(command[0], [...command.slice(1), 'app-server'], { cwd, env: { ...process.env, CODEX_HOME: home }, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
  const waiting = new Map() // call id -> { method, ok, no }
  let count = 0
  let gone = null
  const fail = (error) => {
    gone ??= error
    for (const { no } of waiting.values()) no(gone)
    waiting.clear()
  }
  child.once('error', (error) => fail(new Error(`codex did not start (${error.code ?? error.message})`)))
  child.once('exit', () => fail(new Error('codex ended')))
  child.stdin.on('error', () => {}) // its end is told by 'exit'
  child.stdout.setEncoding('utf8')
  let rest = ''
  child.stdout.on('data', (data) => {
    const lines = (rest + data).split('\n')
    rest = lines.pop()
    for (const line of lines) {
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      const one = message?.method === undefined ? waiting.get(message?.id) : undefined
      if (!one) continue
      waiting.delete(message.id)
      // Its own words are not passed on: they end up in the log, which holds no conversation text.
      if (message.error) one.no(Object.assign(new Error(`${one.method} refused (${Number(message.error.code) || 'no code'})`), { refused: true }))
      else one.ok(message.result ?? {})
    }
  })
  const write = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  const call = (method, params) => new Promise((ok, no) => {
    if (gone) return no(gone)
    const id = (count += 1)
    const timer = setTimeout(() => {
      waiting.delete(id)
      no(new Error(`${method}: no answer`))
    }, RPC_MS)
    const end = (settle) => (value) => {
      clearTimeout(timer)
      settle(value)
    }
    waiting.set(id, { method, ok: end(ok), no: end(no) })
    write({ id, method, params })
  })
  try {
    await call('initialize', { clientInfo: { name: 'session-pager', version }, capabilities: { experimentalApi: true } })
    write({ method: 'initialized' })
    return await use(call)
  } finally {
    child.stdin.end()
    const kill = setTimeout(() => child.kill(), 2000)
    child.once('exit', () => clearTimeout(kill))
    if (child.exitCode !== null) clearTimeout(kill)
  }
}

// The queue's own id of our entry, null when it is not (or no longer) in the queue. It was asked to
// go in, and what the queue made of it was never heard: then any other entry there may be ours under
// another name (the queue was empty before), and that is an error, not a null.
async function queuedAs(call, { id, thread, queued, asked, refused }) {
  let cursor = null
  let others = false
  for (let page = 0; page < PAGES; page += 1) {
    const { data, nextCursor } = await call('thread/queue/list', { threadId: thread, ...(cursor ? { cursor } : {}) })
    if (!Array.isArray(data)) throw new Error('unexpected answer')
    const mine = data.find((entry) => (queued && entry?.id === queued) || entry?.clientUserMessageId === id)
    if (mine) return mine.id
    others ||= data.length > 0
    if (!nextCursor) {
      if (others && asked && !queued && !refused) throw new Error('something waits there that may be ours')
      return null
    }
    cursor = nextCursor
  }
  throw new Error('queue too long')
}

// Time gone by, whichever clock says more: the PC's clock may be set back, or stand still in sleep.
function stopwatch(now) {
  const [mono, wall] = [performance.now(), now()]
  return () => Math.max(performance.now() - mono, now() - wall)
}
// Time spent looking: a gap in which nobody looked (the PC slept) counts as two looks at most, for
// what is looked for may be written only after it.
function watched(lookMs) {
  let last = performance.now()
  let sum = 0
  return () => {
    const t = performance.now()
    sum += Math.min(t - last, lookMs * 2)
    last = t
    return sum
  }
}

// createCodexSender({ dir, home, ... }): dir = the bridge's data folder.
//   send(thread, text, { path, from }) -> false when one is already under way there; else true, and
//     state() tells what became of it: { [thread]: { state, at, why? } }, state = 'sending', 'sent',
//     'failed' or 'unknown'; why (failed) = 'waiting' (messages of the user's own wait there),
//     'moved on' (another turn began), 'not taken' (the app is off, or has not opened that
//     conversation since it was started) or 'codex' (no program that can do this).
//     path, from: the record, and where its lines ended when the conversation was looked at.
//   resume(): what an earlier run left behind; close(): takes back what has not got in.
export function createCodexSender({ dir, home, find = findCodex, log = () => {}, onChange = () => {}, now = () => Date.now(), version, waitMs = WAIT_MS, settleMs = SETTLE_MS, sureMs = SURE_MS, lookMs = LOOK_MS, retryMs = RETRY_MS }) {
  const file = join(dir, SENDS_FILE)
  const states = new Map() // thread -> { state, at, why? }
  const active = new Map() // thread -> the send under way
  let closing = false
  const wakers = new Set()
  const pause = (ms) => new Promise((ok) => {
    if (closing) return ok()
    const done = () => {
      clearTimeout(timer)
      wakers.delete(done)
      ok()
    }
    const timer = setTimeout(done, ms)
    wakers.add(done)
  })

  // Written down before anything is queued: { id, thread, at, from, asked, queued, out }.
  //   from: where the record's lines ended then; asked: it was asked to go into the queue;
  //   queued: the queue's own id for it, once known; out: we have taken it out of the queue, and
  //   only what the record says is still open.
  let open = readNotes(file)
  const save = () => writePrivate(file, `${JSON.stringify(open.map(({ id, thread, at, from, asked, queued, out }) => ({ id, thread, at, from, asked, queued, out })))}\n`)
  function note() {
    try {
      save()
    } catch (error) {
      log(`codex-send note not saved (${error.code ?? error.message})`) // looked up again after a restart
    }
  }
  function forget(entry) {
    open = open.filter((e) => e !== entry)
    note()
  }
  function tell(thread, state, why) {
    states.set(thread, { state, at: now(), ...(state === 'failed' && why ? { why } : {}) })
    try {
      onChange(thread, state)
    } catch (error) {
      log(`codex-send ${thread.slice(0, 8)} not told: ${error.message}`)
    }
  }
  const short = (entry) => entry.thread.slice(0, 8)

  // The records that can hold it. A record that was moved (archived) keeps its bytes.
  function recordsOf(entry) {
    if (entry.path && existsSync(entry.path)) return { files: [entry.path], packed: false }
    const found = codexRecords(home, entry.thread)
    if (found.files.length === 1 && !found.packed) entry.path = found.files[0]
    return found
  }
  function inRecord(entry) {
    for (const path of recordsOf(entry).files) {
      try {
        const { found, end } = recordHas(path, entry.id, entry.seek?.path === path ? entry.seek.end : entry.from)
        entry.seek = { path, end }
        if (found) return true
      } catch {} // busy or moved: the next look
    }
    return false
  }
  // Whether "not in the record" means anything: no record to look into, or one that cannot be read.
  function recordTells(entry) {
    const { files, packed } = recordsOf(entry)
    return files.length > 0 && !packed
  }
  // The turns that began there since it was written down: 'queue' when a queued message started one
  // (ours, most likely), else 'other', null for none.
  function turnAfter(entry) {
    const { files } = recordsOf(entry)
    if (files.length === 1) {
      const before = entry.turns?.path === files[0] ? entry.turns : { path: files[0], end: entry.from, queue: false, other: false }
      try {
        const { queue, other, end } = turnsSince(before.path, before.end)
        entry.turns = { path: before.path, end, queue: before.queue || queue, other: before.other || other }
      } catch {} // busy or moved: the next look
    }
    return entry.turns?.queue ? 'queue' : entry.turns?.other ? 'other' : null
  }

  // It is not in the queue any more, by our doing. 'sent' when the app had it already, 'failed' when
  // no turn of the queue began, 'lost' when one did and nothing says whose.
  async function surelyOut(entry) {
    const gone = watched(lookMs)
    for (;;) {
      if (inRecord(entry)) return 'sent'
      const began = turnAfter(entry) === 'queue'
      if (gone() >= (began ? settleMs : sureMs)) return began || !recordTells(entry) ? 'lost' : 'failed'
      if (closing) return 'unknown' // the next run looks
      await pause(lookMs)
    }
  }

  // Settles an entry that did not get in in time: 'sent', 'failed', 'lost' (it cannot run any more,
  // and whether it did cannot be told), 'unknown' (it may still run), or 'gone': in neither place.
  async function takeBack(entry) {
    if (entry.out) return surelyOut(entry)
    let there = null
    try {
      const command = (closing && entry.command) || (await find())
      if (!command) throw new Error('codex not found')
      await withServer(command, { home, cwd: dir, version }, async (call) => {
        there = await queuedAs(call, entry)
        if (there && (await call('thread/queue/delete', { threadId: entry.thread, queuedSubmissionId: there })).deleted === true) entry.out = true
        if (!there && entry.refused) entry.out = true // it never was in
      })
    } catch (error) {
      if (!entry.out) {
        if (inRecord(entry)) return 'sent'
        log(`codex-send ${short(entry)} not taken back: ${error.message}`)
        // A conversation that was deleted has no queue that could still run.
        const { files, packed } = codexRecords(home, entry.thread)
        return error.refused && !files.length && !packed ? 'gone' : 'unknown'
      }
    }
    if (entry.out) {
      note()
      return surelyOut(entry)
    }
    // It left the queue without us: the app has it, and its turn is about to be written.
    for (const gone = watched(lookMs); ; await pause(lookMs)) {
      if (inRecord(entry)) return 'sent'
      if (gone() >= settleMs || closing) return there ? 'unknown' : 'gone'
    }
  }

  async function run(entry, text) {
    let queuing = false
    try {
      entry.command = await find()
      if (!entry.command) throw new Error('codex not found')
      await withServer(entry.command, { home, cwd: dir, version }, async (call) => {
        const { data } = await call('thread/queue/list', { threadId: entry.thread })
        if (!Array.isArray(data)) throw new Error('unexpected answer')
        if (data.length) {
          entry.why = 'waiting'
          throw new Error('messages are waiting there')
        }
        // A version that cannot take a message back gets none.
        if ((await call('thread/queue/delete', { threadId: entry.thread, queuedSubmissionId: entry.id })).deleted !== false) throw new Error('unexpected answer')
        if (closing) throw new Error('bridge ending')
        if (turnAfter(entry)) {
          entry.why = 'moved on'
          throw new Error('another turn began')
        }
        entry.asked = true
        save() // (not saved: not asked)
        queuing = true
        const { queuedSubmission: added } = await call('thread/queue/add', { threadId: entry.thread, clientUserMessageId: entry.id, input: [{ type: 'text', text }] })
        if (typeof added?.id === 'string') {
          entry.queued = added.id
          note()
        }
        if (added?.clientUserMessageId !== entry.id) throw new Error('queued under another id') // its turn could not be told
      })
    } catch (error) {
      log(`codex-send ${short(entry)} ${queuing ? 'unsure' : 'not queued'}: ${error.message}`)
      entry.why ??= 'codex'
      entry.refused = queuing && !entry.queued && error.refused === true
      return queuing ? takeBack(entry) : 'failed'
    }
    for (const gone = stopwatch(now); !closing; await pause(lookMs)) {
      if (inRecord(entry)) return 'sent'
      const began = turnAfter(entry)
      // The person went on at the PC: ours would run right behind that turn, whose end nobody on
      // the glasses has seen.
      if (began === 'other') {
        entry.why = 'moved on'
        break
      }
      if (gone() >= waitMs + (began ? settleMs : 0)) break
    }
    entry.why ??= 'not taken'
    return inRecord(entry) ? 'sent' : takeBack(entry)
  }

  function send(thread, text, { path = null, from = 0 } = {}) {
    if (closing || active.has(thread) || open.some((e) => e.thread === thread)) return false
    const entry = { id: randomUUID(), thread, at: now(), from }
    open.push(entry)
    try {
      save()
    } catch (error) {
      open = open.filter((e) => e !== entry)
      log(`codex-send note not written (${error.code ?? error.message}): nothing sent`)
      return false
    }
    entry.path = path
    tell(thread, 'sending')
    const gone = stopwatch(now)
    const work = run(entry, text).catch((error) => {
      log(`codex-send ${short(entry)} ${error.message}`)
      return 'unknown'
    }).then((state) => {
      active.delete(thread)
      log(`codex-send ${state} ${short(entry)} ${Math.round(gone() / 100) / 10}s${state === 'failed' ? ` (${entry.why})` : ''}`)
      if (!settled(entry, state)) {
        tell(thread, 'unknown')
        clearTimeout(timer) // an older one may be waiting for an hour
        timer = null
        tries = 0
        retry()
      }
    }).catch((error) => log(`codex-send ${short(entry)} ${error.message}`))
    active.set(thread, work)
    return true
  }
  // The end of an entry, when `state` is one: nothing of it can still run.
  function settled(entry, state) {
    if (state !== 'sent' && state !== 'failed' && state !== 'lost') return false
    forget(entry)
    tell(entry.thread, state === 'lost' ? 'unknown' : state, entry.why)
    return true
  }

  // What is still written down and has no send under way: an 'unknown' one, or an earlier run's.
  let timer = null
  let tries = 0
  let settling = null
  function settle() {
    settling = settleOpen().catch((error) => log(`codex-send ${error.message}`)).finally(() => {
      settling = null
      retry()
    })
    return settling
  }
  function retry() {
    if (closing || timer || settling || !open.some((e) => !active.has(e.thread))) return
    timer = setTimeout(() => {
      timer = null
      settle()
    }, retryMs[Math.min(tries, retryMs.length - 1)])
    timer.unref?.()
    tries += 1
  }
  async function settleOpen() {
    for (const entry of open.filter((e) => !active.has(e.thread))) {
      if (closing) return
      let state = inRecord(entry) ? 'sent' : await takeBack(entry)
      // In neither place, twice in a row: it was never queued, or its conversation is gone. (Or the
      // app took it and did not write whose it was: then a turn of the queue began.)
      const again = state === 'gone' && entry.missed === true
      entry.missed = state === 'gone'
      if (again) state = recordTells(entry) && turnAfter(entry) !== 'queue' ? 'failed' : 'lost'
      if (!['sent', 'failed', 'lost'].includes(state)) continue
      log(`codex-send ${state} ${short(entry)} later`)
      settled(entry, state)
    }
  }
  function resume() {
    if (!open.length || closing) return Promise.resolve()
    log(`codex-send ${open.length} left from before`)
    return settle()
  }

  async function close() {
    closing = true
    clearTimeout(timer)
    for (const wake of [...wakers]) wake()
    if (!active.size && !settling) return
    let limit
    await Promise.race([Promise.all([...active.values(), settling]), new Promise((ok) => {
      limit = setTimeout(ok, CLOSE_MS)
    })])
    clearTimeout(limit)
  }

  const busy = (thread) => active.has(thread) || open.some((e) => e.thread === thread)
  return { send, resume, close, busy, open: () => open.length, state: () => Object.fromEntries([...states].filter(([thread, s]) => busy(thread) || now() - s.at <= SHOW_MS)) }
}

// What a data folder has written down. Only ids and numbers of the right form are taken.
function readNotes(file) {
  const isId = (value) => typeof value === 'string' && /^[\w-]{1,80}$/.test(value)
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    if (!Array.isArray(saved)) return []
    return saved.filter((e) => isId(e?.id) && isId(e.thread) && Number.isFinite(e.at)).map((e) => ({
      id: e.id, thread: e.thread, at: e.at, from: Number.isSafeInteger(e.from) && e.from > 0 ? e.from : 0, ...(e.asked === true ? { asked: true } : {}), ...(isId(e.queued) ? { queued: e.queued } : {}), ...(e.out === true ? { out: true } : {}),
    }))
  } catch {
    return []
  }
}
// How many of them may still wait in the app's queue (for uninstall: nobody takes them back then).
export const codexLeft = (dir) => readNotes(join(dir, SENDS_FILE)).filter((e) => e.asked && !e.out).length
