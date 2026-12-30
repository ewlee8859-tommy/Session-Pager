// Permission requests answered on the glasses.
// The PermissionRequest hook (bridge/permission-hook.mjs) asks the bridge and waits. The bridge
// holds that request only when the glasses may answer it; otherwise it answers "no decision" at
// once and the normal dialog (PC, phone app) is the only way, as without the hook.
// Never an automatic allow: every allow comes from a tap on the glasses.
//
// The same queue holds turn-end questions (`via: 'stop'`, bridge/turn-ask.mjs): what a session
// asked when its turn ended. The background Stop hook waits for those much longer, and the pick
// goes back as one line of text instead of a permission decision.
import { randomBytes } from 'node:crypto'
import { clip, projectName, redact, toolSummary } from './state.mjs'
import { lines } from './i18n.mjs'
import { answerText, sayText, spokenLine } from './turn-ask.mjs'
import { TURN_END_HOOK_S } from './config.mjs'

export const HOLD_MS = 290_000 // the hook's own timeout is 300 s (bridge/install.mjs)
// A turn-end question or an open turn: an hour (the setting 'hour', bridge/config.mjs SAY_HOLDS), or
// up to the Stop hook's own limit ('any'). The hook would end 10 s before it, the bridge 20 s.
export const ASK_HOLD_MS = 3_580_000
export const ASK_HOLD_ANY_MS = TURN_END_HOOK_S * 1000 - 20_000
export const MAX_DETAIL = 1500 // the glasses page through all of it before the choices appear

const firstLines = (text, max) => clip(redact(String(text ?? '').replace(/\r\n?/g, '\n').trim()), max)

// The lines the glasses show under the tool name.
function detailOf(toolName, input = {}) {
  if (typeof input.command === 'string') return firstLines(input.command, MAX_DETAIL)
  if (typeof input.file_path === 'string') {
    const change = typeof input.new_string === 'string' ? input.new_string : typeof input.content === 'string' ? input.content : ''
    return firstLines(change ? `${input.file_path}\n${change}` : input.file_path, MAX_DETAIL)
  }
  const first = ['url', 'query', 'pattern', 'description', 'prompt'].map((k) => input[k]).find((v) => typeof v === 'string')
  return firstLines(first ?? '', MAX_DETAIL)
}

function questionsOf(input = {}) {
  const list = Array.isArray(input.questions) ? input.questions : []
  return list.map((q) => ({
    question: firstLines(q?.question, 200),
    header: firstLines(q?.header, 20),
    options: (Array.isArray(q?.options) ? q.options : []).map((o) => ({
      label: firstLines(typeof o === 'string' ? o : o?.label, 60),
      description: firstLines(typeof o === 'string' ? '' : o?.description, 200),
    })),
  }))
}

// What the hook prints. null = no decision (the dialog stays as it is).
export function hookOutput(decision) {
  return decision ? { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } } : null
}

// lang: () => 'ko' | 'en', the language of the lines a session reads (bridge/i18n.mjs).
// askHoldMs: how long a turn-end question or an open turn is held, or a function giving it now
// (the bridge reads the setting; rehold() applies a change to what is held).
// Ends of a request that say it was answered or is gone. ('hook ended': whoever ran the waiting hook stopped it.)
const ANSWERED = new Set(['allowed', 'denied', 'answered', 'answered elsewhere', 'hook ended'])

