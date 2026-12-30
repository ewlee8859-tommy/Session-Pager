// Adds (or removes) Session Pager's hooks and status-line wrapper in the Claude Code user
// settings. Every change backs up the file first; `uninstall` restores the original values.
//
// Run through `session-pager hooks <command>` (bridge/cli.mjs) or `node bridge/install.mjs <command>`:
//   plan        show what install would change (no write)
//   install     back up, then add hooks + status-line wrapper
//   uninstall   back up, then remove them again
//   status      installed? bridge running? last backup
//   emit <file> write a settings file with only these hooks (for `claude --settings <file>` trials)
// Options: --file <settings.json> (default ~/.claude/settings.json), --state <dir>, --port <n>
//
// Glasses approval is a separate step that the user opts into:
//   plan --approval        show the PermissionRequest hook that would be added
//   install --approval     back up, then add it (and any read-only hook still missing)
//   uninstall --approval   back up, then remove only that hook (the read-only hooks stay)
//   emit <file> --approval trial settings file with that hook too
// That hook is the only one Claude Code waits for: it asks the bridge and prints a decision
// only when the user taps one on the glasses (bridge/permission-hook.mjs).
//
// Turn-end answers are a separate step too, also opt-in:
//   plan --answer          show the hooks that would be added
//   install --answer       back up, then add them (and any read-only hook still missing)
//   uninstall --answer     back up, then remove only those (the rest stays)
//   emit <file> --answer   trial settings file with those hooks too
// One is a background Stop hook (`asyncRewake`): the turn ends as always, and only a pick on
// the glasses makes it wake the session with that answer (bridge/stop-hook.mjs). The same hook
// is in SessionStart for a session Claude Code opens again ('resume'): the one of its last turn's
// end went with the process that ran it. The next is a SessionStart hook that prints a fixed note telling the session what such an answer is
// (bridge/session-rule.mjs). The last is the guard, in PreToolUse and UserPromptSubmit: from an
// answer or a phrase from the glasses until the user types in that session, it denies the tool
// calls the glasses could not approve as a command (bridge/guard-hook.mjs). Where every Claude
// Code on this PC knows the event, the guard also goes into PreSkillShellCommand, for the shell
// commands inside skills (see SKILL_EVENT).
//
// The base hooks are read-only. Each hook is an *async* command hook (bridge/event-hook.mjs)
// that passes the hook input to the bridge: Claude Code does not wait for it, it can never
// approve or block anything, and when the bridge is off it fails silently (an http hook would
// leave a "hook failed" notice in every session; Claude Code docs, 2026-12-06). It sends the
// session's text only to a bridge that proved itself first (bridge/config.mjs, askBridge).
// Until 1.0.0 these hooks were the system's curl, which sent to whatever held the port; setup
// replaces them (same last argument, so they are recognised as ours).
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { NONCE_HEADER, PROOF_HEADER, TURN_END_HOOK_S, defaultStateDir as plainStateDir, stateDir as defaultStateDir, newNonce, programCommand, provenByBridge, quoted, readLocalToken, removeFile, removeTree, workspaceRoot } from './config.mjs'
import { CLAUDE_DIR_FILE, claudeSettingsDir, forgetClaudeDir, forgetSettingsFile, isClaudeHome, recordedSettings, rememberClaudeDir, rememberSettingsFile, samePath } from './title.mjs'
import { findClaude } from './usage.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const slash = (p) => p.replace(/\\/g, '/')

// Events the bridge reads.
export const EVENTS = [
  ['SessionStart'], ['SessionEnd'], ['UserPromptSubmit'], ['Notification'], ['Stop'], ['StopFailure'],
  ['PreToolUse', '*'], ['PostToolUse', '*'], ['PostToolUseFailure', '*'],
]

export function hookUrl(port = 4177) {
  return `http://127.0.0.1:${port}/hook`
}


// Glasses approval: the one hook that waits. Exec form; the last argument marks it as ours.
// state: the data folder when it is not the default one. The waiting hooks read the local token
// there to check that the answer comes from the bridge (bridge/config.mjs, askBridge).
export function permissionUrl(port = 4177) {
  return `http://127.0.0.1:${port}/permission`
}
const stateArgs = (state) => (state ? ['--state', state] : [])

// Exec form (command + args, no shell): stdin carries the hook input, and the hook prints
// nothing, so nothing is ever fed back into the conversation. The last argument marks it as ours.
// In the background (async), except SessionEnd: it runs as Claude Code exits, which does not wait
// for a background hook then, and the hook ended with it before reaching the bridge (`claude -p`
// on Windows, 2026-12-08), so the session stayed on the glasses. In the foreground, the exit waits
// for it: a few tenths of a second, at most its own 3.5 s limit when the bridge does not answer.
export const FOREGROUND_EVENTS = ['SessionEnd']
export function hookEntry(port = 4177, { state = null, event = null } = {}) {
  return {
    type: 'command',
    command: process.execPath,
    args: [join(HERE, 'event-hook.mjs'), ...stateArgs(state), hookUrl(port)],
    ...(FOREGROUND_EVENTS.includes(event) ? {} : { async: true }),
    timeout: 5,
  }
}

export function permissionEntry(port = 4177, { state = null } = {}) {
  return {
    type: 'command',
    command: process.execPath,
    args: [join(HERE, 'permission-hook.mjs'), ...stateArgs(state), permissionUrl(port)],
    timeout: 300, // seconds; the bridge gives up 10 s earlier
  }
}

// Turn-end answers: a background Stop hook and a SessionStart note. The last argument of each
// marks it as ours.
export function stopWaitUrl(port = 4177) {
  return `http://127.0.0.1:${port}/stop-wait`
}
export const RULE_MARK = 'session-pager-session-rule'
// The marks copies wrote under the program's earlier names (Agent Watch, then Agent Pager, both
// 2026-12-07). Still read as ours, so setup replaces that entry and uninstall removes it.
const OLD_RULE_MARKS = ['agent-pager-session-rule', 'agent-watch-session-rule']

export function answerEntry(port = 4177, { state = null } = {}) {
  return {
    type: 'command',
    command: process.execPath,
    args: [join(HERE, 'stop-hook.mjs'), ...stateArgs(state), stopWaitUrl(port)],
    asyncRewake: true, // runs after the turn has ended; exit code 2 wakes the idle session
    timeout: TURN_END_HOOK_S, // the longest a turn waits (setting 언제든); the bridge gives up 20 s earlier, or after an hour
  }
}

// state: the data folder when it is not the default one (the hook must read the same folder).
export function ruleEntry({ state = null } = {}) {
  return {
    type: 'command',
    command: process.execPath,
    args: [join(HERE, 'session-rule.mjs'), ...stateArgs(state), RULE_MARK],
    timeout: 5,
  }
}

// The guard of the turn-end answers (bridge/guard-hook.mjs). Claude Code waits for it: a deny
// counts only so. Its last argument marks it as ours and names the bridge whose marks it reads
// (in that bridge's data folder); it calls nothing. In PreToolUse it looks at the tools it may
// deny (Claude Code reads a matcher with other characters than letters, digits, '_' and '|' as
// a regular expression); in UserPromptSubmit at every prompt.
export function guardUrl(port = 4177) {
  return `http://127.0.0.1:${port}/guard`
}
// Monitor runs a command as Bash does; REPL and Eval run code; ExitWorktree may remove a worktree;
// RemoteTrigger and the names after it publish, upload, send or delete outside the PC (on claude.ai,
// in the cloud, in another session: bridge/guard-hook.mjs, REMOTE_TOOLS).
export const GUARD_MATCHER = '^(Bash|PowerShell|Monitor|REPL|Eval|Edit|Write|NotebookEdit|ExitWorktree|RemoteTrigger|DesignSync|ClaudeDesign|Projects|Artifact|ArtifactComments|' +
  'ArtifactData|AppifactRepl|PublishPlugin|ShareOnboardingGuide|SendToProject|SendFile|self_hosted_runner_requeue_session|self_hosted_runner_spawn_local|mcp__.*)$'
export const GUARD_EVENTS = [['PreToolUse', GUARD_MATCHER], ['UserPromptSubmit']]
export function guardEntry(port = 4177, { state = null, event = 'PreToolUse' } = {}) {
  return {
    type: 'command',
    command: process.execPath,
    args: [join(HERE, 'guard-hook.mjs'), ...stateArgs(state), guardUrl(port)],
    // A tool call or a command goes on when the hook runs out of time: the guard gets more room
    // there than for a prompt.
    timeout: event === 'UserPromptSubmit' ? 5 : 10,
  }
}

// Claude Code runs the shell commands a skill or a custom command holds (!`git push`) as it loads
// it, also when Claude loads it with the Skill tool, in no tool call: PreToolUse never sees them.
// Since 2.1.332 it asks the PreSkillShellCommand hooks first (tool_name Bash or PowerShell,
// tool_input.command), and a deny keeps the command from running; the guard reads it there as it
// reads a Bash command. No matcher: every shell such a command may run in. A version that does
// not know the event name does not pass over it: before 2.1.101 it ignores the whole settings
// file then (2.1.50 checks every event name and drops a file with an unknown one), 2.1.101 to
// 2.1.331 open a dialog at every start (Claude Code changelog, 2.1.101 and 2.1.332). So it goes
// in only where every Claude Code found on this PC is 2.1.332 or later (claudeCodeVersions,
// skillGuard), and goes out again where one is older.
export const SKILL_EVENT = 'PreSkillShellCommand'
export const SKILL_SINCE = '2.1.332'

