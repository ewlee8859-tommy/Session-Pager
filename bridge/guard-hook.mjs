// Claude Code hooks that keep a session to the PC after an answer or a phrase from the glasses.
// bridge/install.mjs adds them with the turn-end answer hooks, in two events, and a third where
// every Claude Code on the PC knows it (2.1.332 or later; bridge/install.mjs, SKILL_EVENT):
//   PreToolUse            node guard-hook.mjs [--state <dir>] http://127.0.0.1:4177/guard
//   UserPromptSubmit      the same command
//   PreSkillShellCommand  the same command
// The address only names the bridge whose marks the hook reads (in that bridge's data folder):
// the hook calls nothing.
//
// A pick or a phrase from the glasses goes back to the session as text, and the session goes on
// with it. The word list keeps a turn whose end names a push, a release or a merge from taking
// one (bridge/turn-ask.mjs), but no word list tells every such ask apart, and a "go ahead" may
// lead anywhere. So when the bridge hands an answer or a phrase to a session (bridge/server.mjs:
// /stop-wait, and /permission for a question the session asked with AskUserQuestion), it first
// leaves a mark for that session in its data folder: guard/<id>.json. From then until the user
// types the next prompt in that session, a tool call the glasses could never approve as a command
// is denied, with a reason that tells the session to ask the user on the PC:
//   - a command the glasses' rules call risky (bridge/rules.mjs), run by Bash, PowerShell or
//     Monitor, or code run by REPL or Eval, or by any tool whose input holds it as 'command',
//     'cmd', 'code' or 'script'; and such a command inside a skill or a custom command, which
//     Claude Code runs as it loads one, in no tool call (PreSkillShellCommand);
//   - Edit, Write or NotebookEdit of a settings or secret file, or of a file outside the project;
//   - ExitWorktree that removes the worktree: its folder and its branch, and on request the
//     changes not committed in it ('git branch -d' and 'git worktree remove --force' are held);
//   - a task that runs as a session of its own, unattended, now or later: running a scheduled
//     task of the desktop app, making one or changing what it runs or when, and the same for a
//     cloud scheduled task (RemoteTrigger). Reading them, pausing one or renaming it goes on;
//   - an MCP tool whose name says it sends, publishes, releases, merges, pushes, uploads, submits,
//     posts, shares, deletes or pays, or one that drives a browser or the desktop, a few that
//     push, publish or delete under other names (move_to_cloud, clean_up_worktrees, an
//     artifact's edit_version, copy_file and declare_capabilities), and a write of a page's
//     database that deletes a record (db_write). Tools that only read (get, list, read, search)
//     go on, and so do the desktop app's tools (mcp__ccd_*) that only show or arrange
//     (mark_chapter, show_pane);
//   - Claude Code's own tools when they publish, upload, send or delete outside the PC (on
//     claude.ai, in the cloud, in another session: REMOTE_TOOLS). Reading with them goes on, and
//     so do writes that neither publish, upload, send nor delete, as with the MCP tools: rendering
//     a design preview, writing a page's data without deleting a record, resolving comments,
//     watching a page without answering its comments, pinning a page.
//     Starting a new session (start_session, hand_off_to_session, an agent the Agent tool runs in
//     the cloud) and the built-in SendMessage to another agent go on (a limit named in the
//     READMEs): that session or agent carries no mark.
// PreToolUse decides from the tool call first: anything else ends at once, reading nothing. A
// command too long to read at once is the one exception: the mark is looked at first, and only a
// session with one has it read (see READ_MS). It calls nothing, and on any error it prints nothing
// (the call goes on as without the hook).
// After words spoken to the glasses (the mark says so) the call is read once more, by bridge/spoken.mjs:
// files outside the project, words a command does not run and what the user allowed with the words go on
// (owner 2026-12-30). A pick and a phrase are held as before.
// UserPromptSubmit takes the mark away for a prompt the user typed. Claude Code sends this event
// also when a notice wakes the session (the wake-up with the pick itself, a background task that
// ended) and when a task the session scheduled fires (CronCreate, /loop): Claude Code names who
// sent the prompt (source), and a prompt that starts with a notice tag ("<task-notification>") or
// carries the line of a pick or a phrase is no typed one either; the mark stays. It prints nothing.
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import { glassesLine, toEn } from './i18n.mjs'
import { MAX_COMMAND, phoneOnlyReason, riskyCommandReason } from './rules.mjs'
import { WORD_ACTS, spokenCommandReason, spokenFileReason } from './spoken.mjs'

