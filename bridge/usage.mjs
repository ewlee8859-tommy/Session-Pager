// Plan usage from Claude Code's own /usage command. The desktop app does not run the status
// line, so `rate_limits` never arrive from desktop sessions (measured 2026-12-06). The command
// answered locally with no model call ($0, about 5 s) on a subscription account with Claude
// Code 2.1.335 to 2.1.337; it saves no session and runs no hooks (USAGE_ARGS below).
// That is observed behaviour, not a promise of Claude Code (a skill named `usage`, or a later
// version, could send it to the model), so the run is fenced in as well:
//   --tools ""             no tool at all: a model that is reached cannot go on for more turns
//   --strict-mcp-config    none of the user's MCP servers is started every five minutes
//   --max-budget-usd 0.02  a run that reaches the model stops there
//   --safe-mode            no CLAUDE.md, skills, plugins or custom commands: a skill named
//                          `usage` cannot take the place of the built-in command
// One run with all of them (Claude Code 2.1.337, 2026-12-07): $0, 0 turns, no tokens, the lines
// read as without them. A run that cost anything or took a turn turns the check off for good
// (usage-off.json in the data folder, until `session-pager usage on`). Where Claude Code is billed
// by the token or through a cloud provider, which have no plan usage lines, it does not run.
// Its text is not an API. Lines read (Claude Code 2.1.335):
//   Current session: 23% used · resets Dec 6, 9:29pm (Asia/Seoul)
//   Current week (all models): 6% used · resets Dec 13, 12:59am (Asia/Seoul)
// If the wording changes, parseUsage returns nulls and the glasses show "정보 없음" again.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, win32 } from 'node:path'
import { removeFile, writePrivate } from './config.mjs'
import { onPath } from './tailscale.mjs'

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
// A line may carry other parts between '·' marks, before or after the reset time (Claude Code
// 2.1.335: "99% used · day 4 of 7 · resets Dec 13, 12:59am (Asia/Seoul)"); they are skipped.
const LINE = /^Current (session|week \(all models\)):\s*(\d+(?:\.\d+)?)%\s*used(?:\s*·(?!\s*resets\b)[^·]*)*(?:\s*·\s*resets\s+([^·(]+?)\s*(?:\(([^)]+)\))?)?(?:\s*·[^·]*)*\s*$/i

// Offset of an IANA time zone from UTC at a moment, in ms.
function zoneOffset(epoch, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
  }).formatToParts(new Date(epoch)).map((p) => [p.type, Number(p.value)]))
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - epoch
}

// "Dec 6, 9:29pm", "Dec 13, 12:59am", "9pm", "Dec 6 at 9:29 pm" → epoch ms, or null.
export function parseResets(text, timeZone, now = Date.now()) {
  if (!text) return null
  const m = /^(?:([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})(?:,|\s+at)?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i.exec(text.trim())
  if (!m) return null
  const zone = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone
  let hour = Number(m[3]) % 12
  if (m[5].toLowerCase() === 'pm') hour += 12
  const minute = Number(m[4] ?? 0)
  const local = new Date(now + zoneOffset(now, zone)) // "now" as wall-clock fields in that zone
  let year = local.getUTCFullYear()
  let month = m[1] ? MONTHS.indexOf(m[1].toLowerCase()) : local.getUTCMonth()
  const day = m[2] ? Number(m[2]) : local.getUTCDate()
  if (month < 0) return null
  const at = () => {
    const guess = Date.UTC(year, month, day, hour, minute)
    return guess - zoneOffset(guess - zoneOffset(guess, zone), zone)
  }
  let epoch = at()
  // A reset is always ahead: "Jan 2" read on Dec 30 belongs to next year.
  if (epoch < now - 2 * 86_400_000) {
    year += 1
    epoch = at()
  }
  return epoch
}

export function parseUsage(text, now = Date.now()) {
  const out = { fiveHour: null, weekly: null }
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const m = LINE.exec(raw.trim())
    if (!m) continue
    const window = { percent: Math.round(Number(m[2])), resetsAt: parseResets(m[3], m[4], now) }
    if (m[1].toLowerCase() === 'session') out.fiveHour = window
    else out.weekly = window
  }
  return out
}