const versionParts = (text) => /^(\d+)\.(\d+)\.(\d+)$/.exec(String(text ?? ''))?.slice(1, 4).map(Number) ?? null
function olderThan(a, b) {
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] < b[i]
  return false
}
// The newest version a folder's entries name (pick takes it out of a name): undefined when the
// folder is not there or names none (no such install).
function newestIn(dir, pick = (name) => name) {
  let names
  try {
    names = readdirSync(dir)
  } catch {
    return undefined
  }
  let best
  for (const name of names) {
    const parts = versionParts(pick(name))
    if (parts && (!best || olderThan(best, parts))) best = parts
  }
  return best?.join('.')
}
// The version of the claude command in PATH (bridge/usage.mjs, findClaude): an npm install's own
// package.json; a file the native installer names by its version (versions/2.1.337) or one in a
// folder so named (Homebrew); else the native installer's versions folder beside the launcher's
// (<x>/bin/claude, <x>/share/claude/versions). null: not found.
function commandVersion({ file, args = [] }) {
  const target = args.find((a) => /\.[cm]?js$/i.test(a)) ?? file
  let real = target
  try {
    real = realpathSync(target)
  } catch {}
  for (let dir = dirname(real), i = 0; i < 8 && dirname(dir) !== dir; i += 1, dir = dirname(dir)) {
    if (basename(dir).toLowerCase() !== 'claude-code' || basename(dirname(dir)).toLowerCase() !== '@anthropic-ai') continue
    try {
      const version = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))?.version
      return versionParts(version) ? version : null
    } catch {
      return null
    }
  }
  if (versionParts(basename(real))) return basename(real)
  if (versionParts(basename(dirname(real)))) return basename(dirname(real))
  return newestIn(join(dirname(real), '..', 'share', 'claude', 'versions')) ?? null
}
// Editors whose Claude Code extension carries a copy of its own (anthropic.claude-code-2.1.337-…).
const EDITORS = [['.vscode', 'VS Code'], ['.vscode-insiders', 'VS Code Insiders'], ['.vscode-oss', 'VSCodium'], ['.cursor', 'Cursor'], ['.windsurf', 'Windsurf']]
// The Claude Code installs found on this PC, each with its newest version (null: its version was
// not found), read from where each keeps its files; nothing is run. Every one of them reads the
// same settings file.
export function claudeCodeVersions({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  const found = []
  const add = (where, version) => version !== undefined && found.push({ where, version })
  add('the native install', newestIn(join(home, '.local', 'share', 'claude', 'versions')))
  const app = platform === 'win32' ? join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Claude', 'claude-code')
    : platform === 'darwin' ? join(home, 'Library', 'Application Support', 'Claude', 'claude-code') : null
  if (app) add('the desktop app', newestIn(app))
  for (const [folder, name] of EDITORS) add(`the ${name} extension`, newestIn(join(home, folder, 'extensions'), (entry) => /^anthropic\.claude-code-(\d+\.\d+\.\d+)(?:-|$)/i.exec(entry)?.[1]))
  const command = findClaude(platform, env)
  if (command) add(`the claude command in PATH (${command.args.find((a) => /\.[cm]?js$/i.test(a)) ?? command.file})`, commandVersion(command))
  return found
}
// Whether the guard goes into PreSkillShellCommand for these installs: { ok, why } (why: the
// first install that keeps it out).
export function skillGuard(found) {
  if (!Array.isArray(found) || !found.length) return { ok: false, why: 'no Claude Code was found on this PC' }
  for (const { where, version } of found) {
    if (!versionParts(version)) return { ok: false, why: `the version of ${where} was not found` }
    if (olderThan(versionParts(version), versionParts(SKILL_SINCE))) return { ok: false, why: `${where} is Claude Code ${version}` }
  }
  return { ok: true, why: null }
}

// With the default data folder and port this is the bare command, as it always was.
export function statusCommand({ state = null, port = 4177 } = {}) {
  return `"${slash(process.execPath)}" "${slash(join(HERE, 'statusline.mjs'))}"${state ? ` --state "${slash(state)}"` : ''}${port === 4177 ? '' : ` --port ${port}`}`
}
// Our wrapper as another copy of the program wrote it: a folder that was moved, a development
// checkout, a copy installed under an earlier name. The same shape, under a folder that carries
// our name or an earlier one (the development checkout's folder still has Agent Watch's).
const OTHER_COPY = /^"[^"]+" "[^"]*(?:session-pager|agent-pager|agent-watch)[^"]*\/bridge\/statusline\.mjs"(?: --state "[^"]*")?(?: --port \d+)?$/i
// A copy installed under an earlier name: <home>/.agent-pager/app/bridge/statusline.mjs keeps its
// data in <home>/.agent-pager, not in this name's default folder.
const EARLIER_INSTALL = /^(.*\/\.(?:agent-pager|agent-watch))\/app\/bridge\/statusline\.mjs$/i
// Our wrapper, whatever copy, data folder and port it was installed with.
export const isOurStatusLine = (command) =>
  typeof command === 'string' && (command === statusCommand() || command.startsWith(`${statusCommand()} --`) || OTHER_COPY.test(command))