export const GUARD_FOLDER = 'guard'
// How long a mark counts when the user types nothing: a session left running overnight on an
// answer stays held, one whose mark was never taken away (its prompt hook did not run) does not
// stay held for good.
export const MARK_MS = 12 * 60 * 60_000
// How long what the words allowed counts at most. It ends with the turn (endGrant, called when the bridge
// hears of the turn's end); this is for a turn whose end it never hears of.
export const GRANT_MS = 2 * 60 * 60_000
// A command up to MAX_COMMAND characters is read whole at once, as on the glasses. A longer one is
// read whole by the same rules too (a pipe, a quote or a $( may carry a command over several
// lines), but only in a session with a mark, and in a worker thread that gets READ_MS: the time
// some rules take grows faster than the length (a page of blank lines takes one of them seconds),
// and the hook must end within its own time limit with an answer. A command not read in that
// time, or one over MAX_GUARDED characters, counts as risky ('긴 명령').
export const MAX_GUARDED = 64 * 1024
export const READ_MS = 3000
// What the first look gives a command over MAX_COMMAND characters: read it if the session has a mark.
export const LATER = Symbol('read if marked')

// --- The mark ---------------------------------------------------------------------------------
// The session id names the file, so only a plain id may: letters, digits, '-' and '_' (Claude
// Code's ids are UUIDs), and no name Windows keeps for a device. The bridge hands no answer to
// a session whose id cannot name a mark (bridge/server.mjs).
const DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)$/i
export function markName(id) {
  return typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id) && !DEVICE.test(id) ? `${id}.json` : null
}
export function markFile(dir, id) {
  const name = markName(id)
  return name ? join(dir, GUARD_FOLDER, name) : null
}

// Leaves the mark of a session (kind: 'answer', 'say' or 'phone'; spoken: the words were spoken, and
// allow: the acts the user allowed with them, for this turn). true once it is written; false when it
// could not be (the bridge then hands nothing on). Marks too old to count go at the same time.
export function writeMark(dir, id, kind, now = Date.now(), { spoken = false, allow = [] } = {}) {
  const file = markFile(dir, id)
  if (!file) return false
  try {
    mkdirSync(join(dir, GUARD_FOLDER), { recursive: true, mode: 0o700 })
    try {
      unlinkSync(`${file}.tmp`)
    } catch {}
    writeFileSync(`${file}.tmp`, `${JSON.stringify({ at: now, kind, ...(spoken ? { spoken: true, allow } : {}) })}\n`, { mode: 0o600 })
    renameSync(`${file}.tmp`, file)
  } catch {
    return false
  }
  pruneMarks(dir, now)
  return true
}

function pruneMarks(dir, now) {
  const folder = join(dir, GUARD_FOLDER)
  let names = []
  try {
    names = readdirSync(folder)
  } catch {
    return
  }
  for (const name of names) {
    try {
      if (/\.json(\.tmp)?$/.test(name) && now - statSync(join(folder, name)).mtimeMs > MARK_MS) unlinkSync(join(folder, name))
    } catch {}
  }
}

// The session's mark, if it still counts: { at, spoken, allow }; else null. The time in the file, or the
// file's own when what it holds cannot be read: a mark is there, so the session took something
// from the glasses (and nothing says it was spoken).
export function markOf(dir, id, now = Date.now()) {
  const file = markFile(dir, id)
  if (!file) return null
  let stat
  try {
    stat = statSync(file)
  } catch {
    return null
  }
  if (!stat.isFile()) return null
  let at = null
  let spoken = false
  let allow = []
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'))
    if (typeof value?.at === 'number' && Number.isFinite(value.at)) at = value.at
    spoken = at !== null && value.spoken === true
    if (spoken && Array.isArray(value.allow) && now - at < GRANT_MS && at <= now) allow = WORD_ACTS.filter((act) => value.allow.includes(act))
  } catch {}
  at ??= stat.mtimeMs
  return now - at < MARK_MS ? { at, spoken, allow } : null
}
export const markedAt = (dir, id, now = Date.now()) => markOf(dir, id, now)?.at ?? null

