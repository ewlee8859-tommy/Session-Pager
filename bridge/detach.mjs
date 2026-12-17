// Starting the bridge so that it outlives the program that starts it (`start --background`).
//
// On Windows a child started with `detached` stays in its parent's job object: libuv does not ask
// to break away from it. Claude Code keeps itself, its MCP servers and every shell it runs for a
// session in a job of its own. A bridge started from there (`setup` or `start --background` typed
// into a Claude Code session) was in that job, and it ended with no line in its log when the
// Claude app restarted; the glasses could not reach the PC until it was started again by hand
// (2026-12-16, measured: docs/plugins/agent-watch.md).
//
// So on Windows WMI makes the bridge (Win32_Process.Create): its parent is the WMI provider host,
// it is in none of the caller's jobs (the same one a bridge started at sign-in is in), it gets the
// caller's environment as it is, and it has no window and no console. When that does not work
// (WMI turned off, a policy, no PowerShell), the plain detached start as before, and the caller
// says that this bridge may end with the window or app it was started from.
import { spawn, spawnSync } from 'node:child_process'
import { join } from 'node:path'

// One argument as the C runtime reads a command line back (CommandLineToArgvW): quoted when it
// holds a space, a tab or a quote; backslashes doubled only before a quote, the closing one included.
export function windowsArg(arg) {
  const text = String(arg)
  if (text !== '' && !/[\s"]/.test(text)) return text
  let out = '"'
  let slashes = 0
  for (const ch of text) {
    if (ch === '\\') {
      slashes += 1
      continue
    }
    out += ch === '"' ? `${'\\'.repeat(slashes * 2 + 1)}"` : `${'\\'.repeat(slashes)}${ch}`
    slashes = 0
  }
  return `${out}${'\\'.repeat(slashes * 2)}"`
}
export const windowsCommandLine = (file, args) => [file, ...args].map(windowsArg).join(' ')

// The environment as Win32_ProcessStartup takes it: NAME=value lines. Names that start with '='
// (cmd's per-drive folders) are not variables a program reads, and WMI may refuse them.
export const environmentLines = (env) =>
  Object.entries(env)
    .filter(([name, value]) => name && !name.startsWith('=') && typeof value === 'string')
    .map(([name, value]) => `${name}=${value}`)

// What PowerShell runs. It reads the request from standard input as base64 (UTF-8 JSON), so no
// path or variable passes through a code page. ShowWindow 0 and DETACHED_PROCESS (8): no window,
// no console. Prints "<ReturnValue> <ProcessId>"; 0 is success.
const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'try {',
  '  $text = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()))',
  '  $ask = ConvertFrom-Json $text',
  '  $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0; CreateFlags = [uint32]8; EnvironmentVariables = [string[]]$ask.env }',
  '  $made = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = [string]$ask.command; CurrentDirectory = [string]$ask.cwd; ProcessStartupInformation = $startup }',
  '  [Console]::Out.Write("$($made.ReturnValue) $($made.ProcessId)")',
  '} catch {',
  '  [Console]::Out.Write("error $($_.Exception.Message)")',
  '  exit 1',
  '}',
].join('\n')

// Windows PowerShell by its full path (not a powershell.exe found in the folder the user is in).
export function powershellPath(env = process.env) {
  return join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

// Asks WMI to start the command. { ok, pid } or { ok: false, why }.
export function wmiStart({ command, cwd, env, timeoutMs = 20_000, run = spawnSync, shell = powershellPath(env) }) {
  const request = Buffer.from(JSON.stringify({ command, cwd, env: environmentLines(env) }), 'utf8').toString('base64')
  const encoded = Buffer.from(SCRIPT, 'utf16le').toString('base64')
  let result
  try {
    result = run(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { input: request, encoding: 'utf8', timeout: timeoutMs, windowsHide: true })
  } catch (error) {
    return { ok: false, why: error.message }
  }
  if (result.error) return { ok: false, why: result.error.message }
  const said = String(result.stdout ?? '').trim()
  const match = /^(\d+) (\d+)$/.exec(said)
  if (!match) return { ok: false, why: said || String(result.stderr ?? '').trim() || `exit ${result.status}` }
  if (match[1] !== '0') return { ok: false, why: `Win32_Process.Create returned ${match[1]}` }
  return { ok: true, pid: Number(match[2]) }
}

// Starts file with args, not tied to this process. how: 'wmi' (Windows, outside the caller's
// jobs), 'tied' (Windows, WMI did not work: in the caller's jobs, as before), 'spawn' (other
// systems: its own session). why: what WMI said, for 'tied'.
export function startDetached({ file, args, cwd, env = process.env, platform = process.platform, wmi = wmiStart, plain = spawn }) {
  let why = null
  if (platform === 'win32') {
    const made = wmi({ command: windowsCommandLine(file, args), cwd, env })
    if (made.ok) return { how: 'wmi', pid: made.pid }
    why = made.why
  }
  const child = plain(file, args, { cwd, env, detached: true, stdio: 'ignore', windowsHide: true })
  child.unref()
  return { how: platform === 'win32' ? 'tied' : 'spawn', pid: child.pid, why }
}