// Where the copy that wrote a wrapper keeps the status line it wrapped: the data folder its
// command names, the one inside a development checkout, or the home folder of a copy installed
// under an earlier name. null means this name's default folder in the user's home, which every
// installed copy shares.
export function wrapperData(command) {
  if (typeof command !== 'string') return null
  const named = / --state "([^"]*)"/.exec(command)?.[1]
  if (named) return named
  const script = /^"[^"]+" "([^"]+)"/.exec(command)?.[1]
  const earlier = script ? EARLIER_INSTALL.exec(script)?.[1] : null
  if (earlier) return earlier
  const checkout = script ? workspaceRoot(dirname(script)) : null
  return checkout ? join(checkout, '.state', 'session-pager') : null
}

const isOurHook = (h, url) =>
  h?.type === 'command' && Array.isArray(h.args) && (h.args.at(-1) === url || (url === RULE_MARK && OLD_RULE_MARKS.includes(h.args.at(-1))))
const isOurGroup = (g, url) => Array.isArray(g?.hooks) && g.hooks.length > 0 && g.hooks.every((h) => isOurHook(h, url))
const holdsOurs = (g, url) => Array.isArray(g?.hooks) && g.hooks.some((h) => isOurHook(h, url))
// Another tool may put its own hook into our group (tools and hand edits that merge by matcher).
// Our hook comes out of such a group; the group stays with the other hooks.
function withoutOurs(groups, url) {
  const kept = []
  for (const g of groups) {
    if (!holdsOurs(g, url)) kept.push(g)
    else if (!isOurGroup(g, url)) kept.push({ ...g, hooks: g.hooks.filter((h) => !isOurHook(h, url)) })
  }
  return kept
}

// The ports of the bridge hooks of any copy and port still in the settings (an install made with
// --port that an uninstall without it does not reach).
const BRIDGE_HOOK = /^http:\/\/127\.0\.0\.1:(\d+)\/(?:hook|permission|stop-wait|guard)$/
export function hookPorts(settings) {
  const ports = new Set()
  for (const groups of Object.values(settings?.hooks ?? {})) {
    for (const g of Array.isArray(groups) ? groups : []) {
      for (const h of Array.isArray(g?.hooks) ? g.hooks : []) {
        const m = h?.type === 'command' && Array.isArray(h.args) ? BRIDGE_HOOK.exec(String(h.args.at(-1))) : null
        if (m) ports.add(Number(m[1]))
      }
    }
  }
  return [...ports].sort((a, b) => a - b)
}

// Paths compared as text: forward slashes, one letter case where the file system ignores it.
const FOLDS_CASE = process.platform === 'win32' || process.platform === 'darwin'
const pathText = (text) => {
  const slashes = String(text).replace(/\\\\/g, '/').replace(/\\/g, '/')
  return FOLDS_CASE ? slashes.toLowerCase() : slashes
}
// Does the text name the folder or a path in it? The folder's name must end there: at the end,
// at a slash, a quote or a space (a sibling folder whose name starts the same is not it).
export function namesFolder(text, dir) {
  const t = pathText(text)
  const d = pathText(resolve(dir)).replace(/\/+$/, '')
  for (let at = t.indexOf(d); at > -1; at = t.indexOf(d, at + 1)) {
    if (at + d.length === t.length || '/"\' '.includes(t[at + d.length])) return true
  }
  return false
}
// The data folder a hook of ours uses when it names none: a development checkout's own, a copy
// installed under an earlier name keeps its home folder, any other copy the default one in the
// user's home (bridge/config.mjs, stateFromArgs).
function hookData(script, home) {
  const root = workspaceRoot(dirname(script))
  if (root) return join(root, '.state', 'session-pager')
  return /^(.*\/\.(?:agent-pager|agent-watch))\/app\/bridge\/[^/]+$/i.exec(slash(script))?.[1] ?? join(home, '.session-pager')
}
const ourMark = (last) => BRIDGE_HOOK.test(last) || last === RULE_MARK || OLD_RULE_MARKS.includes(last)
// The program a hook runs: its first script argument (node options may come before it).
const scriptOf = (h) => h.args.find((a) => typeof a === 'string' && /\.m?js$/i.test(a))
// The data folder a hook of ours uses: the one it names with --state, else its copy's default.
function dataOf(h, home) {
  const at = h.args.indexOf('--state')
  if (at > -1) return typeof h.args[at + 1] === 'string' ? resolve(h.args[at + 1]) : null
  const script = scriptOf(h)
  return script && isAbsolute(script) ? hookData(script, home) : null
}
// The port of our status-line wrapper (the default one names none).
const wrapperPort = (command) => Number(/ --port (\d+)$/.exec(command)?.[1] ?? 4177)

// What in the settings still uses a data folder: a hook or the status line that runs a program
// in it, names it, or keeps its data there by default. ports: those of such bridge hooks; ours:
// some of it is ours (a hook with our mark, our status-line wrapper), which uninstall takes out;
// undo: the port (null: any port's uninstall takes it out) and the data folder of each install
// of ours that uses it, for the uninstall command that takes it out.
export function usesFolder(settings, dir, home = homedir()) {
  const ports = new Set()
  const undo = []
  const add = (port, data) => {
    if (!undo.some((u) => u.port === port && (u.data === data || (u.data && data && samePath(u.data, data))))) undo.push({ port, data })
  }
  let any = false
  let ours = false
  for (const h of commandHooks(settings)) {
    const last = String(h.args.at(-1))
    const named = [h.command, ...h.args].some((part) => typeof part === 'string' && namesFolder(part, dir))
    const data = ourMark(last) ? dataOf(h, home) : null
    const byDefault = ourMark(last) && !h.args.includes('--state') && data !== null && samePath(data, dir)
    if (!named && !byDefault) continue
    any = true
    ours ||= ourMark(last)
    const port = BRIDGE_HOOK.exec(last)?.[1]
    if (port) ports.add(Number(port))
    if (ourMark(last)) add(port ? Number(port) : null, data)
  }
  for (const groups of Object.values(settings?.hooks ?? {})) {
    for (const g of Array.isArray(groups) ? groups : []) {
      // A hook given as one command line, not as a program and its arguments.
      for (const h of Array.isArray(g?.hooks) ? g.hooks : []) if (!Array.isArray(h?.args) && typeof h?.command === 'string' && namesFolder(h.command, dir)) any = true
    }
  }
  const line = settings?.statusLine?.command
  if (typeof line === 'string' && (namesFolder(line, dir) || (isOurStatusLine(line) && samePath(wrapperData(line) ?? join(home, '.session-pager'), dir)))) {
    any = true
    ours ||= isOurStatusLine(line)
    if (isOurStatusLine(line)) add(wrapperPort(line), resolve(wrapperData(line) ?? join(home, '.session-pager')))
  }
  // An install whose port is named does the rest (a full uninstall takes out our status line,
  // and the note goes with the last turn-end hook).
  const withPort = undo.filter((u) => u.port !== null)
  return { any, ours, ports: [...ports].sort((a, b) => a - b), undo: withPort.length ? withPort : undo }
}

// Each install of ours in the settings, by its bridge hooks: the port, the data folder and the
// bridge folder of the program copy it runs (null when its hook names no full path).
function installsIn(settings, home) {
  const all = []
  for (const h of commandHooks(settings)) {
    const port = Number(BRIDGE_HOOK.exec(String(h.args.at(-1)))?.[1] ?? 0)
    const script = scriptOf(h)
    if (port && !all.some((u) => u.port === port)) all.push({ port, data: dataOf(h, home), program: script && isAbsolute(script) ? dirname(script) : null })
  }
  return all.sort((a, b) => a.port - b.port)
}

// The data folders the hooks of one port of ours use (uninstall takes out every hook of the port,
// whatever folder it names).
export function portFolders(settings, port, home = homedir()) {
  const all = []
  for (const h of commandHooks(settings)) {
    if (Number(BRIDGE_HOOK.exec(String(h.args.at(-1)))?.[1] ?? 0) !== port) continue
    const data = dataOf(h, home)
    if (data !== null && !all.some((d) => samePath(d, data))) all.push(data)
  }
  return all
}

// Our groups as this copy writes them.
const eventGroup = (event, matcher, port, state) => ({ ...(matcher ? { matcher } : {}), hooks: [hookEntry(port, { state, event })] })
const approvalGroup = (port, state, matcher = '*') => ({ matcher, hooks: [permissionEntry(port, { state })] })
// Every copy of the program wrote the approval hook with matcher '*'. A narrower one (only Bash,
// say) was set by hand: install keeps it when it writes the hook again, from a group of its own
// or from a group another tool shares, so glasses approval never covers more tools than before.
export function approvalMatcher(settings, port = 4177) {
  const url = permissionUrl(port)
  const groups = Array.isArray(settings?.hooks?.PermissionRequest) ? settings.hooks.PermissionRequest : []
  const group = groups.find((g) => isOurGroup(g, url)) ?? groups.find((g) => holdsOurs(g, url))
  return typeof group?.matcher === 'string' && group.matcher !== '' ? group.matcher : '*'
}
const answerGroup = (port, state) => ({ hooks: [answerEntry(port, { state })] })
// (matcher: only a session opened again, not a new one nor a compaction in the middle of a turn.)
const REOPENED = 'resume'
const reopenGroup = (port, state) => ({ matcher: REOPENED, hooks: [answerEntry(port, { state })] })
const ruleGroup = (state) => ({ hooks: [ruleEntry({ state })] })
const guardGroup = (event, matcher, port, state) => ({ ...(matcher ? { matcher } : {}), hooks: [guardEntry(port, { state, event })] })

// Puts our group where our group already is, or at the end. A copy of the program in another
// folder leaves the same marks with other paths; install writes this copy's paths over them,
// so running setup again repairs a program that was moved. Our hook inside a group another tool
// shares comes out of that group (it would run twice).
function putGroup(groups, mark, group) {
  const at = groups.findIndex((g) => isOurGroup(g, mark))
  const next = []
  for (const [i, g] of groups.entries()) {
    if (i === at) next.push(group)
    else if (!holdsOurs(g, mark)) next.push(g)
    else if (!isOurGroup(g, mark)) next.push({ ...g, hooks: g.hooks.filter((h) => !isOurHook(h, mark)) })
  }
  if (at === -1) next.push(group)
  groups.splice(0, groups.length, ...next)
}

// Pure: returns the new settings object and the status-line original to remember.
export function withSessionPager(settings, { port = 4177, statusline = statusCommand(), state = null } = {}) {
  const url = hookUrl(port)
  const next = structuredClone(settings ?? {})
  next.hooks ??= {}
  for (const [event, matcher] of EVENTS) putGroup((next.hooks[event] ??= []), url, eventGroup(event, matcher, port, state))
  let original = null
  if (next.statusLine?.command !== statusline) {
    // Our own wrapper with other options is not an "original": wrapping it would run it twice.
    original = isOurStatusLine(next.statusLine?.command) ? null : next.statusLine ?? null
    next.statusLine = { ...(next.statusLine ?? {}), type: 'command', command: statusline }
  }
  return { settings: next, original }
}

export function withApprovalHook(settings, { port = 4177, state = null } = {}) {
  const url = permissionUrl(port)
  const next = structuredClone(settings ?? {})
  next.hooks ??= {}
  putGroup((next.hooks.PermissionRequest ??= []), url, approvalGroup(port, state, approvalMatcher(settings, port)))
  return next
}

// A hooks object that held something. One this program empties goes; one that was empty before
// stays as it was (a file with nothing of ours in it is not rewritten).
const filled = (settings) => Boolean(settings?.hooks) && typeof settings.hooks === 'object' && Object.keys(settings.hooks).length > 0
function dropEmptied(next, before) {
  if (filled(before) && next.hooks && typeof next.hooks === 'object' && !Object.keys(next.hooks).length) delete next.hooks
}

export function withoutApprovalHook(settings, { port = 4177 } = {}) {
  const next = structuredClone(settings ?? {})
  sweep(next, [permissionUrl(port)], ['PermissionRequest'])
  dropEmptied(next, settings)
  return next
}

// skill: the guard goes into PreSkillShellCommand too (skillGuard); without it, ours goes out of
// that event (a Claude Code older than 2.1.332 is on the PC now).
export function withAnswerHooks(settings, { port = 4177, state = null, skill = false } = {}) {
  const next = structuredClone(settings ?? {})
  next.hooks ??= {}
  putGroup((next.hooks.Stop ??= []), stopWaitUrl(port), answerGroup(port, state))
  putGroup((next.hooks.SessionStart ??= []), RULE_MARK, ruleGroup(state))
  putGroup(next.hooks.SessionStart, stopWaitUrl(port), reopenGroup(port, state))
  for (const [event, matcher] of GUARD_EVENTS) putGroup((next.hooks[event] ??= []), guardUrl(port), guardGroup(event, matcher, port, state))
  if (skill) putGroup((next.hooks[SKILL_EVENT] ??= []), guardUrl(port), guardGroup(SKILL_EVENT, null, port, state))
  else sweep(next, [guardUrl(port)], [SKILL_EVENT])
  return next
}

// Takes our hooks with these marks out of these events (all events when none are named). An
// event this empties goes; one that was empty before stays as it was.
function sweep(settings, marks, events = Object.keys(settings.hooks ?? {})) {
  for (const event of events) {
    const groups = settings.hooks?.[event]
    if (!Array.isArray(groups) || !groups.length) continue
    let kept = groups
    for (const mark of marks) kept = withoutOurs(kept, mark)
    if (kept.length) settings.hooks[event] = kept
    else delete settings.hooks[event]
  }
}

// Every command hook in the settings, the Stop event's first.
function* commandHooks(settings) {
  const hooks = settings?.hooks ?? {}
  for (const event of ['Stop', ...Object.keys(hooks).filter((e) => e !== 'Stop')]) {
    for (const g of Array.isArray(hooks[event]) ? hooks[event] : []) {
      for (const h of Array.isArray(g?.hooks) ? g.hooks : []) if (h?.type === 'command' && Array.isArray(h.args)) yield h
    }
  }
}

// The turn-end hooks of any port (another port's install, or a copy anywhere): a hook to a
// bridge's /stop-wait that runs a stop-hook.mjs, which every version of this program wrote.
const STOP_WAIT = /^http:\/\/127\.0\.0\.1:\d+\/stop-wait$/
const isStopScript = (a) => typeof a === 'string' && basename(a) === 'stop-hook.mjs'
const turnEndHooks = (settings) => [...commandHooks(settings)].filter((h) => STOP_WAIT.test(String(h.args.at(-1))) && h.args.some(isStopScript))

// The session note as the copy that owns a turn-end hook writes it: that copy's program and
// data folder (the arguments between its script and its address, and any node options before).
function noteOf(stop) {
  const at = stop.args.findIndex(isStopScript)
  return { command: stop.command, args: [...stop.args.slice(0, at), join(dirname(stop.args[at]), 'session-rule.mjs'), ...stop.args.slice(at + 1, -1), RULE_MARK] }
}

// The session note is the same for every port: it goes with the last turn-end hook. While one
// is left, the note runs the program of a copy whose turn-end hook is left, not that of the copy
// being taken out (its folder may be deleted next).
function keepNote(settings) {
  const owners = turnEndHooks(settings).map(noteOf)
  if (!owners.length) return sweep(settings, [RULE_MARK])
  const fits = (h) => owners.some((o) => h.command === o.command && JSON.stringify(h.args.slice(0, -1)) === JSON.stringify(o.args.slice(0, -1)))
  for (const groups of Object.values(settings.hooks ?? {})) {
    for (const g of Array.isArray(groups) ? groups : []) {
      if (Array.isArray(g?.hooks)) g.hooks = g.hooks.map((h) => (isOurHook(h, RULE_MARK) && !fits(h) ? { ...h, ...owners[0] } : h))
    }
  }
}

// Every event, not only the ones install writes: a hook of this port copied by hand elsewhere
// would still wake sessions, or run a program that may be deleted next.
export function withoutAnswerHooks(settings, { port = 4177 } = {}) {
  const next = structuredClone(settings ?? {})
  sweep(next, [stopWaitUrl(port), guardUrl(port)])
  keepNote(next)
  dropEmptied(next, settings)
  return next
}

export function withoutSessionPager(settings, { port = 4177, statusline = statusCommand(), original = null } = {}) {
  const url = hookUrl(port)
  // The turn-end hooks and the note as for --answer; then this port's other hooks, in every event.
  const next = withoutAnswerHooks(withoutApprovalHook(settings, { port }), { port })
  sweep(next, [url, permissionUrl(port)])
  dropEmptied(next, settings)
  let statusRestored = false
  // The wrapper of another install whose hooks stay in the file (another port, set up after this
  // one) is that install's: it stays, and so does what it wraps. statusKept: its port.
  const line = next.statusLine?.command
  const statusKept = isOurStatusLine(line) && line !== statusline && wrapperPort(line) !== port && installed(next, wrapperPort(line)).hooks > 0 ? wrapperPort(line) : null
  if (statusKept === null && (line === statusline || isOurStatusLine(line))) {
    // Builds before 1.0.0 could keep a wrapper of ours as the "original": it is never put back
    // (it would run a copy that may be gone, and the folder it uses would stay in use).
    if (original && !isOurStatusLine(original.command)) next.statusLine = original
    else delete next.statusLine
    statusRestored = true
  }
  return { settings: next, statusRestored, statusKept }
}

// What of this port is there, each in its own event: in a group of its own, or inside a group
// another tool shares (install then gives it a group of its own).
export function installed(settings, port = 4177) {
  const url = hookUrl(port)
  const has = (event, mark) => {
    const groups = settings?.hooks?.[event]
    return Array.isArray(groups) && groups.some((g) => holdsOurs(g, mark))
  }
  const hooks = EVENTS.filter(([e]) => has(e, url)).length
  const approval = has('PermissionRequest', permissionUrl(port))
  const answer = has('Stop', stopWaitUrl(port))
  const rule = has('SessionStart', RULE_MARK)
  const reopen = has('SessionStart', stopWaitUrl(port)) // (installs up to 1.4.0 have none)
  const guard = hasGuard(settings, port) && guardMatchers(settings, port)
  return { hooks, of: EVENTS.length, statusLine: isOurStatusLine(settings?.statusLine?.command), approval, answer, reopen, rule, guard }
}

// The guard counts as there in a group of its own with this build's matcher. One an earlier build
// wrote looks at fewer tools: it counts as missing until install writes this one (guardOutdated).
const hasGuard = (settings, port) => GUARD_EVENTS.every(([event]) => Array.isArray(settings?.hooks?.[event]) && settings.hooks[event].some((g) => holdsOurs(g, guardUrl(port))))
const guardMatchers = (settings, port) => GUARD_EVENTS.every(([event, matcher]) => !matcher || settings.hooks[event].some((g) => isOurGroup(g, guardUrl(port)) && g.matcher === matcher))
export const guardOutdated = (settings, port = 4177) => hasGuard(settings, port) && !guardMatchers(settings, port)
// The guard over the shell commands inside skills (SKILL_EVENT) is there.
export const skillGuardThere = (settings, port = 4177) => Array.isArray(settings?.hooks?.[SKILL_EVENT]) && settings.hooks[SKILL_EVENT].some((g) => holdsOurs(g, guardUrl(port)))
// What status says of it, from whether it is there and what skillGuard says now.
function skillLine(there, { ok, why }) {
  const what = 'guard over the shell commands inside skills'
  if (there) return ok ? `${what} present (${SKILL_EVENT})` : `${what} present, but ${why}, and it needs Claude Code ${SKILL_SINCE} or later (install again to take it out)`
  return ok ? `${what} not installed (install again)` : `${what} not installed: ${why}, and it needs Claude Code ${SKILL_SINCE} or later`
}

// Keep the file's own formatting conventions (indent 2, its line endings, final newline).
function serialize(obj, like) {
  const eol = like.includes('\r\n') ? '\r\n' : '\n'
  const text = JSON.stringify(obj, null, 2).replace(/\n/g, eol)
  return `${like.startsWith(BOM) ? BOM : ''}${text}${like.endsWith('\n') ? eol : ''}`
}
// A settings file saved with a byte-order mark (Windows PowerShell 5.1 writes one): Claude Code
// reads it, so this program does too, and keeps the mark when it writes the file back.
export const BOM = '\uFEFF'
export const parseSettings = (text) => JSON.parse(text.startsWith(BOM) ? text.slice(1) : text)

// Copies of the Claude Code settings this program made before each change, by name. Only the
// newest KEEP_BACKUPS stay; any other file in the folder is left alone.
export const KEEP_BACKUPS = 10
// What install returns when the port is the running bridge of another data folder whose hooks
// are in the file (nothing changed): setup then stops short of autostart and the bridge.
export const PORT_TAKEN = 2
const BACKUP_NAME = /^settings-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/

// The copy goes in first; the oldest copies go only once the change went in (pruneBackups), so a
// change that fails leaves the folder as it was. rollback: what a change that fails takes out again
// (see run).
function backup(file, stateDir, rollback) {
  if (!existsSync(file)) return '(no file before this change)'
  const dir = join(stateDir, 'backup')
  rollback.made(mkdirSync(dir, { recursive: true, mode: 0o700 })) // copies of the Claude Code settings: this user only
  const target = join(dir, `settings-${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  rollback.wrote(target)
  copyFileSync(file, target)
  return target
}
function pruneBackups(stateDir) {
  const dir = join(stateDir, 'backup')
  try {
    for (const name of readdirSync(dir).filter((name) => BACKUP_NAME.test(name)).sort().slice(0, -KEEP_BACKUPS)) removeFile(join(dir, name))
  } catch {}
}

// The new text goes in under the file's own access rights (on macOS and Linux a 0600 settings
// file stays 0600; Windows keeps the rights of the folder).
function writeChecked(file, text, mtimeBefore) {
  // Claude Code also writes this file (e.g. "always allow" rules): refuse if it changed under us.
  if ((existsSync(file) ? statSync(file).mtimeMs : null) !== mtimeBefore) throw new Error(`${file} changed while this command ran (Claude Code writes it too): run the same command again`)
  const tmp = `${file}.session-pager.tmp`
  const mode = process.platform !== 'win32' && existsSync(file) ? statSync(file).mode & 0o777 : null
  removeFile(tmp) // a file left over would keep its own rights
  try {
    writeFileSync(tmp, text, mode === null ? undefined : { mode })
    if (mode !== null) chmodSync(tmp, mode) // what the umask took away
    renameSync(tmp, file)
  } catch (error) {
    // (a settings file that is read-only, or held open by another program, cannot be replaced)
    try {
      removeFile(tmp)
    } catch {}
    throw error
  }
}

// Is the program on the port the bridge of this data folder? It must prove it knows the local
// token (bridge/config.mjs) before it counts as running.
async function bridgeHere(port, stateDir) {
  try {
    const nonce = newNonce()
    const res = await fetch(`http://127.0.0.1:${port}/health`, { headers: { [NONCE_HEADER]: nonce }, redirect: 'error', signal: AbortSignal.timeout(1000) })
    const body = await res.text()
    if (res.ok && provenByBridge(readLocalToken(stateDir), nonce, body, res.headers.get(PROOF_HEADER))) return 'running'
    return `answered ${res.status}, but not as the bridge of ${stateDir} (another data folder, or another program)`
  } catch {
    return null
  }
}

function option(argv, name, fallback) {
  const i = argv.indexOf(name)
  return i > -1 ? argv[i + 1] : fallback
}

// claudeVersions: the Claude Code installs on this PC (claudeCodeVersions), read only where the
// turn-end hooks are written or shown.
export async function run(argv, print = (line = '') => console.log(line), { home = homedir(), claudeVersions = () => claudeCodeVersions({ home }) } = {}) {
  const command = argv[0] ?? 'status'
  const stateDir = resolve(option(argv, '--state', defaultStateDir()))
  // CLAUDE_CONFIG_DIR, else the folder setup used last time, else ~/.claude (bridge/title.mjs).
  const file = resolve(option(argv, '--file', join(claudeSettingsDir(stateDir, process.env, home), 'settings.json')))
  // A relative CLAUDE_CONFIG_DIR names another folder from every other folder a window starts in.
  const configDir = process.env.CLAUDE_CONFIG_DIR
  const relativeConfig = !argv.includes('--file') && samePath(home, homedir()) && configDir && !isAbsolute(configDir) ? configDir : null
  const port = Number(option(argv, '--port', '4177'))
  // A data folder or port that is not the default travels inside the commands that get written:
  // the status-line wrapper, the waiting hooks and the session note must read the folder the
  // bridge uses.
  const state = samePath(stateDir, plainStateDir()) ? null : stateDir
  const statusline = statusCommand({ state, port })
  const originalFile = join(stateDir, 'statusline-original.json')
  // Where setup installs the program copy (bridge/cli.mjs, installCopy): the default data folder.
  const programHome = join(home, '.session-pager')
  const out = print
  if (relativeConfig && command !== 'emit') out(`note: CLAUDE_CONFIG_DIR is a relative path (${relativeConfig}); used here as ${dirname(file)}. Set it to a full path so that every window means the same folder.`)
  // The record of a data folder: { statusLine, lines, unknown }. statusLine is what its wrapper
  // shows, in every settings file it is in. lines keeps each settings file's own status line (null:
  // it had none), which uninstall puts back in that file; unknown lists the files on lines whose
  // own line is not known (set up while the line there was lost: the record of the wrapper there
  // was not found, or did not know it). A file the record does not list is not known either: the
  // record was written again after it was lost, without that file. A record from before lines (an
  // older build) keeps one line, statusLine, for every file its wrapper is in; every record this
  // build writes has lines, also an empty one, so that the two are told apart (review 16).
  const recordIn = (dir) => {
    try {
      const record = JSON.parse(readFileSync(join(dir, 'statusline-original.json'), 'utf8'))
      return record && typeof record === 'object' && !Array.isArray(record) ? record : null
    } catch {
      return null
    }
  }
  const readOriginal = () => recordIn(stateDir)
  const hasLines = (record) => Boolean(record?.lines) && typeof record.lines === 'object' && !Array.isArray(record.lines)
  const lineOf = (record, settingsFile) => {
    const lines = hasLines(record) ? record.lines : {}
    const key = Object.keys(lines).find((k) => samePath(k, settingsFile))
    return key === undefined ? undefined : (lines[key] ?? null)
  }
  const unknownOf = (record) => (Array.isArray(record?.unknown) ? record.unknown.filter((k) => typeof k === 'string') : [])
  const isUnknown = (record, settingsFile) => unknownOf(record).some((k) => samePath(k, settingsFile))
  const withUnknown = (record, settingsFile, unknown) => [...unknownOf(record).filter((k) => !samePath(k, settingsFile)), ...(unknown ? [resolve(settingsFile)] : [])]
  const withLine = (record, settingsFile, line) => {
    const lines = Object.fromEntries(Object.entries(hasLines(record) ? record.lines : {}).filter(([k]) => !samePath(k, settingsFile)))
    if (line !== undefined) lines[resolve(settingsFile)] = line
    return lines
  }
  // What a record keeps as one settings file's own line: the line (null: none), undefined when it
  // does not know it. A record from before lines keeps its line for every file (a wrapper of ours
  // kept there is no line of the user's).
  const keptFor = (record, settingsFile) => {
    if (record && !hasLines(record)) return isOurStatusLine(record.statusLine?.command) ? undefined : (record.statusLine ?? null)
    const line = lineOf(record, settingsFile)
    return line === undefined || isUnknown(record, settingsFile) || isOurStatusLine(line?.command) ? undefined : line
  }
  // The data folder a wrapper of ours keeps its record in: the one its command names, the one
  // inside a development checkout, the home folder of a copy installed under an earlier name, or
  // the default folder in the home folder, which every installed copy shares.
  const dataOfWrapper = (command) => resolve(wrapperData(command) ?? programHome)
  // This settings file's own status line, as the record of the data folder of the wrapper of ours
  // there keeps it: { line } (null: it had none). { unknown: <that record file> } when that record
  // does not know it; { lost: <folder> } when the record is not found or cannot be read, or the
  // chain comes back to a folder already read (first: it is the record of the wrapper in the file
  // itself). A record from before lines that keeps a wrapper of ours (a build before 1.0.0 did) is
  // followed to what the record of that wrapper keeps.
  // Only the record of the wrapper in the file counts (review 16): it was written when that
  // wrapper went in, and the file has shown it since, so the user has not changed the line since
  // then. Another folder's record (this one's too) knows the line the file had when that folder
  // was set up in it, which the user may have changed before the wrapper there went in.
  const lineFor = (command, settingsFile, seen = []) => {
    const from = dataOfWrapper(command)
    if (seen.some((d) => samePath(d, from))) return { lost: from, first: false }
    const record = recordIn(from)
    if (!record || !(hasLines(record) || 'statusLine' in record)) return { lost: from, first: !seen.length }
    if (!hasLines(record) && isOurStatusLine(record.statusLine?.command)) return lineFor(record.statusLine.command, settingsFile, [...seen, from])
    const line = keptFor(record, settingsFile)
    return line === undefined ? { unknown: join(from, 'statusline-original.json') } : { line }
  }
  // What a wrapper of ours shows (its record's statusLine), followed through a wrapper of ours a
  // record from before lines keeps: null when it shows none, undefined when its record is not found
  // or the chain comes back to a folder already read (this one first, unless seen says otherwise).
  // A record that shows none while it keeps the line of a file as not known did not wrap "none":
  // a record that keeps a wrapper is settled to no such line (review 15).
  const carried = (command, seen = [stateDir]) => {
    if (!isOurStatusLine(command)) return undefined
    const from = dataOfWrapper(command)
    if (seen.some((d) => samePath(d, from))) return undefined
    const record = recordIn(from)
    if (!record || !('statusLine' in record)) return undefined
    const line = record.statusLine ?? null
    if (line === null && unknownOf(record).length) return undefined
    return isOurStatusLine(line?.command) ? carried(line.command, [...seen, from]) : line
  }
  const writeOriginal = (statusLine, lines, unknown = []) =>
    writeFileSync(originalFile, `${JSON.stringify({ savedAt: new Date().toISOString(), statusLine, lines, ...(unknown.length ? { unknown } : {}) }, null, 2)}\n`)
  // The settings files whose status line is the wrapper of a data folder: ~/.claude's, this one,
  // and every one on that folder's record.
  const showing = (dir) => {
    const files = [join(home, '.claude', 'settings.json'), file, ...recordedSettings(dir)]
    return files.filter((f, i) => files.findIndex((g) => samePath(g, f)) === i).filter((f) => {
      try {
        const line = parseSettings(readFileSync(f, 'utf8'))?.statusLine?.command
        return isOurStatusLine(line) && samePath(dataOfWrapper(line), dir)
      } catch {
        return false
      }
    })
  }
  // The other settings files whose status line is this data folder's wrapper: they run its record too.
  const wrappedElsewhere = () => showing(stateDir).filter((f) => !samePath(f, file))
  // A record from before lines that keeps a wrapper of ours (a build before 1.0.0 wrote one) is
  // settled while the folders it runs through are still there: it then shows what that wrapper
  // showed, and keeps each file that shows its wrapper with the line the record of that wrapper
  // keeps for it. A wrapper still runs that record (a status line that stays: another install's
  // whose hooks stay), so it keeps working when the folder it went through is deleted. true when
  // the record changed.
  const settle = (dir) => {
    const record = recordIn(dir)
    const line = record?.statusLine
    if (!record || hasLines(record) || !isOurStatusLine(line?.command)) return false
    const shows = carried(line.command, [resolve(dir)])
    if (shows === undefined) return false
    const lines = {}
    const unknown = []
    for (const f of showing(dir)) {
      const known = lineFor(line.command, f, [resolve(dir)])
      lines[resolve(f)] = 'line' in known ? known.line : null
      if (!('line' in known)) unknown.push(resolve(f))
    }
    try {
      writeFileSync(join(dir, 'statusline-original.json'), `${JSON.stringify({ ...record, savedAt: new Date().toISOString(), statusLine: shows, lines, ...(unknown.length ? { unknown } : {}) }, null, 2)}\n`)
      return true
    } catch {
      return false
    }
  }
  // What install does with the status line of this file. here: this file's own line, which
  // uninstall puts back: the line there, or what the record of the wrapper of ours there keeps
  // for it (this data folder's own wrapper, written by another copy or with other options,
  // included); known: false when that is not known, and the record keeps the file as not known.
  // shown: what the wrapper shows. Over the line of the user, that line; over another install's
  // wrapper, what that one showed (followed from the start: a chain that comes back here ends at
  // this folder's own record). When this folder's wrapper already runs in other settings files
  // (others), it shows the line they have of their own (kept; from: the file that has it): a file
  // with no line, or the same one, gets the wrapper too; a file with another line keeps it
  // (clash), as a data folder keeps one status line. A file there that the record does not know
  // counts as one with no line of its own.
  const statusPlan = (current, original) => {
    const before = current.statusLine?.command
    const ours = isOurStatusLine(before)
    const wrapped = original === null && before !== statusline && ours
    // This data folder's wrapper is there already (this one, or with other options).
    const mine = ours && samePath(dataOfWrapper(before), stateDir)
    const lookup = ours ? lineFor(before, file) : { line: original }
    const known = 'line' in lookup
    const here = known ? lookup.line : null
    const shown = original ?? (wrapped && !mine ? carried(before, []) : undefined) ?? null
    const others = mine ? [] : wrappedElsewhere()
    const record = others.length ? readOriginal() : null
    const theirs = others.map((f) => keptFor(record, f))
    const at = theirs.findIndex((l) => l !== undefined && l !== null)
    const kept = at > -1 ? theirs[at] : null
    const from = others[at] ?? others[0]
    const clash = others.length > 0 && shown !== null && kept !== null && kept.command !== shown.command
    return { before, mine, known, here, shown, others, kept, from, clash }
  }
  // For the plan: is our group there, and is it this copy's?
  const there = (event, mark, group) => {
    const groups = settings.hooks?.[event] ?? []
    const ours = groups.filter((g) => isOurGroup(g, mark))
    const shared = groups.some((g) => holdsOurs(g, mark) && !isOurGroup(g, mark))
    if (!ours.length) return shared ? '  [there inside a group with other hooks: will get a group of its own]' : ''
    // Install keeps our first group (written over) and takes the rest of ours out.
    const where = (g) => JSON.stringify(g.hooks.map((h) => [h.command, h.args]))
    const how = JSON.stringify(ours[0]) === JSON.stringify(group) ? 'already there'
      : where(ours[0]) === where(group) ? 'there with other options: will be updated' : 'there from another folder: will point here'
    const also = [
      ...(shared ? ['a copy inside a group with other hooks will be taken out'] : []),
      ...(ours.length > 1 ? [ours.length === 2 ? 'a second group of ours will be taken out' : `${ours.length - 1} more groups of ours will be taken out`] : []),
    ]
    return `  [${[how, ...also].join('; ')}]`
  }
  const approval = argv.includes('--approval')
  const answer = argv.includes('--answer')
  // Whether the guard goes into PreSkillShellCommand (skillGuard): read once, when needed.
  let fit
  const skillFit = () => {
    if (!fit) {
      try {
        fit = skillGuard(claudeVersions())
      } catch {
        fit = skillGuard([])
      }
    }
    return fit
  }

  if (command === 'emit') {
    const target = resolve(argv[1] && !argv[1].startsWith('--') ? argv[1] : join(stateDir, 'trial-settings.json'))
    let { settings } = withSessionPager({}, { port, statusline, state })
    delete settings.statusLine
    if (approval) settings = withApprovalHook(settings, { port, state })
    if (answer) settings = withAnswerHooks(settings, { port, state, skill: skillFit().ok })
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, `${JSON.stringify(settings, null, 2)}\n`)
    out(`wrote ${target}`)
    return 0
  }

  // Claude Code makes its settings file only when a setting is first saved. With its folder
  // there and no file yet, install starts one; without the folder there is no Claude Code.
  const missing = !existsSync(file)
  if (missing && !existsSync(dirname(file))) {
    out(`Claude Code settings folder not found: ${dirname(file)} (install Claude Code and run it once)`)
    return 1
  }
  let raw
  let mtime
  try {
    raw = missing ? '{}\n' : readFileSync(file, 'utf8')
    mtime = missing ? null : statSync(file).mtimeMs
  } catch (error) {
    out(`${file} could not be read (${error?.code ?? error}); nothing changed`)
    return 1
  }
  let settings
  try {
    settings = parseSettings(raw)
  } catch {
    out(`${file} is not valid JSON; nothing changed`)
    return 1
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    out(`${file} does not hold a settings object; nothing changed`)
    return 1
  }
  // What a command that changes the settings file made or changed on the way, so that a write
  // that fails takes it out again and the command changes nothing (review 16: a settings file that
  // is read-only or held open by another program, or a backup folder that cannot be made, ended
  // the command with a bare error, and left the folder made for the backup, the backup and the
  // temporary file behind). made: the first folder a mkdir made (all in it is this run's); wrote:
  // a file this run makes; keep: a file this run may change, as it was before.
  const rollback = (() => {
    const folders = []
    const files = []
    const kept = new Map()
    return {
      // (Node gives the folder a recursive mkdir made with the \\?\ prefix on Windows)
      made: (folder) => folder && folders.push(folder.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')),
      wrote: (path) => files.push(path),
      keep: (path) => {
        if (kept.has(path)) return
        try {
          kept.set(path, existsSync(path) ? readFileSync(path) : null)
        } catch {} // one that cannot be read is not written back
      },
      run: () => {
        const quietly = (step) => {
          try {
            step()
          } catch {}
        }
        for (const path of files) quietly(() => removeFile(path))
        for (const [path, bytes] of kept) quietly(() => (bytes === null ? removeFile(path) : writeFileSync(path, bytes)))
        for (const folder of folders.reverse()) quietly(() => removeTree(folder))
      },
    }
  })()
  // A change that could not be written: what this run made for it goes again, and the line says
  // what could not be written (the temporary file stands for the settings file it replaces).
  const notWritten = (error) => {
    rollback.run()
    const name = (path) => (path && samePath(path, `${file}.session-pager.tmp`) ? file : path)
    const why = `(${error?.code ?? error}); nothing changed in ${file}`
    if (error?.syscall === 'copyfile') out(`${error.path} could not be copied to ${error.dest} ${why}`)
    else if (error?.dest ?? error?.path) out(`${name(error.dest ?? error.path)} could not be ${error.syscall === 'mkdir' ? 'made' : 'written'} ${why}`)
    else out(String(error?.message ?? error))
    return 1
  }
  // The data folder is made only by what writes to it: install (its records), and an uninstall
  // that changes the file (its backup). status, plan and an uninstall that finds nothing to take
  // out make none (review 15: a folder that was not there was made, and uninstall --purge then
  // said it deleted it). One that cannot be made stops the command, with nothing changed.
  const made = () => {
    try {
      rollback.made(mkdirSync(stateDir, { recursive: true, mode: 0o700 }))
      return true
    } catch (error) {
      out(`${stateDir} could not be made (${error?.code ?? error}); nothing changed in ${file}`)
      return false
    }
  }
  const now = installed(settings, port)
  // Approval and turn-end hooks another copy put there (a moved folder, a copy installed under an
  // earlier name), also inside a group another tool shares, are pointed at this copy by install
  // and plan even without --approval or --answer: never added, but never left on a folder that
  // may be deleted. The session note alone is no sign of this port's turn-end hook: it stays
  // while any port's is there.
  const withApproval = approval || now.approval
  const withAnswer = answer || now.answer

  if (command === 'status' || command === 'plan') {
    out(`settings   ${file}${missing ? ' (not there yet; install creates it)' : ''}`)
    out(`hooks      ${now.hooks}/${now.of} Session Pager hooks present`)
    out(`statusLine ${now.statusLine ? 'wrapped by Session Pager' : `original: ${settings.statusLine?.command ?? '(none)'}`}`)
    out(`approval   PermissionRequest hook ${now.approval ? 'present (glasses approval)' : 'not installed'}`)
    out(`answer     background Stop hook ${!now.answer ? 'not installed' : now.reopen ? 'present, for reopened sessions too' : 'present, not for reopened sessions (install again)'}, SessionStart note ${now.rule ? 'present' : 'not installed'}, guard ${now.guard ? 'present' : guardOutdated(settings, port) ? 'from an earlier build (install again)' : 'not installed'} (turn-end answers)`)
    const skillThere = skillGuardThere(settings, port)
    if (now.answer || skillThere) out(`skills     ${skillLine(skillThere, skillFit())}`)
    const bridge = await bridgeHere(port, stateDir)
    out(bridge ? `bridge     ${bridge} on 127.0.0.1:${port}` : 'bridge     not running (hooks then do nothing; sessions carry on)')
    const backups = existsSync(join(stateDir, 'backup')) ? readdirSync(join(stateDir, 'backup')).sort() : []
    out(`backups    ${backups.length ? join(stateDir, 'backup', backups.at(-1)) : '(none)'}`)
    if (command === 'plan') {
      const { settings: next } = withSessionPager(settings, { port, statusline, state })
      out('')
      out('install would add:')
      for (const [event, matcher] of EVENTS) {
        out(`  hooks.${event}${matcher ? ` (matcher ${matcher})` : ''}: ${FOREGROUND_EVENTS.includes(event) ? 'node event-hook.mjs, waited for (it runs as Claude Code exits)' : 'async node event-hook.mjs'} → ${hookUrl(port)}${there(event, hookUrl(port), eventGroup(event, matcher, port, state))}`)
      }
      const line = statusPlan(settings, withSessionPager(settings, { port, statusline, state }).original)
      if (line.clash) out(`  statusLine: stays as it is (the status-line wrapper of ${stateDir} already shows another one in ${line.from})`)
      else {
        out(`  statusLine.command: ${next.statusLine.command}`)
        out(`  (the current status-line command is kept in ${originalFile} and still runs inside the wrapper)`)
      }
      if (withApproval) {
        const entry = permissionEntry(port, { state })
        const matcher = approvalMatcher(settings, port)
        out(`  hooks.PermissionRequest (matcher ${matcher}): waits up to ${entry.timeout} s → ${permissionUrl(port)}${there('PermissionRequest', permissionUrl(port), approvalGroup(port, state, matcher))}`)
        out(`    command: ${entry.command}`)
        out(`    args:    ${entry.args.join(' ')}`)
        out('    Claude Code waits for this hook. It answers only when you tap on the glasses;')
        out('    otherwise it prints nothing and the usual permission dialog decides.')
        out('    A request approved on the glasses runs at once, as if approved on the PC.')
      }
      if (withAnswer) {
        const stop = answerEntry(port, { state })
        const rule = ruleEntry({ state })
        out(`  hooks.Stop: background (asyncRewake), up to ${stop.timeout} s → ${stopWaitUrl(port)}${there('Stop', stopWaitUrl(port), answerGroup(port, state))}`)
        out(`    command: ${stop.command}`)
        out(`    args:    ${stop.args.join(' ')}`)
        out('    Claude Code does not wait for this hook: the turn ends as always. Only when you pick an')
        out('    answer on the glasses does it wake that session with the answer as one line of text.')
        out(`  hooks.SessionStart (matcher ${REOPENED}): the same hook, for a session Claude Code opens again${there('SessionStart', stopWaitUrl(port), reopenGroup(port, state))}`)
        out(`  hooks.SessionStart: prints a fixed note, up to ${rule.timeout} s${there('SessionStart', RULE_MARK, ruleGroup(state))}`)
        out(`    command: ${rule.command}`)
        out(`    args:    ${rule.args.join(' ')}`)
        out('    Every session that starts, resumes or compacts gets a short note saying what an')
        out('    "Session Pager:" answer is. It reads nothing and calls nothing.')
        for (const [event, matcher] of GUARD_EVENTS) {
          const guard = guardEntry(port, { state, event })
          out(`  hooks.${event}${matcher ? ` (matcher ${matcher})` : ''}: the guard, waited for, up to ${guard.timeout} s${there(event, guardUrl(port), guardGroup(event, matcher, port, state))}`)
          out(`    command: ${guard.command}`)
          out(`    args:    ${guard.args.join(' ')}`)
        }
        out('    From an answer or a phrase from the glasses until you type in that session, the guard')
        out('    denies what the glasses could not approve as a command (a risky command in Bash,')
        out('    PowerShell or Monitor, or in code REPL or Eval runs; a settings or secret file, a file')
        out('    outside the project; removing a worktree; running or setting up a scheduled task; an')
        out('    MCP tool that sends, publishes, merges, deletes or drives a browser or the desktop;')
        out('    Claude Code\'s own tools when they publish, upload, send or delete outside the PC,')
        out('    such as DesignSync, Artifact or PublishPlugin) and tells Claude to ask you on the PC.')
        out('    After spoken words it holds less: files outside the project and commands that only')
        out('    name such a word go on, and a merge or a push you allowed with them, for that turn.')
        out('    It calls nothing.')
        const skill = skillFit()
        if (skill.ok) {
          const guard = guardEntry(port, { state, event: SKILL_EVENT })
          out(`  hooks.${SKILL_EVENT}: the guard, waited for, up to ${guard.timeout} s${there(SKILL_EVENT, guardUrl(port), guardGroup(SKILL_EVENT, null, port, state))}`)
          out(`    command: ${guard.command}`)
          out(`    args:    ${guard.args.join(' ')}`)
          out(`    The same for the shell commands inside a skill Claude loads (Claude Code ${SKILL_SINCE} or later).`)
        } else {
          out(`  hooks.${SKILL_EVENT}: not added: ${skill.why}, and the event needs Claude Code ${SKILL_SINCE} or later${skillGuardThere(settings, port) ? '  [there: will be taken out]' : ''}`)
          out('    The shell commands inside a skill Claude loads are not held. Older versions do not know')
          out('    the event: they open a dialog at every start for it, or ignore the whole settings file.')
        }
      }
      out('hooks that other tools put there stay as they are.')
    }
    return 0
  }

  if (command === 'install') {
    // One port is one bridge with one data folder. When the bridge on the port proves this
    // folder's token, the hooks reach it (also when this folder is named through a link). Else
    // hooks of this port in this file that keep their data in another folder whose bridge runs
    // there would reach none once they named this one: nothing changes then (review 14: the
    // advice to set this one up on another port left them pointed here). A port that answers
    // for another folder or program is said, as hooks of this folder reach no bridge there.
    const reply = await bridgeHere(port, stateDir)
    const running = []
    if (reply !== 'running') for (const dir of portFolders(settings, port, home)) if (!samePath(dir, stateDir) && (await bridgeHere(port, dir)) === 'running') running.push(dir)
    if (running.length) {
      out(`port ${port} is the bridge of ${running[0]}, and it runs: the Session Pager hooks for port ${port} in ${file} keep their data there, and this install would point them at ${stateDir}, where they would reach no bridge. Nothing changed in ${file}. Give this one a port of its own (--port <number>), or stop that bridge first to move the port to ${stateDir}.`)
      return PORT_TAKEN
    }
    if (!made()) return 1
    const elsewhere = reply !== null && reply !== 'running' ? `note     port ${port} ${reply}: the Session Pager hooks for port ${port} in ${file} keep their data in ${stateDir}, so they reach no bridge while that one runs. Use the data folder of that bridge (--state), or give this one a port of its own (--port <number>).` : null
    let { settings: next, original } = withSessionPager(settings, { port, statusline, state })
    if (withApproval) next = withApprovalHook(next, { port, state })
    if (withAnswer) next = withAnswerHooks(next, { port, state, skill: skillFit().ok })
    const skillNote = withAnswer && !skillFit().ok ? `note     the guard does not hold the shell commands inside skills: ${skillFit().why}, and that needs Claude Code ${SKILL_SINCE} or later (update it, then install again)` : null
    // The file goes on the record of the data folder before its hooks go in, so that `uninstall
    // --purge` checks it before it deletes the folder. The program copy setup installs lives in
    // the default data folder, which every data folder shares: a file whose hooks run it goes on
    // that folder's record too (first: the record of this folder also says which Claude folder
    // status and uninstall use, and changes only when the install goes ahead). A record that
    // cannot be written stops the install; one that cannot be read keeps --purge from deleting.
    const records = [
      ...(!samePath(programHome, stateDir) && existsSync(programHome) && usesFolder(next, programHome, home).any ? [[programHome, () => rememberSettingsFile(programHome, file, home)]] : []),
      [stateDir, () => rememberClaudeDir(stateDir, file, home)],
    ]
    for (const [dir] of records) rollback.keep(join(dir, CLAUDE_DIR_FILE))
    for (const [dir, remember] of records) {
      const why = remember()
      const record = join(dir, CLAUDE_DIR_FILE)
      if (why?.error) {
        // What this install put on the program folder's record goes again (one that was there
        // before stays), and so does a data folder this run made: nothing changed.
        rollback.run()
        out(`${record} could not be saved (${why.error}), so ${file} could not be added to it; nothing changed in ${file}. Run the same command again once that file can be written.`)
        return 1
      }
      if (why?.broken) out(`note     ${record} could not be read, so ${file} was not added to it. uninstall --purge keeps ${dir} while it cannot be read. Before you delete or replace it, take Session Pager out of every settings file you set it up in, or set it up again in each of them afterwards, so that each one is on it again.`)
    }
    const folder = dirname(file)
    if (!samePath(folder, join(home, '.claude')) && !isClaudeHome(folder, process.env, home)) {
      out(`note     ${folder} is not the folder Claude Code keeps its sessions in, so it is not remembered: status and uninstall without --file use ${join(claudeSettingsDir(stateDir, process.env, home), 'settings.json')}`)
    }
    if (settle(stateDir)) out(`note     ${originalFile} kept the wrapper of another copy of Session Pager as your status line: it now keeps the command that wrapper ran`)
    const { before, mine, known, here, shown, others, kept, from, clash } = statusPlan(settings, original)
    if (clash) {
      if (settings.statusLine === undefined) delete next.statusLine
      else next.statusLine = structuredClone(settings.statusLine)
      out(`note     the status line in ${file} stays as it is: the status-line wrapper of ${stateDir} already shows another one in ${from}, and a data folder keeps one status line. To wrap this one too, set Session Pager up in this file with a data folder and a port of its own (--state <folder> --port <number>): port ${port} is the bridge of ${stateDir}.`)
    }
    // Lost: this file's own line is not known (the record of the wrapper of ours there was not
    // found, or does not know it). Not said for this folder's own record when it is there but
    // cannot be read: it stays as it is, and nothing better is known (review 11). Said also when
    // nothing changes: the line the wrapper shows is not the user's.
    const lost = !clash && !known && !(mine && existsSync(originalFile) && readOriginal() === null)
    const lostNote = mine
      ? `note     the status line was the wrapper of ${stateDir} already, and the line it wrapped was not found in ${originalFile}. If your own status line no longer shows, set statusLine in the settings file again and run the same command again.`
      : 'note     another copy of Session Pager had wrapped the status line, and the command it wrapped was not found. If your own status line no longer shows, set statusLine in the settings file again and run the same command again.'
    if (JSON.stringify(next) === JSON.stringify(settings)) {
      if (lost) out(lostNote)
      if (elsewhere) out(elsewhere)
      if (skillNote) out(skillNote)
      out('already installed; nothing changed')
      return 0
    }
    let saved
    try {
      saved = backup(file, stateDir, rollback)
      // This folder's own wrapper there already: its record keeps this file as it was (its line,
      // or as not known), and a record that was lost stays so (uninstall then says so). A record
      // left by an earlier install of this folder is no original otherwise: it may hold a line the
      // user has changed or removed since (review 11); it is written again with what is known now.
      if (!clash && !mine) {
        rollback.keep(originalFile)
        const record = readOriginal()
        const unknown = withUnknown(record, file, !known)
        // Shared with other settings files: the wrapper shows the line they have of their own (or,
        // when none has one, what this file shows), and each file's own line is kept for its
        // uninstall. A file there that the record does not list is kept as not known (the record
        // was written again after it was lost), or, by a record from before lines, with the line
        // that record keeps for every file.
        const unlisted = others.filter((f) => lineOf(record, f) === undefined)
        for (const f of unlisted) if (keptFor(record, f) === undefined && !unknown.some((k) => samePath(k, f))) unknown.push(resolve(f))
        const earlier = Object.fromEntries(unlisted.map((f) => [resolve(f), keptFor(record, f) ?? null]))
        writeOriginal(others.length ? (kept ?? shown) : shown, { ...earlier, ...withLine(record, file, here) }, unknown)
      }
      writeChecked(file, serialize(next, raw), mtime)
    } catch (error) {
      return notWritten(error)
    }
    pruneBackups(stateDir)
    // A file has one status line: the wrapper of another install whose hooks stay gives way.
    const replaced = !clash && isOurStatusLine(before) && before !== statusline && wrapperPort(before) !== port && installed(settings, wrapperPort(before)).hooks > 0 ? wrapperPort(before) : null
    if (replaced !== null) out(`note     the status line was the wrapper of the Session Pager hooks for port ${replaced}, which stay; a file has one status line, so this install's wrapper takes its place`)
    if (lost) out(lostNote)
    if (elsewhere) out(elsewhere)
    out(`backup   ${saved}`)
    out(`installed ${installed(next, port).hooks}/${EVENTS.length} hooks${clash ? '' : ' and the status-line wrapper'} in ${file}`)
    if (approval) out('installed the PermissionRequest hook (glasses approval)')
    if (answer) out('installed the background Stop hook (for reopened sessions too), the SessionStart note and the guard (turn-end answers)')
    if (skillNote) out(skillNote)
    const only = [approval ? '--approval' : '', answer ? '--answer' : ''].filter(Boolean).join(' ')
    out(`undo:    the same command with "uninstall"${only ? ` ${only}   (only what this step added)` : ''}`)
    return 0
  }

  if (command === 'uninstall' && (approval || answer)) {
    let next = settings
    if (approval) next = withoutApprovalHook(next, { port })
    if (answer) next = withoutAnswerHooks(next, { port })
    const what = [approval ? 'the PermissionRequest hook' : '', answer ? 'the turn-end answer hooks' : ''].filter(Boolean).join(' and ')
    if (JSON.stringify(next) === JSON.stringify(settings)) {
      out(`${what} not installed; nothing changed`)
      return 0
    }
    if (!made()) return 1
    let saved
    try {
      saved = backup(file, stateDir, rollback)
      writeChecked(file, serialize(next, raw), mtime)
    } catch (error) {
      return notWritten(error)
    }
    pruneBackups(stateDir)
    out(`backup   ${saved}`)
    out(`removed ${what} in ${file} (the other Session Pager hooks stay)`)
    return 0
  }

  if (command === 'uninstall') {
    const record = readOriginal()
    // When the wrapper of ours there goes, this file's own line comes back: the one the record of
    // that wrapper's data folder keeps for it (lineFor), this folder's or another one's. No other
    // record counts: this folder's line for a file that shows another folder's wrapper is older
    // than that wrapper, and the user may have changed the line in between (review 16: it was
    // used when the other one knew none, and put back a line the user had replaced, or another
    // file's). Where that record does not know the line, none comes back, and a note says why
    // (why, at): unrecorded, this folder's own record is not found or cannot be read (the folder
    // was deleted or emptied; review 15); elsewhere, that of another folder (a drive not attached,
    // a folder deleted; review 15 tests); unknown, the record keeps the line as not known; chain, a
    // wrapper of ours a record from before lines keeps leads to no line.
    const wrapper = settings.statusLine?.command
    let original = null
    let why = null
    let at = null
    if (isOurStatusLine(wrapper)) {
      const from = dataOfWrapper(wrapper)
      const lookup = lineFor(wrapper, file)
      if ('line' in lookup) original = lookup.line
      else if (lookup.unknown) [why, at] = ['unknown', lookup.unknown]
      else if (lookup.first) [why, at] = samePath(from, stateDir) ? ['unrecorded', null] : ['elsewhere', from]
      else why = 'chain'
    }
    const { settings: next, statusRestored, statusKept } = withoutSessionPager(settings, { port, statusline, original })
    // The wrapper that stays runs what its own record keeps. That may be this install's wrapper
    // (a build before 1.0.0 kept it as the original): it then keeps what this one ran, so that it
    // still works once this folder is deleted (--purge).
    if (statusKept !== null) settle(resolve(wrapperData(next.statusLine.command) ?? programHome))
    // Hooks of another port that use this data folder stay (an install made with --port): say so,
    // and keep the file on the folder's record so that the uninstall with that port, and
    // --purge, still find it. So does anything else that still uses the folder (a hook someone
    // wrote by hand that names it): --purge refuses while it is there. Hooks of another copy with
    // its own data folder are that copy's to take out.
    const use = usesFolder(next, stateDir, home)
    const left = use.undo.filter((u) => u.port !== null)
    // Hooks that keep their data in this folder (another port of it) belong to it. Hooks with a
    // data folder of their own that only run the program copy kept here are another install's:
    // they stay, and only --purge waits for them.
    const mine = left.filter((u) => samePath(u.data ?? stateDir, stateDir))
    const runHere = left.filter((u) => !samePath(u.data ?? stateDir, stateDir))
    // The same commands as the --purge advice (bridge/cli.mjs, undoCommands): --state unless the
    // folder is the one a command without it uses.
    const undo = mine.map((u) => `${programCommand(HERE, home, [file, u.data ?? stateDir])} uninstall --file ${quoted(file)} --port ${u.port}${samePath(u.data ?? stateDir, defaultStateDir()) ? '' : ` --state ${quoted(u.data ?? stateDir)}`}`)
    // The installs with their own data folder whose hooks stay: a file has one status line, and
    // the wrapper this one took out had taken the place of theirs when it was set up.
    const bare = statusRestored ? installsIn(next, home).filter((u) => u.port !== port && !(u.data ? samePath(u.data, stateDir) : left.some((l) => l.port === u.port))) : []
    // Run with the copy those hooks run: install points a port's hooks at the copy that runs it.
    // This copy's command for hooks of this copy, or of a copy that is gone or was installed under
    // an earlier name (moving those here is what install does anyway).
    const copyOf = (u) => {
      if (!u.program || samePath(u.program, HERE) || /[\\/]\.(?:agent-pager|agent-watch)[\\/]app[\\/]bridge$/i.test(u.program)) return null
      const cli = join(u.program, 'cli.mjs')
      return existsSync(cli) ? cli : null
    }
    const redo = bare.map((u) => {
      const cli = copyOf(u)
      // node from PATH, as the copy's own launcher runs it: a line that starts with a quoted path
      // is no command in PowerShell.
      if (cli) return `node ${quoted(cli)} hooks install --file ${quoted(file)} --port ${u.port}${u.data ? ` --state ${quoted(u.data)}` : ''}`
      return `${programCommand(HERE, home, [file, u.data ?? ''])} hooks install --file ${quoted(file)} --port ${u.port}${!u.data || samePath(u.data, defaultStateDir()) ? '' : ` --state ${quoted(u.data)}`}`
    })
    const others = (changed) => {
      if (changed && statusKept !== null) out(`note     the status line stays: it is the wrapper of the Session Pager hooks for port ${statusKept}, which are still in ${file}`)
      if (why === 'chain' && statusRestored) out('note     the status line kept for this file was the wrapper of another copy of Session Pager, and the command it wrapped was not found, so none was put back. If you had a status line of your own, set statusLine in the settings file again.')
      if (why === 'elsewhere' && statusRestored) out(`note     the status line in ${file} was the wrapper of the Session Pager hooks that keep their data in ${at}, and the line it wrapped could not be read there, so none was put back. If you had a status line of your own, set statusLine in the settings file again.`)
      if (why === 'unrecorded' && statusRestored) out(`note     the record of the status line this file had before Session Pager was not found (${originalFile}), so none was put back. If you had a status line of your own, set statusLine in the settings file again.`)
      if (why === 'unknown' && statusRestored) out(`note     the status line this file had before Session Pager is not known (${at} keeps it as not found: a record of it was lost before), so none was put back. If you had a status line of your own, set statusLine in the settings file again.`)
      if (bare.length) out(`note     the Session Pager hooks for port ${bare.map((u) => u.port).join(', ')} stay in ${file} without their status-line wrapper (a file has one status line, and it was this install's). If you keep them, run ${redo.join(', then ')}: it gives them their status-line wrapper, or says why the line stays as it is`)
      if (mine.length) out(`note     Session Pager hooks for port ${[...new Set(mine.map((u) => u.port))].sort((a, b) => a - b).join(', ')} are still in ${file}: run ${[...new Set(undo)].join(', then ')}`)
      if (runHere.length) out(`note     the Session Pager hooks for port ${[...new Set(runHere.map((u) => u.port))].sort((a, b) => a - b).join(', ')} keep their data in another folder and run the program kept in ${stateDir}: they keep working, and uninstall --purge keeps this folder while they are there`)
      if (!left.length && use.any) out(`note     ${file} still has hooks or a status line that use ${stateDir}, and Session Pager did not write them: it stays on that folder's record, and uninstall --purge keeps the folder until they are gone`)
    }
    // The record of the folder that holds the program copy, when that is another one (see install).
    const shared = () => {
      if (!samePath(programHome, stateDir) && !usesFolder(next, programHome, home).any) forgetSettingsFile(programHome, file)
    }
    if (JSON.stringify(next) === JSON.stringify(settings)) {
      if (!use.any) forgetClaudeDir(stateDir, file)
      shared()
      out('not installed; nothing changed')
      others(false)
      return 0
    }
    if (!made()) return 1
    let saved
    try {
      saved = backup(file, stateDir, rollback)
      writeChecked(file, serialize(next, raw), mtime)
    } catch (error) {
      return notWritten(error)
    }
    pruneBackups(stateDir)
    if (!use.any) forgetClaudeDir(stateDir, file) // (only once the file was written)
    shared()
    // This file's line leaves the record (a record from before lines stays as it is). When the
    // wrapper still runs in other settings files, it shows their line now: the one they had (none
    // when none had one, or their lines are not known).
    if (statusRestored && hasLines(record)) {
      try {
        const lines = withLine(record, file, undefined)
        const unknown = withUnknown(record, file, false)
        const others = wrappedElsewhere()
        const theirs = others.map((f) => keptFor({ lines, unknown }, f) ?? null)
        writeOriginal(others.length ? (theirs.find((l) => l !== null) ?? null) : (record.statusLine ?? null), lines, unknown)
      } catch {}
    }
    out(`backup   ${saved}`)
    out(`removed Session Pager hooks${!statusRestored ? '' : why ? ' and the status-line wrapper' : ' and restored the original status line'} in ${file}`)
    others(true)
    return 0
  }

  out(`unknown command: ${command} (plan | install | uninstall | status | emit <file>; add --approval for the glasses approval hook, --answer for turn-end answers)`)
  return 1
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.exitCode = await run(process.argv.slice(2))
}