// The turn the words were for has ended at `now`: what they allowed is over, the mark stays. The bridge
// calls it at every turn end of the session; one from before the mark ends nothing. false when the mark
// could not be written anew (GRANT_MS then ends it).
export function endGrant(dir, id, now = Date.now()) {
  const mark = markOf(dir, id, now)
  return !mark?.allow.length || writeMark(dir, id, 'say', mark.at, { spoken: true })
}

// Takes the session's mark away. true when none is left.
export function clearMark(dir, id) {
  const file = markFile(dir, id)
  if (!file) return true
  try {
    unlinkSync(file)
  } catch (error) {
    return error?.code === 'ENOENT'
  }
  return true
}

// A prompt the user typed: not a notice that woke the session, nor one that carries the line of a
// pick or a phrase from the glasses (bridge/i18n.mjs, in either language). Claude Code's notices
// start with a tag ("<task-notification>"); a prompt that starts with a common HTML tag (a
// snippet pasted in: "<b>bold</b> 이거 고쳐") or quotes "Session Pager:" is the user's own. A tag
// not known here counts as a notice: the mark stays until the user types again.
// source: who sent the prompt, as Claude Code names it ('user' typed it, 'sdk' sent it through
// claude -p or the Agent SDK; 'system', 'loop_wakeup', 'schedule_wakeup' and 'poll_event' are
// the program's own turns: a notice, a message from elsewhere, a task the session scheduled).
// Older versions leave it out; then the text decides alone. A source not known here is no typed
// prompt.
const TYPED_SOURCES = new Set(['user', 'sdk'])
const HTML_TAGS = new Set(['a', 'b', 'i', 'u', 's', 'p', 'br', 'hr', 'em', 'strong', 'small', 'code', 'pre', 'kbd', 'span', 'div', 'img', 'svg', 'ul', 'ol', 'li', 'dl', 'dt', 'dd',
  'table', 'tr', 'td', 'th', 'thead', 'tbody', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'html', 'head', 'body', 'header', 'footer', 'nav', 'main', 'section', 'article', 'aside', 'form',
  'input', 'button', 'label', 'select', 'textarea', 'script', 'style', 'link', 'meta', 'iframe', 'video', 'audio', 'canvas', 'blockquote', 'details', 'template'])
export function typedPrompt(prompt, source = undefined) {
  if (source !== undefined && !TYPED_SOURCES.has(source)) return false
  if (typeof prompt !== 'string' || glassesLine(prompt) !== null) return false
  const tag = /^\s*<([A-Za-z][\w-]*)[\s>]/.exec(prompt)?.[1]
  return tag === undefined || HTML_TAGS.has(tag.toLowerCase())
}

// --- What the glasses could not approve -------------------------------------------------------
// The rules' reason for a command (bridge/rules.mjs). One over MAX_COMMAND characters goes to
// readLong: the hook's first look gives LATER for it (see READ_MS), the worker reads it whole.
// This program's own files that decide what is held and who may answer, named in a command: a session
// does not write its own mark.
const OWN_FILE = /\.session-pager[\\/]+(guard|local-token|devices)/i
export function commandReason(command, readLong = riskyCommandReason) {
  const text = String(command ?? '')
  if (OWN_FILE.test(text)) return '설정·비밀'
  if (text.length <= MAX_COMMAND) return riskyCommandReason(text)
  if (text.length > MAX_GUARDED) return '긴 명령'
  return readLong(text)
}
const later = () => LATER
// The label a risky command is denied with ('위험 명령(푸시)', or '긴 명령' as it is).
const commandLabel = (reason) => (reason === null || reason === LATER || reason === '긴 명령' ? reason : `위험 명령(${reason})`)

