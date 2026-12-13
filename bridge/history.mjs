// "이전 대화 읽기": the last few turns of a session, read from its own transcript on this PC.
// The hooks carry only the last answer; an older answer is in the transcript the hook input
// names (`transcript_path`). Only files inside Claude's own folder are read (bridge/title.mjs),
// only the end of the file, and only what the user typed and what the session answered in
// text: no tool input or output, no thinking, no system notices. Credentials are masked the
// same way as everywhere else.
import { open } from 'node:fs/promises'
import { clip, plainText, redact } from './state.mjs'
import { allowedTranscript, claudeRoots } from './title.mjs'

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

// The last turns of the transcript at `path`, or null when it may not or cannot be read.
export async function readHistory(path, roots = claudeRoots()) {
  if (!allowedTranscript(path, roots)) return null
  let file
  try {
    file = await open(path, 'r')
    const { size } = await file.stat()
    const length = Math.min(size, TAIL_BYTES)
    const buffer = Buffer.alloc(length)
    await file.read(buffer, 0, length, size - length)
    return turnsFrom(buffer.toString('utf8'), { cut: size > length })
  } catch {
    return null
  } finally {
    await file?.close()
  }
}
