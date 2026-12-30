// The conversations a person has in the Codex desktop app, read from Codex's own records.
//
// One record per conversation, appended to as it goes (seen with app 26.1215, codex 0.179):
//   ~/.codex/sessions/<Y>/<M>/<D>/rollout-<time>-<conversation id>.jsonl
// Line 1 is `session_meta` (20-50 KB); then one JSON object per line. The ones used here:
//   event_msg task_started     { turn_id }                               a turn began
//   event_msg task_complete    { turn_id, last_agent_message, error }    it ended, with its answer
//   event_msg turn_aborted     { turn_id }                               it was stopped
//   event_msg item_completed   { item: { type: 'UserMessage', client_id, content } }   what was asked
//   event_msg user_message     { message }                               the same, older versions
//   event_msg item_completed   { item: { type: 'AgentMessage', id, questions: [{ title, options }] } }
//                              a question with choices. Codex does not wait for the answer: it goes on
//                              working (29 s to 2.4 h more in 23 of 23 seen), and the answer is a message
//                              of the user's like any other
//   event_msg token_count      { rate_limits }                           how much of the plan is used
//   turn_context               { model, effort }                         what the turn runs with, right after its start
// The format is Codex's own and not documented. The records are only read, never written, and
// anything unexpected means "nothing known" about that conversation.
//
// The records are large (2.2 GB seen, with single lines of 18.7 MB and 21 MB between two turn
// events), so a record is never read whole: the first time, backwards from its end to the last turn
// event; after that, only what was added. Windows does not keep the modified time of a file that is
// held open up to date, so growth is told by its size.
import { closeSync, fstatSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const RECORD = /^rollout-.+-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/
const MAX_DEPTH = 4 // sessions / year / month / day / record
const META_BYTES = 256 * 1024 // the first line: 49 KB at most in 110 records
const CHUNK = 4 * 1024 * 1024
const SCAN_BYTES = 128 * 1024 * 1024 // how far back the last turn event is looked for
const GROWTH_BYTES = 64 * 1024 * 1024 // more than this at once: start again from the end
const FIRST_BYTES = 64 * 1024 // the first look back from the end; four times as much each time
const HEAD_BYTES = 600 // an event's kind is in the first bytes of its line
const PARSE_BYTES = 2 * 1024 * 1024 // a longer line is not parsed (a picture pasted into a message)
const RESCAN_MS = 15_000 // new and removed records are looked for this often
const USAGE_MS = 60_000 // the plan's usage is looked up this often
const USAGE_BYTES = 4 * 1024 * 1024 // how far back in a record (it stands at most 6 KB from the end in 110 of them)
const USAGE_WINDOWS = { fiveHour: 300, weekly: 7 * 24 * 60, month: 30 * 24 * 60 } // minutes; what the glasses have a name for (month: the only one of the free plan, seen 2026-12-25)
const USAGE_WORK = 8 * 1024 * 1024 // one look reads about this much and at most one record more (opening one counts as FIRST_BYTES): the bridge does nothing else meanwhile, and Claude Code's hooks wait 3.5 s for it
const AHEAD_MS = 60_000 // the clock was set when it moved this much by itself; a time further ahead than this was written while it was wrong
export const KEEP_MS = 12 * 60 * 60_000 // conversations with nothing newer are not listed (state.mjs, STALE_MS)
export const STILL_MS = 60 * 60_000 // a turn whose record has not grown for this long is not shown as working

const STARTED = Buffer.from('"type":"task_started"')
const ENDS = [Buffer.from('"type":"task_complete"'), Buffer.from('"type":"turn_aborted"')]
const MARKS = [STARTED, ...ENDS]
const CONTEXT = Buffer.from('"type":"turn_context"') // (a kind of line of its own, no event_msg)
const COUNTED = [Buffer.from('"type":"token_count"')]
const ASKED = [Buffer.from('"type":"UserMessage"'), Buffer.from('"type":"user_message"')]
const SPOKEN = Buffer.from('"type":"AgentMessage"')
const QUESTIONS = Buffer.from('"questions":[{') // (in a text its quotes would be escaped)
const EVENT = Buffer.from('"type":"event_msg"')
const NEWLINE = 10

export const codexHome = (env = process.env) => env.CODEX_HOME || join(homedir(), '.codex')

// Seen on Windows only: elsewhere off until someone looks at where the app keeps things there.
export const codexSupported = (platform = process.platform) => platform === 'win32'

// Reads [from, to) of an open file.
let bytesRead = 0
function slice(fd, from, to) {
  const buffer = Buffer.allocUnsafe(Math.max(0, to - from))
  let have = 0
  while (have < buffer.length) {
    const n = readSync(fd, buffer, have, buffer.length - have, from + have)
    if (n === 0) break
    have += n
  }
  bytesRead += have
  return have === buffer.length ? buffer : buffer.subarray(0, have)
}

// The offset just after the last line break before `end`, 0 when there is none within reach.
function lineStart(fd, end, reach = SCAN_BYTES) {
  const floor = Math.max(0, end - reach)
  for (let to = end, bytes = FIRST_BYTES; to > floor; bytes = Math.min(CHUNK, bytes * 4)) {
    const from = Math.max(floor, to - bytes)
    const at = slice(fd, from, to).lastIndexOf(NEWLINE)
    if (at !== -1) return from + at + 1
    to = from
  }
  return floor === 0 ? 0 : null
}

const time = (text) => {
  const at = Date.parse(text ?? '')
  return Number.isFinite(at) ? at : null
}
const stampOf = (head) => time(/"timestamp":"([^"]{10,40})"/.exec(head.toString('latin1'))?.[1])