// Words of an MCP tool's name. The first that says what the tool does decides: one that reads,
// or one that acts (a list of releases is read; a release is made).
const READS = new Set(['get', 'list', 'read', 'search', 'find', 'fetch', 'query', 'describe', 'view', 'count', 'lookup', 'inspect', 'screenshot', 'zoom', 'wait', 'status', 'logs', 'context'])
const ACTS = /^(?:send|reply|forward|publish|unpublish|release|merge|push|upload|submit|post|put|patch|share|unshare|delete|remove|destroy|purge|erase|trash|discard|pay|payment|payout|purchase|buy|checkout|charge|refund|transfer|deploy|invite|click|navigate|scroll|drag|mouse|keyboard|keypress|hotkey|tap|swipe)(?:s|es|d|ed)?$/
// Names that say a tool drives a browser or the desktop, the server's or the tool's own
// ('mcp__playwright__…', 'mcp__web__browser_type'): only such tools that read go on.
const DRIVES = /^(?:browser|chrome|chromium|computer|desktop|playwright|puppeteer|selenium|webdriver|firefox|safari)$/
// The desktop app's own tools are read by their names as other MCP tools are (set_auto_merge
// merges, send_message sends, delete_session deletes). These say neither, and still push, publish
// or delete work: move_to_cloud pushes the branch, clean_up_worktrees deletes worktrees (and with
// them the files Git ignores, and on request uncommitted changes and sessions), and an artifact's
// edit_version, copy_file (files of another artifact) and declare_capabilities (what its page may
// use) each publish its next version to everyone it is shared with, as publish_version does.
const NAMED_ACTS = new Set(['mcp__ccd_session__move_to_cloud', 'mcp__ccd_host__clean_up_worktrees', 'mcp__claude-artifacts__edit_version',
  'mcp__claude-artifacts__copy_file', 'mcp__claude-artifacts__declare_capabilities'])
// A write of a page's database whose ops delete a record (the artifacts' db_write: ops; Claude Code's
// own ArtifactData: writes, or db_op for one write). Other writes go on, as a set or a merge does.
// A list sent as JSON text, as a model sometimes writes one, is read too, and an op in other
// letters: a server that accepts either must not delete past the guard.
const DATA_LISTS = ['ops', 'writes']
const isDelete = (op) => typeof op === 'string' && op.trim().toLowerCase() === 'delete'
function listOf(value) {
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}
const deletesData = (input) => isDelete(input?.db_op) ||
  DATA_LISTS.some((key) => {
    const list = listOf(input?.[key])
    return Array.isArray(list) && list.some((entry) => isDelete(entry?.op))
  })
const words = (text) => String(text).replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)

// A scheduled task runs as a session of its own, unattended, and that session carries no mark:
// run_scheduled_task starts one at once with the task's stored prompt and permission mode, and
// making a task, or changing its prompt, when it runs or its model, or switching it on, sets one
// up to run later (the desktop app's scheduled tasks, under any server name). Changing only its
// name or summary, or pausing it, goes on. The same for the cloud's scheduled tasks
// (RemoteTrigger, a tool of Claude Code's own, in REMOTE_TOOLS): the actions that only read go on.
const TASK_STARTS = new Set(['run_scheduled_task', 'create_scheduled_task'])
const TASK_KEEPS = new Set(['taskId', 'title', 'description', 'notifyOnCompletion'])
const keepsTask = (input) => Object.entries(input ?? {}).every(([key, value]) => TASK_KEEPS.has(key) || (key === 'enabled' && value === false))

