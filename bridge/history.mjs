// "이전 대화 읽기": the last few turns of a session, read from its own transcript on this PC.
// The hooks carry only the last answer; an older answer is in the transcript the hook input
// names (`transcript_path`). Only files inside Claude's own folder are read (bridge/title.mjs),
// only the end of the file, and only what the user typed and what the session answered in
// text: no tool input or output, no thinking, no system notices. Credentials are masked the
// same way as everywhere else.
// Also, for a turn held again after the bridge restarted (turnAfter): whether the session went on
// after the turn, and the turn's "next step" call, which the glasses then ask again as before. And,
// for a session opened again (endBefore): how it had ended.
// Nothing of it is kept or logged.
import { open } from 'node:fs/promises'
import { clip, plainText, redact } from './state.mjs'
import { allowedTranscript, claudeRoots } from './title.mjs'
import { WRAP_UP } from './turn-ask.mjs'

const TAIL_BYTES = 2 * 1024 * 1024
export const MAX_TURNS = 6
const MAX_PROMPT = 300 // characters kept from what the user typed
const MAX_ANSWER = 1500 // characters kept from each answer

// Notices Claude Code puts into the conversation as user entries: not what the user said.
const NOTICE = /^\s*(<[a-z][\w-]*[\s>]|\[Request interrupted|This session is being continued from a previous conversation|Caveat: )/i

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  if (content.some((block) => block?.type === 'tool_result')) return '' // a tool's output, not a prompt
  return content.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n')
}

// Turns from transcript lines, oldest first: [{ role: 'user' | 'assistant', text, at }].
// One user entry and the last text the session wrote before the next one. `cut` = the first
// line may be half a line (the file was read from the middle).
export function turnsFrom(text, { cut = false, maxTurns = MAX_TURNS } = {}) {
  const turns = [] // { prompt, at, answer, answerAt }
  const lines = text.split('\n')
  for (let i = cut ? 1 : 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (!line || (!line.includes('"type":"user"') && !line.includes('"type":"assistant"'))) continue
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue // a line being written right now
    }
    if (entry.isSidechain || entry.isMeta || entry.isCompactSummary) continue
    const at = Date.parse(entry.timestamp ?? '') || null
    if (entry.type === 'user' && entry.message?.role === 'user') {
      const prompt = textOf(entry.message.content).trim()
      if (!prompt || NOTICE.test(prompt)) continue
      turns.push({ prompt, at, answer: '', answerAt: null })
    } else if (entry.type === 'assistant' && entry.message?.role === 'assistant' && turns.length) {
      const answer = textOf(entry.message.content).trim()
      if (!answer) continue
      const turn = turns.at(-1)
      turn.answer = answer // the last text of the turn is its answer
      turn.answerAt = at
    }
  }
  const items = []
  for (const turn of turns.slice(-maxTurns)) {
    items.push({ role: 'user', text: clip(redact(turn.prompt.replace(/\s+/g, ' ')), MAX_PROMPT), at: turn.at })
    if (turn.answer) items.push({ role: 'assistant', text: clip(redact(plainText(turn.answer)), MAX_ANSWER), at: turn.answerAt })
  }
  return items
}

// The end of the transcript at `path` (up to TAIL_BYTES) and whether its first line may be cut, or
// null when it may not or cannot be read.
async function readTail(path, roots) {
  if (!allowedTranscript(path, roots)) return null
  let file
  try {
    file = await open(path, 'r')
    const { size } = await file.stat()
    const length = Math.min(size, TAIL_BYTES)
    const buffer = Buffer.alloc(length)
    await file.read(buffer, 0, length, size - length)
    return { text: buffer.toString('utf8'), cut: size > length }
  } catch {
    return null
  } finally {
    await file?.close()
  }
}

// The last turns of the transcript at `path`, or null when it may not or cannot be read.
export async function readHistory(path, roots = claudeRoots()) {
  const tail = await readTail(path, roots)
  return tail && turnsFrom(tail.text, { cut: tail.cut })
}

// A user entry that is no tool's output: what the user typed (a slash command too), or a notice
// that started a turn (a background task's end, a hook's feedback that woke the session).
const promptEntry = (entry) => entry.type === 'user' && !(Array.isArray(entry.message?.content) && entry.message.content.some((block) => block?.type === 'tool_result'))

// The user and assistant entries of transcript text, oldest first, without those of helpers.
function entriesOf(text, cut) {
  const entries = []
  const lines = text.split('\n')
  for (let i = cut ? 1 : 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (!line || (!line.includes('"type":"user"') && !line.includes('"type":"assistant"'))) continue
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      continue // a line being written right now
    }
    if (entry && (entry.type === 'user' || entry.type === 'assistant') && !entry.isSidechain) entries.push(entry)
  }
  return entries
}