// --tools takes a list: it stays last, so it cannot swallow the prompt.
export const USAGE_ARGS = ['-p', '/usage', '--output-format', 'json', '--no-session-persistence', '--settings', '{"disableAllHooks":true}',
  '--safe-mode', '--strict-mcp-config', '--max-budget-usd', '0.02', '--tools', '']

// Where the plan usage lines do not exist: Claude Code billed by the token (an API key or a
// token of its own) or through a cloud provider. The check does not run there.
export const USAGE_SKIP_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']
export const usageSkipReason = (env = process.env) => USAGE_SKIP_ENV.find((name) => typeof env[name] === 'string' && env[name] !== '') ?? null

// The check turned off: { reason: 'model' | 'user', at, claudeVersion } in the data folder.
// A file that is there but cannot be read still means off.
export const USAGE_OFF_FILE = 'usage-off.json'
export function readUsageOff(dir) {
  const file = join(dir, USAGE_OFF_FILE)
  if (!existsSync(file)) return null
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    if (saved && typeof saved.reason === 'string') {
      return { reason: saved.reason.slice(0, 20), at: typeof saved.at === 'string' ? saved.at : null, claudeVersion: typeof saved.claudeVersion === 'string' ? saved.claudeVersion : null }
    }
  } catch {}
  return { reason: 'unknown', at: null, claudeVersion: null }
}
export function writeUsageOff(dir, { reason, at = new Date().toISOString(), claudeVersion = null }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  writePrivate(join(dir, USAGE_OFF_FILE), `${JSON.stringify({ reason, at, claudeVersion }, null, 2)}\n`)
}
export const clearUsageOff = (dir) => removeFile(join(dir, USAGE_OFF_FILE))

// { on: true } or { on: false, reason: 'env' | 'model' | 'user' | 'unknown', detail?, at?, claudeVersion? }.
// held: an off record the data folder could not keep (the bridge holds it in memory).
export function usageState(dir, env = process.env, held = null) {
  const name = usageSkipReason(env)
  if (name) return { on: false, reason: 'env', detail: name }
  const off = readUsageOff(dir) ?? held
  return off ? { on: false, ...off } : { on: true }
}

// What a run printed, read: the usage windows, or an Error with a short reason (never the
// command's text). error.reachedModel: the run cost money or took a turn, also when it then
// failed (the budget cap stops a run with an error).
export function readUsageResult(result, now = Date.now()) {
  if (!result || typeof result !== 'object') throw new Error('output is not JSON')
  const cost = Number(result.total_cost_usd ?? 0)
  const turns = Number(result.num_turns ?? 0)
  const tokens = Number(result.usage?.input_tokens ?? 0) + Number(result.usage?.output_tokens ?? 0)
  const models = result.modelUsage && typeof result.modelUsage === 'object' ? Object.keys(result.modelUsage).length : 0
  if (cost > 0 || turns > 0 || tokens > 0 || models > 0 || /budget/i.test(String(result.subtype ?? ''))) {
    throw Object.assign(new Error('the command reached the model'), { reachedModel: true })
  }
  if (result.is_error) throw new Error(`command failed (${result.subtype ?? 'error'})`)
  const usage = parseUsage(result.result, now)
  if (!usage.fiveHour && !usage.weekly) throw new Error('no usage lines in the output')
  return usage
}