// Claude Code's own tools that publish, upload, send or delete outside the PC (Claude Code 2.1.335
// defines them; most are offered only to some accounts or sessions). Each with the field of its
// input that names what a call does, and the values of that field that go on: those that only
// read, and writes that neither publish, send nor delete, as their MCP counterparts go on (a
// page's data, as db_write's set; resolving a comment, as resolve_comment; pinning, as
// pin_artifact). Any other value, or none, is held; so is a write that deletes data
// (deletesData). A tool without a field here is held whatever it is given.
export const REMOTE_TOOLS = new Map([
  // a cloud scheduled task: running one, making one, changing it
  ['RemoteTrigger', ['action', ['list', 'get', 'list_runs', 'get_run_log']]],
  // a claude.ai/design design-system project the organization works from: uploading files to it,
  // deleting them, the plan that allows both, making a project
  ['DesignSync', ['method', ['list_projects', 'get_project', 'list_files', 'get_file', 'report_validate']]],
  // a Claude Design project: writing, copying and deleting its files, its members and sharing
  ['ClaudeDesign', ['operation', ['list', 'list_design_systems', 'get_claude_design_prompt', 'list_projects', 'get_project', 'list_files', 'read_file', 'get_conversation',
    'list_members', 'render_preview']]],
  // the session's claude.ai project: writing and deleting its documents
  ['Projects', ['method', ['project_info', 'project_read', 'project_search', 'project_memory_list', 'project_memory_read']]],
  // a page on claude.ai (an artifact): publishing it (an action left out publishes), sharing it,
  // uploading, copying and deleting its files and assets, sending to its room, its endpoints
  ['Artifact', ['action', ['list', 'read', 'list_types', 'describe_type', 'quickstart', 'list_files', 'read_file', 'list_assets', 'read_asset', 'get_endpoints', 'verify',
    'preview', 'open', 'pin', 'unpin', 'comments', 'resolve', 'watch', 'unwatch', 'status', 'read_db', 'write_db']]],
  // a page's comment threads: replying to one
  ['ArtifactComments', ['action', ['read', 'resolve', 'watch']]],
  // a page's database: deleting a record
  ['ArtifactData', ['action', ['get', 'list', 'query', 'profiles', 'set', 'update', 'str_replace', 'batch']]],
  // code run against a page's store, files and assets, which it may publish, upload or delete
  ['AppifactRepl', null],
  // a plugin or a mod, published to the organization's library
  ['PublishPlugin', null],
  // ONBOARDING.md uploaded for the team, or a guide shared before deleted
  ['ShareOnboardingGuide', null],
  // this session's work sent to a claude.ai project
  ['SendToProject', null],
  // files sent to another session, on this PC or on another machine
  ['SendFile', null],
  // a session of a self-hosted environment moved to another runner, and a runner started on this
  // PC that registers with the environment and runs its sessions, unattended
  ['self_hosted_runner_requeue_session', null],
  ['self_hosted_runner_spawn_local', null],
])
// Watching a page's comments can let Claude answer them, publicly and unattended, for the rest of
// the session (Claude Code asks for it as for a publish; resume_replies does it outright and is not
// on the list above): a watch that asks for replies, or that starts on a page (one is named and the
// watch is not turned off), is held. A bare watch (a listing) and one turned off go on.
const WATCHES = new Set(['Artifact', 'ArtifactComments'])
const armsReplies = (toolName, input) => WATCHES.has(toolName) && input?.action === 'watch'
  && (input.replies === true || input.replies === 'true' || ((input.url ?? input.slug) !== undefined && input.on !== false && input.on !== 'false'))
function remoteReason(toolName, toolInput) {
  const [field, passes] = REMOTE_TOOLS.get(toolName) ?? []
  return field && passes.includes(toolInput?.[field]) && !deletesData(toolInput) && !armsReplies(toolName, toolInput) ? null : '안경에서 승인하지 않는 도구'
}

// The reason of a command or of code a tool's input holds (a terminal's 'command', a code
// runner's 'code'), by the rules for commands: LATER when one is left to later and none is risky.
const CODE_KEYS = ['command', 'cmd', 'code', 'script']
function codeReason(toolInput, readLong) {
  let unread = null
  for (const key of CODE_KEYS) {
    const value = toolInput?.[key]
    const reason = typeof value === 'string' ? commandReason(value, readLong) : null
    if (reason === LATER) unread = LATER
    else if (reason) return commandLabel(reason)
  }
  return unread
}

export function mcpReason(toolName, toolInput = {}, readLong = riskyCommandReason) {
  // A tool that runs a command (a terminal's, say) is held to the rules for commands. From here
  // on code is null, or LATER for a command left to later.
  const code = codeReason(toolInput, readLong)
  if (code !== null && code !== LATER) return code
  if (NAMED_ACTS.has(toolName) || deletesData(toolInput)) return '외부 연결 도구'
  const tool = toolName.split('__').at(-1)
  if (TASK_STARTS.has(tool) || (tool === 'update_scheduled_task' && !keepsTask(toolInput))) return '외부 연결 도구'
  const [server = '', ...rest] = toolName.slice('mcp__'.length).split('__')
  for (const word of words(rest.join(' '))) {
    if (READS.has(word)) return code
    if (ACTS.test(word)) return '외부 연결 도구'
  }
  return words(`${server} ${rest.join(' ')}`).some((word) => DRIVES.test(word)) ? '외부 연결 도구' : code
}

// Claude Code's own tools that run a command (Bash, PowerShell and Monitor, which runs one in
// the same shell as Bash) or code (REPL and Eval, which run 'code'). bridge/install.mjs's matcher
// names each, so the hook runs for them.
export const COMMAND_TOOLS = ['Bash', 'PowerShell', 'Monitor']
export const CODE_TOOLS = ['REPL', 'Eval']
// And more of its own the matcher names: ExitWorktree, which removes a worktree with any action
// but 'keep', and those that act outside the PC (REMOTE_TOOLS).
export const OTHER_TOOLS = ['ExitWorktree', ...REMOTE_TOOLS.keys()]