// The "next step" call of the turn whose last entry is entries[end]: one made after the last entry the
// session did not write itself. Any such entry may have started the turn, isMeta ones too (a peer
// message or a helper's hand-back is isMeta with a turnOrigin; older ones may carry none), and a call
// found across it would be an earlier turn's question. In 470 calls in this PC's transcripts
// (2026-12-18) none had such an entry between it and its turn's last answer, so this loses no question
// of the turn; a lost one would only leave the turn open for a phrase.
function wrapUpOf(entries, end) {
  for (let i = end; i >= 0; i -= 1) {
    const entry = entries[i]
    if (promptEntry(entry)) break
    const blocks = entry.type === 'assistant' && Array.isArray(entry.message?.content) ? entry.message.content : []
    const call = blocks.findLast((block) => block?.type === 'tool_use' && block.name === WRAP_UP)
    if (call) return call.input && typeof call.input === 'object' ? call.input : {}
  }
  return null
}

// What the transcript says of a turn whose Stop hook started at `at` (ms), for a turn held again
// after the bridge restarted (bridge/server.mjs, heldAgain): null when the turn's end is not in the
// text (no answer written before `at`), else { moved, wrapUp }.
//   moved   the session went on after the turn's last answer: a prompt or a notice came, or the
//           session wrote more. Entries the session writes after a turn without going on (tool
//           output, its own records, the Stop hooks' summary) are not that.
//   wrapUp  the input of the turn's last "next step" call (bridge/turn-ask.mjs, WRAP_UP), or null.
// The end is found by time: the last answer written before the hook started (Claude Code writes the
// answer, then runs the Stop hooks). What came after it is found by place in the file, whatever its
// time says: a queued prompt can be stamped before the hook's start.
export function turnAfter(text, at, { cut = false } = {}) {
  const entries = entriesOf(text, cut)
  let end = -1
  for (let i = entries.length - 1; i >= 0 && end === -1; i -= 1) {
    const written = Date.parse(entries[i].timestamp ?? '')
    if (entries[i].type === 'assistant' && Number.isFinite(written) && written <= at) end = i
  }
  if (end === -1) return null
  const moved = entries.slice(end + 1).some((entry) => entry.type === 'assistant' || promptEntry(entry))
  return { moved, wrapUp: wrapUpOf(entries, end) }
}

// How a session had ended when it was opened again at `at` (ms: its SessionStart hook's start):
//   moved   it went on since: a prompt, a notice or an answer written after `at`
//   at      when it last wrote something before (ms), null when nothing of it is in the text
//   answer  the whole text of its last answer, when its last turn ended by itself; null when it was cut
//           off in the middle of its work (the app was closed), when a prompt has no answer, or when
//           something else came after the answer (a slash command, say)
//   wrapUp  that turn's "next step" call, as above
// A turn that ended by itself is told by the answer's own mark (stop_reason 'end_turn'). In this PC's
// transcripts (2026-12-26) 168 of the 175 texts that ended a turn had it (the other 7 'stop_sequence',
// with no Stop hook after them), and none of the 399 texts a tool call came after.
export function endBefore(text, at, { cut = false } = {}) {
  const entries = entriesOf(text, cut)
  const since = (entry) => Date.parse(entry.timestamp ?? '') > at
  const moved = entries.some((entry) => since(entry) && (entry.type === 'assistant' || promptEntry(entry)))
  const before = entries.filter((entry) => !since(entry))
  const end = before.findLastIndex((entry) => entry.type === 'assistant')
  if (end === -1) return { moved, at: null, answer: null, wrapUp: null }
  const written = Date.parse(before[end].timestamp ?? '')
  const { id, stop_reason: stop } = before[end].message ?? {}
  const own = before.filter((entry, i) => i === end || (i < end && typeof id === 'string' && entry.type === 'assistant' && entry.message?.id === id))
  const said = own.map((entry) => textOf(entry.message?.content)).filter(Boolean).join('\n\n').trim()
  const ended = stop === 'end_turn' && said !== '' && Number.isFinite(written) && !before.slice(end + 1).some(promptEntry)
  return { moved, at: Number.isFinite(written) ? written : null, answer: ended ? said : null, wrapUp: ended ? wrapUpOf(before, end) : null }
}

// turnAfter, and endBefore, for the transcript at `path`; null when it may not or cannot be read.
export async function readTurnEnd(path, at, roots = claudeRoots()) {
  const tail = await readTail(path, roots)
  return tail && turnAfter(tail.text, at, { cut: tail.cut })
}
export async function readEndBefore(path, at, roots = claudeRoots()) {
  const tail = await readTail(path, roots)
  return tail && endBefore(tail.text, at, { cut: tail.cut })
}