// Runs the command once (no shell: "/usage" reaches Claude Code as typed). Resolves with the
// parsed windows; rejects with a short reason (never the command's text).
// The command is looked up in PATH here (bridge/tailscale.mjs, onPath): Windows would look in
// `cwd` first, and that folder may be writable by others when the data folder is not in the
// user's profile.
//
// What runs for `claude`: { file, args } or null. On Windows the native installer puts
// claude.exe on PATH and an npm install puts claude.cmd there, a batch file that Node would run
// only through cmd.exe and its quoting (the --settings JSON and the empty --tools value would
// not survive it). The shim names the real program in one line, "%dp0%\node_modules\...\cli.js"
// (or an .exe): that is run directly, a script with the node.exe beside the shim when there is
// one, else with this Node. A shim that names nothing usable counts as not found.
export function findClaude(platform = process.platform, env = process.env, exists = existsSync, read = (file) => readFileSync(file, 'utf8')) {
  const found = onPath(platform === 'win32' ? ['claude.exe', 'claude.cmd'] : ['claude'], platform, env, exists)
  if (!found) return null
  if (platform !== 'win32' || !/\.cmd$/i.test(found)) return { file: found, args: [] }
  return shimTarget(found, env, exists, read)
}

export function shimTarget(shim, env = process.env, exists = existsSync, read = (file) => readFileSync(file, 'utf8')) {
  let text
  try {
    text = read(shim)
  } catch {
    return null
  }
  const named = [...text.matchAll(/"%~?dp0%?\\([^"%\r\n]+\.(?:js|cjs|mjs|exe))"/gi)].map((m) => m[1]).at(-1)
  if (!named || named.split(/[\\/]/).includes('..')) return null
  const target = win32.join(win32.dirname(shim), named)
  if (!exists(target)) return null
  if (/\.exe$/i.test(target)) return { file: target, args: [] }
  const beside = win32.join(win32.dirname(shim), 'node.exe')
  return { file: exists(beside) ? beside : process.execPath, args: [target] }
}

// A command given as a plain path (tests) or as findClaude's { file, args }.
const asCommand = (command) => (typeof command === 'string' ? { file: command, args: [] } : command)

// The environment a run gets: this one, minus the mark of a Claude session (a bridge started
// from inside one must still be able to ask).
function runEnv(env = process.env) {
  const out = { ...env }
  delete out.CLAUDECODE
  return out
}

// Runs the command once and resolves with what it printed, parsed (bridge/usage.mjs, readUsageResult).
export function usageResult({ cwd, command = findClaude(), timeoutMs = 60_000, env = process.env, args = USAGE_ARGS } = {}) {
  if (!command) return Promise.reject(new Error('claude not found in PATH'))
  const skip = usageSkipReason(env)
  if (skip) return Promise.reject(new Error(`${skip} is set`))
  if (cwd) mkdirSync(cwd, { recursive: true, mode: 0o700 })
  return new Promise((ok, fail) => {
    const { file, args: before } = asCommand(command)
    const child = spawn(file, [...before, ...args], { cwd, env: runEnv(env), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    child.stdout.on('data', (d) => (stdout += d))
    child.stderr.resume()
    const timer = setTimeout(() => {
      child.kill()
      fail(new Error('timed out'))
    }, timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      fail(new Error(error.code === 'ENOENT' ? `${file} not found` : error.message))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      try {
        ok(JSON.parse(stdout))
      } catch {
        fail(new Error(`exit ${code}, output is not JSON`))
      }
    })
  })
}

export function runUsageCommand({ now = Date.now, ...options } = {}) {
  return usageResult(options).then((result) => readUsageResult(result, now()))
}

// The first line `claude --version` prints, or null. Answered locally; for the off record only.
export function claudeVersion({ cwd, command = findClaude(), timeoutMs = 10_000, env = process.env } = {}) {
  if (!command) return Promise.resolve(null)
  return new Promise((ok) => {
    let out = ''
    const { file, args: before } = asCommand(command)
    const child = spawn(file, [...before, '--version'], { cwd, env: runEnv(env), windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    const timer = setTimeout(() => {
      child.kill()
      ok(null)
    }, timeoutMs)
    child.stdout.on('data', (d) => (out += d))
    child.on('error', () => {
      clearTimeout(timer)
      ok(null)
    })
    child.on('close', () => {
      clearTimeout(timer)
      ok(out.trim().split(/\r?\n/)[0]?.slice(0, 80) || null)
    })
  })
}