export function createApprovals({ now = Date.now, holdMs = HOLD_MS, askHoldMs = ASK_HOLD_MS, audit = () => {}, onChange = () => {}, onHelperAnswered = () => {}, lang = () => 'ko' } = {}) {
  const askHold = () => (typeof askHoldMs === 'function' ? askHoldMs() : askHoldMs)
  const pending = new Map()
  // A turn-end entry takes the id its turn's end was given (bridge/server.mjs, turnEnds), so the
  // glasses can tell the turn they showed from a later one.
  const newId = (wanted = null) => (typeof wanted === 'string' && /^[\w-]{1,40}$/.test(wanted) && !pending.has(wanted) ? wanted : randomBytes(9).toString('base64url'))

  // Adds a request. `glasses` false = shown only (the hook gets "no decision" at once).
  // Returns { entry, wait }: wait resolves with the hook output (or null).
  // hookAt (here and below): when the hook that asked started (bridge/config.mjs, AT_HEADER).
  function add(input, { glasses, reason, hookAt = null }) {
    const id = randomBytes(9).toString('base64url')
    const toolName = String(input?.tool_name ?? '')
    const kind = toolName === 'AskUserQuestion' ? 'question' : 'tool'
    const entry = {
      id,
      sessionId: String(input?.session_id ?? ''),
      project: projectName(input?.cwd),
      kind,
      tool: toolName,
      summary: kind === 'question' ? clip(`질문: ${questionsOf(input?.tool_input)[0]?.question ?? ''}`, 120) : toolSummary(toolName, input?.tool_input),
      detail: kind === 'question' ? '' : detailOf(toolName, input?.tool_input ?? {}),
      questions: kind === 'question' ? questionsOf(input?.tool_input) : [],
      at: now(),
      glasses: Boolean(glasses),
      reason: glasses ? '' : reason,
      input: input?.tool_input ?? {},
      toolUseId: typeof input?.tool_use_id === 'string' ? input.tool_use_id : '',
      helper: typeof input?.agent_id === 'string' ? input.agent_id.slice(0, 64) : '', // which helper of the session asks
      hookAt: typeof hookAt === 'number' ? hookAt : null,
    }
    let settle
    const wait = new Promise((ok) => (settle = ok))
    entry.settle = settle
    entry.timer = setTimeout(() => release(id, 'expired'), holdMs)
    if (!entry.glasses) settle(null)
    pending.set(id, entry)
    onChange()
    return { entry, wait }
  }

  // When a turn that ended at `at` stops taking an answer or a phrase (the hold time now).
  const holdEnds = (at) => at + askHold()
  // A held turn's timer: its hold runs from `entry.at`, at once when that time has passed.
  const holdTimer = (entry) => setTimeout(() => release(entry.id, 'expired'), Math.max(0, holdEnds(entry.at) - now()))

  // Adds what a session asked when its turn ended: one question, one pick. `wait` resolves with
  // { text } (the line that wakes the session) or null. An older question of the same session
  // is over: only the newest turn's question can still be answered.
  // since: when the turn ended, for a turn held again after a restart (bridge/server.mjs): its hold
  // runs from then, as it did before. Else from now.
  function addAsk(input, { question, detail = '', options = [] }, { hookAt = null, noSay = null, id: wanted = null, since = null } = {}) {
    const sessionId = String(input?.session_id ?? '')
    endAsks(sessionId, 'new turn ended')
    const id = newId(wanted)
    const labels = options.map((label) => String(label))
    const entry = {
      id,
      sessionId,
      project: projectName(input?.cwd),
      kind: 'question',
      via: 'stop',
      tool: 'Stop',
      summary: clip(`질문: ${firstLines(question, 200)}`, 120),
      detail: firstLines(detail, MAX_DETAIL),
      questions: [{ question: firstLines(question, 200), header: '', options: labels.map((label) => ({ label: firstLines(label, 60), description: '' })) }],
      at: typeof since === 'number' ? since : now(),
      glasses: true,
      reason: '',
      input: { question: String(question), options: labels },
      toolUseId: '',
      hookAt: typeof hookAt === 'number' ? hookAt : null,
    }
    // noSay: why this turn takes no phrase (its end names something risky): only its options.
    if (noSay) entry.noSay = noSay
    let settle
    const wait = new Promise((ok) => (settle = ok))
    entry.settle = settle
    pending.set(id, entry)
    entry.timer = holdTimer(entry)
    onChange()
    return { entry, wait }
  }

  // A turn that ended without a question, kept open so a phrase can still be sent to it
  // ("말 보내기"). Not a request: list() leaves it out and nothing is written to the audit log
  // until a phrase is sent. `wait` resolves with { text } or null like a question's.
  function addOpen(input, { hookAt = null, id: wanted = null, since = null } = {}) {
    const sessionId = String(input?.session_id ?? '')
    endAsks(sessionId, 'new turn ended')
    const id = newId(wanted)
    const entry = {
      id, sessionId, project: projectName(input?.cwd), kind: 'open', via: 'stop', tool: 'Stop',
      summary: '', detail: '', questions: [], at: typeof since === 'number' ? since : now(), glasses: true, reason: '', input: {}, toolUseId: '',
      hookAt: typeof hookAt === 'number' ? hookAt : null,
    }
    let settle
    const wait = new Promise((ok) => (settle = ok))
    entry.settle = settle
    pending.set(id, entry)
    entry.timer = holdTimer(entry)
    onChange()
    return { entry, wait }
  }

  // The hold time changed: every held turn now ends that long after it ended, at once if that
  // time has passed (1시간 chosen while a turn is two hours old).
  function rehold() {
    for (const entry of [...pending.values()]) {
      if (entry.via !== 'stop') continue
      clearTimeout(entry.timer)
      const left = entry.at + askHold() - now()
      if (left <= 0) release(entry.id, 'expired')
      else entry.timer = setTimeout(() => release(entry.id, 'expired'), left)
    }
  }

  // Sends a phrase to the session's ended turn (an open turn, or one whose question is still
  // waiting: the phrase is then the answer). { status, entry } like decide(). entryId: the turn
  // the glasses showed (its question, or the open turn whose answer was read): a later turn of
  // the session does not take a phrase picked for that one.
  // phone: '폰에서 직접 입력' instead of a phrase: the turn gets the fixed request line (text is
  // null) and the audit log 'phone … phone input'.
  // spoken: words the wearer said and read (bridge/voice.mjs). The audit log gets their length only.
  const takesPhrase = (e) => e.via === 'stop' && e.glasses && !e.noSay
  function say(sessionId, text, entryId = null, { phone = false, spoken = false, allow = [] } = {}) {
    const entry = entryId === null
      ? [...pending.values()].find((e) => takesPhrase(e) && e.sessionId === sessionId)
      : [pending.get(entryId)].find((e) => e && takesPhrase(e) && e.sessionId === sessionId)
    if (!entry) return { status: 404, error: 'gone' }
    if (phone) {
      entry.summary = 'phone input'
      finish(entry, { text: lines(lang()).phone }, 'phone')
      return { status: 200, entry }
    }
    entry.picked = spoken ? `(spoken, ${[...text].length} characters${allow.length ? `, ${allow.join(' and ')} allowed` : ''})` : text
    entry.summary = entry.summary || 'say'
    finish(entry, spoken ? { text: spokenLine(text, lang(), allow), spoken, allow } : { text: sayText(text, lang()) }, 'said')
    return { status: 200, entry }
  }

  // Sessions a phrase can be sent to right now, and the turn of each that takes it.
  const sayable = () => [...new Set([...pending.values()].filter(takesPhrase).map((e) => e.sessionId))]
  const sayIds = () => Object.fromEntries([...pending.values()].filter(takesPhrase).map((e) => [e.sessionId, e.id]))

  // Closes the turn-end question a session still has open (a newer turn of it has ended).
  function endAsks(sessionId, why) {
    for (const entry of [...pending.values()]) if (entry.via === 'stop' && entry.sessionId === sessionId) finish(entry, null, why)
  }

  // A request of this helper is still open here.
  const holds = (sessionId, helper) => [...pending.values()].some((e) => e.helper === helper && e.sessionId === sessionId)

  function finish(entry, output, outcome) {
    clearTimeout(entry.timer)
    pending.delete(entry.id)
    entry.settle(output)
    // (Expired, turned off, the glasses away: the PC's own dialog still asks.)
    if (entry.helper && ANSWERED.has(outcome) && !holds(entry.sessionId, entry.helper)) onHelperAnswered(entry.sessionId, entry.helper)
    if (entry.kind !== 'open' || outcome === 'said' || outcome === 'phone') audit(outcome, entry)
    onChange()
  }

  // A tap on the glasses. choice: 'allow' | 'deny'; answers: option index per question. No choice
  // hands a request back to the phone or PC (owner 2026-12-08: not needed): the PC answers it
  // in its own dialog, and its later events close it here.
  function decide(id, { choice, answers } = {}) {
    const entry = pending.get(id)
    if (!entry) return { status: 404, error: 'gone' }
    if (!entry.glasses) return { status: 409, error: 'phone only' }
    if (entry.kind === 'open') return { status: 404, error: 'gone' }
    if (entry.via === 'stop') {
      if (choice !== 'allow') return { status: 400, error: 'choice' }
      const label = Array.isArray(answers) && answers.length === 1 ? entry.input.options[answers[0]] : undefined
      if (typeof label !== 'string') return { status: 400, error: 'answers' }
      entry.picked = label
      finish(entry, { text: answerText(entry.input.question, label, lang()) }, 'answered')
      return { status: 200, entry }
    }
    if (entry.kind === 'question') {
      if (choice !== 'allow') return { status: 400, error: 'choice' }
      const original = Array.isArray(entry.input?.questions) ? entry.input.questions : []
      if (!Array.isArray(answers) || answers.length !== original.length) return { status: 400, error: 'answers' }
      const picked = {}
      for (let i = 0; i < original.length; i += 1) {
        const options = Array.isArray(original[i]?.options) ? original[i].options : []
        const option = options[answers[i]]
        const label = typeof option === 'string' ? option : option?.label
        if (typeof label !== 'string') return { status: 400, error: 'answers' }
        picked[original[i].question] = label
      }
      entry.picked = Object.values(picked).join(' / ')
      finish(entry, hookOutput({ behavior: 'allow', updatedInput: { ...entry.input, answers: picked } }), 'answered')
      return { status: 200, entry }
    }
    if (choice === 'allow') finish(entry, hookOutput({ behavior: 'allow' }), 'allowed')
    else if (choice === 'deny') finish(entry, hookOutput({ behavior: 'deny', message: lines(lang()).deny }), 'denied')
    else return { status: 400, error: 'choice' }
    return { status: 200, entry }
  }

  // Ends a request without a decision: expired, the hook went away, or the session moved on.
  function release(id, why) {
    const entry = pending.get(id)
    if (entry) finish(entry, null, why)
  }

  // Later hook events of the same session. A finished tool call ends only its own request
  // (tool_use_id, else the same tool and input); a new prompt, a stop or the end ends them all.
  // A turn-end question outlives the Stop event of its own turn (that event and the waiting
  // hook arrive in either order) and tool events (a background task of the session may still
  // run): the user's next prompt, a failed turn or the session's end closes it.
  // at: when the event's hook started (bridge/config.mjs, AT_HEADER). Claude Code does not wait
  // for the event hooks, so one can arrive after a request made after it (this turn's own
  // prompt, say): an event older than the request's hook ends nothing.
  // A helper's request is not over with the session's turn, nor when another task wakes the session:
  // helperAsks(helper) says whether it still asks (bridge/state.mjs), and the request ends with that,
  // whatever the event. (Without it, as when the session is archived, it ends like any other.)
  function sessionEvent(input, at = null, helperAsks = null) {
    const sessionId = String(input?.session_id ?? '')
    const event = input?.hook_event_name
    const ends = ['UserPromptSubmit', 'Stop', 'StopFailure', 'SessionEnd'].includes(event)
    const toolDone = event === 'PostToolUse' || event === 'PostToolUseFailure'
    const helper = typeof input?.agent_id === 'string' ? input.agent_id.slice(0, 64) : ''
    if (!ends && !toolDone && !helperAsks) return
    for (const entry of [...pending.values()]) {
      if (entry.sessionId !== sessionId) continue
      if (entry.helper && helperAsks && !helperAsks(entry.helper)) {
        finish(entry, null, 'session moved on')
        continue
      }
      if (!ends && !toolDone) continue
      if (typeof at === 'number' && typeof entry.hookAt === 'number' && at < entry.hookAt) continue
      if (entry.via === 'stop') {
        if (ends && event !== 'Stop') finish(entry, null, 'session moved on')
        continue
      }
      const same = entry.toolUseId && input.tool_use_id
        ? entry.toolUseId === input.tool_use_id
        : entry.helper === helper && entry.tool === input.tool_name && (entry.kind === 'question' || JSON.stringify(entry.input) === JSON.stringify(input.tool_input ?? {}))
      if (ends && entry.helper && event !== 'SessionEnd' && helperAsks) continue // it still asks
      if (ends || same) finish(entry, null, ends ? 'session moved on' : 'answered elsewhere')
    }
  }

  // What the glasses get (no raw tool input).
  function list() {
    return [...pending.values()]
      .filter((entry) => entry.kind !== 'open')
      .sort((a, b) => a.at - b.at)
      .map(({ id, sessionId, project, kind, via = 'permission', tool, summary, detail, questions, at, glasses, reason }) =>
        ({ id, sessionId, project, kind, via, tool, summary, detail, questions, at, glasses, reason }))
  }

  function close() {
    for (const entry of [...pending.values()]) finish(entry, null, 'bridge stopped')
  }

  // Requests the glasses can no longer answer (they stopped polling, or approval was turned off).
  // asks: false keeps turn-end questions: nothing on the PC waits for them, so they stay until
  // the glasses come back, the user answers on the PC, or they expire.
  // open: true (with asks: false) closes only the turns kept open for a phrase.
  function releaseHeld(why, { asks = true, open = false } = {}) {
    for (const entry of [...pending.values()]) {
      if (!entry.glasses) continue
      if (open ? entry.kind === 'open' : asks || entry.via !== 'stop') finish(entry, null, why)
    }
  }

  return { add, addAsk, addOpen, say, sayable, sayIds, endAsks, rehold, holdEnds, decide, release, releaseHeld, holds, sessionEvent, list, close, size: () => pending.size }
}