// Why the glasses could not approve this tool call as a command, or null. readLong reads a
// command over MAX_COMMAND characters (the hook's first look passes one that gives LATER).
export function guardReason(toolName, toolInput = {}, cwd = '', readLong = riskyCommandReason) {
  if (typeof toolName !== 'string') return null
  if (COMMAND_TOOLS.includes(toolName)) return commandLabel(commandReason(toolInput?.command, readLong))
  if (toolName === 'Edit' || toolName === 'Write' || toolName === 'NotebookEdit') return phoneOnlyReason(toolName, toolInput ?? {}, cwd)
  if (toolName === 'ExitWorktree') return toolInput?.action === 'keep' ? null : commandLabel('삭제')
  if (REMOTE_TOOLS.has(toolName)) return remoteReason(toolName, toolInput)
  if (toolName.startsWith('mcp__')) return mcpReason(toolName, toolInput ?? {}, readLong)
  // Any other tool the hook is run for (REPL, Eval) by the command or code its input holds.
  return codeReason(toolInput ?? {}, readLong)
}

// The same after spoken words (bridge/spoken.mjs): what the rules above hold is looked at once more.
export function spokenGuardReason(toolName, toolInput = {}, cwd = '', allow = []) {
  const reason = guardReason(toolName, toolInput, cwd)
  if (reason === null || reason === '긴 명령') return reason
  if (COMMAND_TOOLS.includes(toolName)) {
    const command = String(toolInput?.command ?? '')
    return OWN_FILE.test(command) ? reason : commandLabel(spokenCommandReason(command, allow))
  }
  if (toolName === 'Edit' || toolName === 'Write' || toolName === 'NotebookEdit') return spokenFileReason(String(toolInput?.file_path ?? toolInput?.notebook_path ?? ''), cwd)
  return reason
}

// Reads a tool call whose command the first look left to later, whole, in a worker thread (this
// file again) that gets `ms`: the reason, null, or '긴 명령' when it was not read in time (ending
// the worker stops a rule that is still running) or could not be read at all.
const WHOLE = 'sessionPagerGuardRead'
export function readWhole(toolName, toolInput = {}, cwd = '', ms = READ_MS, spoken = null) {
  return new Promise((ok) => {
    let worker = null
    let ended = false
    const end = (reason) => {
      if (ended) return
      ended = true
      clearTimeout(timer)
      worker?.terminate().catch(() => {})
      ok(reason)
    }
    const timer = setTimeout(() => end('긴 명령'), ms)
    try {
      worker = new Worker(new URL(import.meta.url), { workerData: { [WHOLE]: { toolName, toolInput, cwd, spoken } } })
    } catch {
      return end('긴 명령')
    }
    // Node hands on what the worker sent before it says the worker has ended.
    worker.once('message', (reason) => end(typeof reason === 'string' || reason === null ? reason : '긴 명령'))
    worker.once('error', () => end('긴 명령'))
    worker.once('exit', () => end('긴 명령'))
  })
}