// Of a line too long to be read (an answer of megabytes, a message with pictures): its kind and turn,
// from its beginning. Without this the turn would never end here, and a question stay unanswered.
function parseHead(head) {
  const text = head.toString('latin1')
  if (/"type":"event_msg","payload":\{"type":"(?:item_completed"[^{}]*"item":\{"type":"UserMessage"|user_message")/.test(text)) return { at: stampOf(head), payload: { type: 'user_message' } }
  const type = /"type":"event_msg","payload":\{"type":"(task_started|task_complete|turn_aborted)"/.exec(text)?.[1] // its own, not one deeper in it
  return type ? { at: stampOf(head), payload: { type, turn_id: /"turn_id":"([\w-]{1,80})"/.exec(text)?.[1] ?? null } } : null
}
const TURN_EVENTS = new Set(['task_started', 'task_complete', 'turn_aborted'])

function parse(line) {
  try {
    const event = JSON.parse(line.toString('utf8'))
    if (event?.type === 'turn_context') return { at: time(event.timestamp), payload: { type: 'turn_context', model: event.payload?.model, effort: event.payload?.effort } }
    return event?.type === 'event_msg' && event.payload && typeof event.payload === 'object' ? { at: time(event.timestamp), payload: event.payload } : null
  } catch {
    return null
  }
}

// Goes back from `end` to `floor` over the event lines (and turn contexts) that hold one of the marks: take(event, start)
// gets each (`start` is where its line begins) and ends the search with anything but undefined. The
// marks cannot stand inside a string (its quotes would be escaped), but they could stand deeper in
// some other line: such a line does not begin right before the mark.
function lastEvent(fd, floor, end, marks, take) {
  const overlap = HEAD_BYTES
  for (let to = end, bytes = FIRST_BYTES; to > floor; bytes = Math.min(CHUNK, bytes * 4)) {
    const from = Math.max(floor, to - bytes)
    const buffer = slice(fd, from, Math.min(end, to + overlap))
    let limit = buffer.length
    const next = marks.map(() => Infinity) // where each mark stands last before `limit`: looked for once per hit
    for (;;) {
      for (const [i, mark] of marks.entries()) if (next[i] >= limit) next[i] = limit > 0 ? buffer.lastIndexOf(mark, limit - 1) : -1
      const at = Math.max(...next)
      if (at === -1) break
      limit = at
      const mark = from + at
      const before = at >= HEAD_BYTES ? buffer.subarray(at - HEAD_BYTES, at) : slice(fd, Math.max(0, mark - HEAD_BYTES), mark)
      const nl = before.lastIndexOf(NEWLINE)
      if (nl === -1 && mark > HEAD_BYTES) continue
      const start = mark - before.length + nl + 1
      if (before.indexOf(EVENT, nl + 1) === -1 && !buffer.subarray(at, at + CONTEXT.length).equals(CONTEXT)) continue
      // The whole line is mostly here already: a record can hold thousands of them.
      const close = start >= from ? buffer.indexOf(NEWLINE, at) : -1
      const line = close === -1 ? lineAt(fd, start, end) : close - (start - from) <= PARSE_BYTES ? buffer.subarray(start - from, close) : null
      const event = line ? parse(line) : parseHead(slice(fd, start, Math.min(end, start + HEAD_BYTES)))
      const taken = event ? take(event, start) : undefined
      if (taken !== undefined) return taken
    }
    to = from
  }
  return null
}

// What a token_count event says of the plan: { at, windows: [{ minutes, percent, resetsAt }] }, null
// when it says nothing usable (some have no window at all, or count another limit than the plan's).
function planUsage({ at, payload }) {
  const limits = payload.type === 'token_count' ? payload.rate_limits : null
  if (at === null || !limits || typeof limits !== 'object' || (limits.limit_id ?? 'codex') !== 'codex') return null
  const windows = [limits.primary, limits.secondary].flatMap((w) => ([w?.used_percent, w?.window_minutes, w?.resets_at].every(Number.isFinite)
    ? [{ minutes: w.window_minutes, percent: Math.round(Math.max(0, Math.min(100, w.used_percent))), resetsAt: w.resets_at * 1000 }] : []))
  return windows.length ? { at, windows } : null
}

// The line that begins at `start`, without its break; null when it does not end before `end` or is
// longer than what is parsed.
function lineAt(fd, start, end) {
  for (let size = 64 * 1024; ; size = Math.min(PARSE_BYTES + 1, size * 4)) {
    const buffer = slice(fd, start, Math.min(end, start + size))
    const nl = buffer.indexOf(NEWLINE)
    if (nl !== -1) return buffer.subarray(0, nl)
    if (start + size >= end || size > PARSE_BYTES) return null
  }
}

// The questions of one message, each with what an answer to it has to name (codexReply).
const questionsOf = (item) => (item?.type === 'AgentMessage' && typeof item.id === 'string' && Array.isArray(item.questions) ? item.questions : []).flatMap((q, index) => {
  if (typeof q?.title !== 'string' || !q.title.trim()) return []
  return [{ item: item.id, index, title: q.title, options: Array.isArray(q.options) ? q.options.filter((o) => typeof o === 'string' && o.trim()) : [] }]
})
// The message the app itself sends for answers picked there (read in the app 26.1215 and in 12 records):
// it takes a question for answered once a message of this form names it. answers: one text for each.
export const codexReply = (questions, answers) => `<send_user_message_question_reply>\n${JSON.stringify(questions.map((q, i) => ({
  questionItemId: JSON.stringify(['request_user_input_async', q.item, q.index]), question: q.title, answer: answers[i],
})))}\n</send_user_message_question_reply>`
// What was asked, for people: of a message of that form the answers alone.
const REPLY = /^<send_user_message_question_reply>\n(.*)\n<\/send_user_message_question_reply>\s*$/s
function plainAsk(text) {
  const reply = REPLY.exec(text)?.[1]
  if (!reply) return text
  try {
    return [JSON.parse(reply)].flat().map((one) => one?.answer).filter((a) => typeof a === 'string' && a.trim()).join(', ') || text
  } catch {
    return text
  }
}

const textOf = (content) => (Array.isArray(content) ? content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => part.text).join('\n') : '')

// What one event changes in a conversation's turn.
function applyEvent(c, { at, payload }) {
  if (payload.type === 'turn_context') return void (c.ran = payload)
  const turn = typeof payload.turn_id === 'string' ? payload.turn_id : null
  if (payload.type === 'task_started') {
    c.turn = { id: turn, state: 'working', at: at ?? c.seen, answer: '', error: null }
    c.prompt = ''
    c.asks = []
  } else if (payload.type === 'task_complete') {
    const error = payload.error && typeof payload.error === 'object' ? payload.error : null
    c.turn = {
      id: turn, state: error ? 'failed' : 'done', at: at ?? c.seen, answer: typeof payload.last_agent_message === 'string' ? payload.last_agent_message : '',
      error: error && { kind: typeof error.codex_error_info === 'string' ? error.codex_error_info : '', message: typeof error.message === 'string' ? error.message : '' },
    }
  } else if (payload.type === 'turn_aborted') c.turn = { id: turn, state: 'stopped', at: at ?? c.seen, answer: '', error: null }
  else if (payload.type === 'item_completed' && payload.item?.type === 'UserMessage') said(c, textOf(payload.item.content))
  else if (payload.type === 'user_message') said(c, typeof payload.message === 'string' ? payload.message : '')
  else if (payload.type === 'item_completed') c.asks = [...(c.asks ?? []), ...questionsOf(payload.item)]
}
// Whatever the user says next closes the questions before it: it may be the answer in words of their own.
function said(c, text) {
  c.prompt = plainAsk(text) || c.prompt
  c.asks = []
}

// createCodexReader({ home }).poll() -> the listed conversations, each as it is now:
//   { id, cwd, title, turn, state: 'working' | 'done' | 'failed' | 'stopped', at, startedAt, still, prompt, answer, error, asks, model, effort }
// `turn` is null when the record's last turn event was not found (then: working while it grows).
// asks: the questions of that turn nobody has answered, [{ item, index, title, options }].
// model, effort: what the last turn runs or ran with, as Codex names them; null when not found.
// .usage() -> how much of the plan is used, { fiveHour, weekly, month, at }: as Claude's
// (bridge/state.mjs), and the 30 days some plans count.
// steady: a clock nobody sets, in ms.
export function createCodexReader({ home = codexHome(), now = () => Date.now(), steady = () => performance.now(), usageEveryMs = USAGE_MS } = {}) {
  const root = join(home, 'sessions')
  const known = new Map() // record path -> conversation, or null for one that is not listed (a helper's, another program's)
  let walkedAt = -Infinity
  let paths = [] // every record found, the helpers' too
  let names = { stamp: '', byId: new Map() }

  function walk(dir, depth, found) {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (depth < MAX_DEPTH) walk(join(dir, entry.name), depth + 1, found)
      } else if (entry.isFile() && RECORD.test(entry.name)) found.push(join(dir, entry.name))
    }
  }

  // The first line says whose conversation it is. Only one a person opened in the desktop app
  // counts: not a helper agent's (thread_source 'subagent'), nor one Orca, the terminal or an
  // editor started (originator). undefined: the line is not there yet.
  function owner(path, id) {
    let fd
    try {
      fd = openSync(path, 'r')
      const head = slice(fd, 0, Math.min(META_BYTES, fstatSync(fd).size))
      const nl = head.indexOf(NEWLINE)
      if (nl === -1) return head.length < META_BYTES ? undefined : null
      const meta = JSON.parse(head.subarray(0, nl).toString('utf8'))
      const p = meta?.type === 'session_meta' ? meta.payload : null
      if (p?.thread_source !== 'user' || p.originator !== 'Codex Desktop' || p.id !== id) return null
      return { cwd: typeof p.cwd === 'string' ? p.cwd : '' }
    } catch (error) {
      return error instanceof SyntaxError ? null : undefined
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }

  function rescan() {
    const found = []
    walk(root, 1, found)
    paths = found
    const live = new Set(found)
    for (const path of known.keys()) if (!live.has(path)) known.delete(path)
    for (const path of found) {
      if (known.has(path)) continue
      const id = RECORD.exec(path.slice(path.search(/[^\\/]+$/)))[1]
      const mine = owner(path, id)
      if (mine === undefined) continue
      known.set(path, mine && { id, path, cwd: mine.cwd, offset: -1, size: -1, seen: null, turn: null, prompt: '', asks: [], ran: null, unknown: false })
    }
  }

  // From the end: where the lines end, when the last one was written, and the last turn event.
  function fromEnd(c, fd, size) {
    Object.assign(c, { turn: null, prompt: '', asks: [], ran: null, seen: null, unknown: false })
    const end = lineStart(fd, size)
    c.offset = end ?? size
    if (!end) return
    const last = lineStart(fd, end - 1)
    c.seen = last === null ? now() : stampOf(slice(fd, last, Math.min(end, last + HEAD_BYTES)))
    if (c.seen !== null && now() - c.seen > KEEP_MS) return // read when it grows again
    // On the way back, the questions nobody has answered: whatever the user said closes those before it.
    const asks = []
    let closed = false
    const note = ({ payload }) => {
      if (payload.type === 'turn_context') c.ran ??= payload // the last one: a long turn says it again
      else if (payload.type === 'user_message' || payload.item?.type === 'UserMessage') closed = true
      else if (payload.type === 'item_completed' && !closed) asks.unshift(...questionsOf(payload.item))
    }
    const found = lastEvent(fd, Math.max(0, end - SCAN_BYTES), end, [...MARKS, CONTEXT, SPOKEN, ...ASKED], (event, start) => (TURN_EVENTS.has(event.payload.type) ? { event, start } : note(event)))
    c.unknown = !found && end > SCAN_BYTES // a turn so long that its start is out of reach
    if (!found) return
    applyEvent(c, found.event)
    // What was asked stands shortly after the turn's start, which can be far back for an ended one.
    const working = c.turn.state === 'working'
    const began = working ? found.start : lastEvent(fd, Math.max(0, found.start - SCAN_BYTES), found.start, [STARTED, CONTEXT, SPOKEN, ...ASKED], (event, start) => (event.payload.type === 'task_started' ? start : note(event)))
    c.asks = asks
    if (began !== null) c.prompt = askedIn(fd, began, working ? end : found.start)
  }
  // The last thing asked in [start, end), as grow() has it (of a very long turn: near its start).
  function askedIn(fd, start, end) {
    const one = { prompt: '' }
    const buffer = slice(fd, start, Math.min(end, start + CHUNK))
    for (let a = 0; a < buffer.length; ) {
      const nl = buffer.indexOf(NEWLINE, a)
      if (nl === -1) break
      const head = buffer.subarray(a, Math.min(nl, a + HEAD_BYTES))
      if (ASKED.some((mark) => head.includes(mark)) && nl - a <= PARSE_BYTES) {
        const event = parse(buffer.subarray(a, nl))
        if (event) applyEvent(one, event)
      }
      a = nl + 1
    }
    return one.prompt
  }

  function grow(c, fd, size) {
    const buffer = slice(fd, c.offset, size)
    let a = 0
    let seen = null
    for (;;) {
      const nl = buffer.indexOf(NEWLINE, a)
      if (nl === -1) break
      const head = buffer.subarray(a, Math.min(nl, a + HEAD_BYTES))
      const wanted = MARKS.some((mark) => head.includes(mark)) || head.includes(CONTEXT) || ASKED.some((mark) => head.includes(mark)) || (head.includes(SPOKEN) && buffer.subarray(a, nl).includes(QUESTIONS))
      const event = !wanted ? null : nl - a <= PARSE_BYTES ? parse(buffer.subarray(a, nl)) : parseHead(head)
      if (event) applyEvent(c, event)
      seen = stampOf(head) ?? seen
      a = nl + 1
    }
    c.offset += a // a line still being written is read again when it is whole
    c.seen = seen ?? now() // (what it says: this look may come hours after the line was written)
  }

  function refresh(c) {
    let fd
    try {
      const { size } = statSync(c.path)
      if (size === c.size) return true
      fd = openSync(c.path, 'r')
      const first = c.offset < 0 || size < c.offset || size - c.offset > GROWTH_BYTES || (c.turn === null && c.seen !== null && now() - c.seen > KEEP_MS)
      if (first) fromEnd(c, fd, size)
      else grow(c, fd, size)
      c.size = size
      return true
    } catch (error) {
      if (error.code !== 'ENOENT') return true // busy: as it was, until the next time
      known.delete(c.path)
      return false
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }

  // Conversation names as the app shows them; the last line of an id counts.
  function readNames() {
    const path = join(home, 'session_index.jsonl')
    try {
      const stat = statSync(path)
      const stamp = `${stat.mtimeMs}:${stat.size}`
      if (stamp === names.stamp) return
      const byId = new Map()
      for (const line of readFileSync(path, 'utf8').split('\n')) {
        try {
          const entry = JSON.parse(line)
          if (typeof entry?.id === 'string' && typeof entry.thread_name === 'string') byId.set(entry.id, entry.thread_name)
        } catch {}
      }
      names = { stamp, byId }
    } catch {}
  }

  function view(c) {
    const turn = c.turn
    const still = (turn?.state ?? 'working') === 'working' && now() - c.seen > STILL_MS
    return {
      id: c.id, cwd: c.cwd, title: names.byId.get(c.id) ?? '', turn: turn?.id ?? null, state: turn?.state ?? 'working',
      at: turn && turn.state !== 'working' ? turn.at : c.seen, startedAt: turn?.state === 'working' ? turn.at : null, still,
      prompt: c.prompt, answer: turn?.answer ?? '', error: turn?.error ?? null, asks: c.asks, model: c.ran?.model ?? null, effort: c.ran?.effort ?? null,
    }
  }
  // One that was opened and never asked anything has no turn: not listed. An ended turn counts from
  // its end: opening an old conversation writes a line too.
  const listed = (c) => c && (c.turn || c.unknown) && c.seen !== null && now() - (c.turn && c.turn.state !== 'working' ? c.turn.at : c.seen) <= KEEP_MS

  function poll() {
    if (now() - walkedAt >= RESCAN_MS || now() < walkedAt) {
      rescan()
      walkedAt = now()
    }
    readNames()
    for (const c of [...known.values()]) if (c) refresh(c)
    // One conversation with two records (it was moved or copied): the one written last.
    const byId = new Map()
    for (const c of known.values()) if (listed(c) && !(byId.get(c.id)?.seen > c.seen)) byId.set(c.id, c)
    return [...byId.values()].map(view)
  }

  // Codex writes how much of the plan is used after every answer of its model, into the record of
  // whoever asked. The newest number counts, from any record: a helper's may be a day ahead of its
  // conversation's own (seen 2026-12-24: 100% against 77%). Of the other records only these numbers
  // are read. A number is as old as the last answer, and void once its window has started anew.
  // The record written last comes first, and none that was written before the number known: most are
  // never opened. Where no record has a number (Codex used with an API key) nothing ends the
  // search, so it goes on at the next look once it has read USAGE_WORK.
  const searched = new Map() // record path -> { size, end }: how far it was searched
  let plan = null
  let usageAt = -Infinity
  let clock = null // now() against steady() when the search began
  function readUsage() {
    const soon = now() + AHEAD_MS
    // The clock was set: the number that was the newest by the old one may not be, and one that lay
    // ahead of it may count now. The search begins anew.
    const set = now() - steady()
    if (clock === null || Math.abs(set - clock) > AHEAD_MS) {
      clock = set
      plan = null
      searched.clear()
    }
    const there = new Set(paths)
    for (const path of searched.keys()) if (!there.has(path)) searched.delete(path)
    const grown = []
    for (const path of paths) {
      try {
        const { size, mtimeMs } = statSync(path)
        if (searched.get(path)?.size !== size && now() - mtimeMs < USAGE_WINDOWS.month * 60_000) grown.push({ path, size, mtimeMs })
      } catch {} // gone
    }
    const from = bytesRead
    let opened = 0
    for (const { path, size, mtimeMs } of grown.sort((a, b) => b.mtimeMs - a.mtimeMs)) {
      if (plan && mtimeMs + AHEAD_MS < plan.at) break
      if (bytesRead - from + opened * FIRST_BYTES >= USAGE_WORK) return false
      let fd
      try {
        const before = searched.get(path)
        opened += 1
        fd = openSync(path, 'r')
        const end = lineStart(fd, size, USAGE_BYTES) ?? 0
        const floor = Math.max(0, end - USAGE_BYTES, before && before.end <= end ? before.end : 0)
        plan = lastEvent(fd, floor, end, COUNTED, (event) => {
          if (event.at > soon) return undefined // never taken: later answers have earlier times
          return plan && event.at !== null && event.at <= plan.at ? null : planUsage(event) ?? undefined
        }) ?? plan
        searched.set(path, { size, end })
      } catch {} // busy or gone: the next look
      finally {
        if (fd !== undefined) closeSync(fd)
      }
    }
    return true
  }
  function usage() {
    if (now() - usageAt >= usageEveryMs || now() < usageAt) {
      usageAt = readUsage() ? now() : -Infinity
    }
    const windowOf = (minutes) => {
      const w = plan?.windows.find((one) => Math.abs(one.minutes - minutes) <= minutes / 20 && one.resetsAt > now())
      return w ? { percent: w.percent, resetsAt: w.resetsAt } : null
    }
    const [fiveHour, weekly, month] = [windowOf(USAGE_WINDOWS.fiveHour), windowOf(USAGE_WINDOWS.weekly), windowOf(USAGE_WINDOWS.month)]
    return { fiveHour, weekly, month, at: fiveHour || weekly || month ? plan.at : null }
  }

  // One conversation as it is right now, for a phrase about to be sent to it; null when not listed.
  function look(id) {
    const c = [...known.values()].filter((one) => one?.id === id && listed(one)).sort((a, b) => b.seen - a.seen)[0]
    if (!c || !refresh(c)) return null
    return { ...view(c), path: c.path, from: c.offset }
  }

  return { poll, look, usage }
}

// The records of a conversation, listed or not, for the check of a phrase sent before: { files } the
// ones that can be searched, archived ones too; packed: the app has compressed one (.jsonl.zst),
// which cannot.
export function codexRecords(home, id) {
  const files = []
  let packed = false
  for (const folder of ['sessions', 'archived_sessions']) {
    let paths
    try {
      paths = readdirSync(join(home, folder), { recursive: true }).map(String)
    } catch {
      continue
    }
    for (const path of paths) {
      if (path.endsWith(`-${id}.jsonl`)) files.push(join(home, folder, path))
      else if (path.endsWith(`-${id}.jsonl.zst`)) packed = true
    }
  }
  return { files, packed }
}

// The turns that began in the record after byte `from` (where a line begins): { queue, other, end }.
// queue: one that a queued message started (the app says so: turn_trigger); other: any other one;
// end: where the next look starts.
export function turnsSince(path, from) {
  const seen = { queue: false, other: false, end: from }
  const fd = openSync(path, 'r')
  try {
    const { size } = fstatSync(fd)
    let inside = false // of a line longer than a read: such a one begins no turn
    for (let at = from; at < size; ) {
      const buffer = slice(fd, at, Math.min(size, at + CHUNK))
      let a = 0
      for (let nl = buffer.indexOf(NEWLINE); nl !== -1; nl = buffer.indexOf(NEWLINE, a)) {
        const event = !inside && buffer.subarray(a, Math.min(nl, a + HEAD_BYTES)).includes(STARTED) ? parse(buffer.subarray(a, nl)) : null
        if (event?.payload.type === 'task_started') seen[event.payload.turn_attribution?.turn_trigger === 'queue' ? 'queue' : 'other'] = true
        inside = false
        a = nl + 1
      }
      if (a > 0) seen.end = at + a
      else inside = true
      if (at + buffer.length >= size || !buffer.length) break
      at = a > 0 ? seen.end : at + buffer.length
    }
    return seen
  } finally {
    closeSync(fd)
  }
}

// Whether the record holds the message sent under `clientId`, from byte `from` on. The app writes
// the id a message was queued under into the turn it starts. { found, end }: `end` is where the next
// look starts (an id split over two looks is not missed).
export function recordHas(path, clientId, from = 0) {
  const needles = [Buffer.from(`"client_id":"${clientId}"`), Buffer.from(`"client_id": "${clientId}"`)]
  const overlap = needles[1].length - 1
  const fd = openSync(path, 'r')
  try {
    const { size } = fstatSync(fd)
    let at = from <= size ? from : 0
    while (at < size) {
      const buffer = slice(fd, at, Math.min(size, at + CHUNK))
      if (needles.some((needle) => buffer.includes(needle))) return { found: true, end: size }
      if (at + buffer.length >= size) break
      at += buffer.length - overlap
    }
    return { found: false, end: Math.max(from <= size ? from : 0, size - overlap) }
  } finally {
    closeSync(fd)
  }
}