// What the session reads when a call is denied, in the language set on the phone. Only a prompt
// the user types lifts the guard: an answer in a question dialog (AskUserQuestion) is no prompt,
// so the session is told to end its turn and ask in its reply.
export function denyReason(toolName, reason, lang = 'ko', spoken = false) {
  if (spoken && lang === 'en') {
    return `Session Pager guard: ${toolName} (${toEn(reason)}) is denied. This session went on with words the user spoke to the glasses, and those do not approve this. A merge or a push goes on only when the user allowed it with the words, for that turn, and only a plain one: no force push, no deletion. Ask the user on the PC before doing this: end your turn and ask in your reply. Only a reply the user types in this session lifts the guard; an answer in a question dialog (AskUserQuestion) does not.`
  }
  if (spoken) {
    return `Session Pager 안전장치: ${toolName}(${reason}) 호출을 막았습니다. 이 세션은 사용자가 안경에서 소리 내어 한 말로 이어지고 있고, 그 말은 이 일을 승인하지 않습니다. 병합과 푸시는 사용자가 말과 함께 허락한 턴에서만, 강제 푸시나 삭제가 아닌 보통의 것만 됩니다. 진행하기 전에 PC에서 사용자에게 확인하세요. 턴을 마치고 답변에서 물어보세요. 안전장치는 사용자가 이 세션에 직접 입력한 답으로만 풀리고, 질문 창(AskUserQuestion)의 답으로는 풀리지 않습니다.`
  }
  if (lang === 'en') {
    return `Session Pager guard: ${toolName} (${toEn(reason)}) is denied. This session went on with an answer or a phrase from the glasses, and that does not approve a push, release, merge, deletion or anything else the glasses cannot approve as a command. Ask the user on the PC before doing this: end your turn and ask in your reply. Only a reply the user types in this session lifts the guard; an answer in a question dialog (AskUserQuestion) does not.`
  }
  return `Session Pager 안전장치: ${toolName}(${reason}) 호출을 막았습니다. 이 세션은 안경에서 받은 답이나 말로 이어지고 있고, 그 답이나 말은 푸시·배포·병합·삭제처럼 안경에서 승인할 수 없는 일을 승인하지 않습니다. 진행하기 전에 PC에서 사용자에게 확인하세요. 턴을 마치고 답변에서 물어보세요. 안전장치는 사용자가 이 세션에 직접 입력한 답으로만 풀리고, 질문 창(AskUserQuestion)의 답으로는 풀리지 않습니다.`
}
// event: the hook's own event (PreToolUse, or PreSkillShellCommand for a command inside a skill).
export const denyOutput = (toolName, reason, lang, event = 'PreToolUse', spoken = false) =>
  ({ hookSpecificOutput: { hookEventName: event, permissionDecision: 'deny', permissionDecisionReason: denyReason(toolName, reason, lang, spoken) } })

// What the hook prints for one input ('' for nothing).
export async function guard(args, text, now = Date.now()) {
  let input
  try {
    input = JSON.parse(text)
  } catch {
    return ''
  }
  const event = input?.hook_event_name
  // A shell command inside a skill (PreSkillShellCommand) names the shell it runs in (Bash or
  // PowerShell) and is read as that shell's command is; one that names another counts as Bash.
  const skill = event === 'PreSkillShellCommand'
  if (event === 'PreToolUse' || skill) {
    const cwd = typeof input.cwd === 'string' ? input.cwd : ''
    const tool = skill && !COMMAND_TOOLS.includes(input.tool_name) ? 'Bash' : input.tool_name
    let reason = guardReason(tool, input.tool_input, cwd, later)
    if (!reason || !markName(input.session_id)) return ''
    // Only now the data folder and its settings (the module that finds them takes a while to load).
    const { createSettings, stateFromArgs } = await import('./config.mjs')
    const dir = stateFromArgs(args)
    const mark = markOf(dir, input.session_id, now)
    if (mark === null) return ''
    // After spoken words a command is read twice, by rules that go through all of it: in the worker, which
    // has a time limit, when it is long.
    if (reason === LATER) reason = await readWhole(tool, input.tool_input, cwd, READ_MS, mark.spoken ? mark.allow : null)
    else if (mark.spoken) reason = spokenGuardReason(tool, input.tool_input, cwd, mark.allow)
    if (!reason) return ''
    return JSON.stringify(denyOutput(tool, reason, createSettings(dir).get().lang, event, mark.spoken))
  }
  if (event === 'UserPromptSubmit' && typedPrompt(input.prompt, input.source) && markName(input.session_id)) {
    const { stateFromArgs } = await import('./config.mjs')
    clearMark(stateFromArgs(args), input.session_id)
  }
  return ''
}

// The worker of readWhole.
if (!isMainThread && workerData?.[WHOLE]) {
  const { toolName, toolInput, cwd, spoken } = workerData[WHOLE]
  parentPort.postMessage(spoken ? spokenGuardReason(toolName, toolInput, cwd, spoken) : guardReason(toolName, toolInput, cwd))
}

if (isMainThread && import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const done = () => process.exit(0)
  setTimeout(done, 8000) // under the hook's own time limit (bridge/install.mjs)
  let text = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => (text += chunk))
  process.stdin.on('error', done)
  process.stdin.on('end', async () => {
    let out = ''
    try {
      out = await guard(process.argv.slice(2), text)
    } catch {}
    if (!out) return done()
    process.stdout.write(out, done)
  })
}
