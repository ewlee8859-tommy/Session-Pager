// Starting the bridge when the user signs in to this PC. One plain file per system, written
// only when the user asks (`session-pager autostart on`); deleting that file undoes it.
//
//   Windows  a .cmd file in the user's Startup folder (no administrator rights, no registry)
//   macOS    a LaunchAgent in ~/Library/LaunchAgents            (written here, not yet tried on a Mac)
//   Linux    a systemd user unit in ~/.config/systemd/user      (written here, not yet tried on Linux)
import { existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { removeFile, workspaceRoot } from './config.mjs'
import { samePath } from './title.mjs'

export const LABEL = 'com.aynstudio.sessionpager'
const MARK = 'Session Pager'

// A path inside the home folder is written with %USERPROFILE%, so the file stays plain ASCII
// (a .cmd file is read in the PC's old code page, which breaks other alphabets in a path).
// cmd reads % in a batch file even inside double quotes (a lone % is dropped, %b% is a variable),
// so every % of the path itself is written twice, which the batch file reads as one; the
// %USERPROFILE% put first stays one (review 16: a data folder with % in its name started at sign-in
// as another folder, while the file still read as on).
const percents = (text) => text.replace(/%/g, '%%')
function winPath(path, home) {
  const lower = path.toLowerCase()
  return lower.startsWith(`${home.toLowerCase()}\\`) ? `%USERPROFILE%${percents(path.slice(home.length))}` : percents(path)
}

const xml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

// Pure: the file to write and the commands that switch it on and off.
// state: the data folder when it is not the default one (the started bridge must use the same).
// dir: the data folder this install uses (the default one included): a file that starts this
// port with this folder is this install's, whatever copy of the program it runs and however the
// folder is spelled (autostartState). Without it, starts is matched as text.
// starts: the part of the file that names this port and data folder. There is one file per
// system, so an install with another port or data folder writes the same one: that file is the
// other install's (autostartState).
export function autostartPlan({ platform = process.platform, home = homedir(), env = process.env, node = process.execPath, cli, port = 4177, state = null, dir = null } = {}) {
  const mine = { platform, home, port, dir: dir ? resolve(dir) : null }
  const portArgs = [...(port === 4177 ? [] : ['--port', String(port)]), ...(state ? ['--state', state] : [])]
  if (platform === 'win32') {
    const appData = env.APPDATA ?? join(home, 'AppData', 'Roaming')
    const file = join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'Session Pager.cmd')
    // A folder that ends in a backslash (a drive root) gets it twice: node reads \" as a quote.
    const winArgs = [...(port === 4177 ? [] : ['--port', String(port)]), ...(state ? ['--state', `"${winPath(state, home).replace(/\\+$/, '$&$&')}"`] : [])]
    const line = `start "" /min "${winPath(node, home)}" "${winPath(cli, home)}" start --background${winArgs.length ? ` ${winArgs.join(' ')}` : ''}`
    const ascii = /^[\x20-\x7e]*$/.test(line)
    const content = ['@echo off', `rem ${MARK}: starts the PC bridge when you sign in. Delete this file to stop that.`, ...(ascii ? [] : ['chcp 65001 >nul']), line, ''].join('\r\n')
    // vars: what a %name% in the file reads as (argsOf).
    return { ...mine, kind: 'startup-file', file, content, enable: [], disable: [], starts: ` start --background${winArgs.length ? ` ${winArgs.join(' ')}` : ''}\r\n`, foldCase: true, vars: env }
  }
  if (platform === 'darwin') {
    const file = join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`)
    const args = [node, cli, 'start', ...portArgs].map((a) => `    <string>${xml(a)}</string>`).join('\n')
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- ${MARK}: starts the PC bridge when you log in. Delete this file to stop that. -->
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
</dict>
</plist>
`
    const starts = `${['start', ...portArgs].map((a) => `    <string>${xml(a)}</string>`).join('\n')}\n  </array>`
    // Unloaded first: a job of this label another install loaded at login keeps running until
    // then (deleting its file does not stop it), and a second load of the label fails. Switched
    // off by label: the file is deleted before these commands are run.
    return { ...mine, kind: 'launch-agent', file, content, enable: [['launchctl', ['unload', file]], ['launchctl', ['load', '-w', file]]], disable: [['launchctl', ['remove', LABEL]]], starts, firstMayFail: true }
  }
  const file = join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'systemd', 'user', 'session-pager.service')
  const quote = (a) => (/[\s"\\]/.test(a) ? `"${a.replace(/(["\\])/g, '\\$1')}"` : a)
  const content = `# ${MARK}: starts the PC bridge when you log in. Delete this file to stop that.
[Unit]
Description=Session Pager bridge

[Service]
ExecStart=${[node, cli, 'start', ...portArgs].map(quote).join(' ')}
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
`
  // restart, not enable --now: a unit another install started keeps running under enable --now.
  // The file (and the link enable made, removeAutostart) is gone before disable runs: stop by name.
  return { ...mine, kind: 'systemd-user', file, content, enable: [['systemctl', ['--user', 'daemon-reload']], ['systemctl', ['--user', 'enable', 'session-pager.service']], ['systemctl', ['--user', 'restart', 'session-pager.service']]],
    disable: [['systemctl', ['--user', 'stop', 'session-pager.service']], ['systemctl', ['--user', 'daemon-reload']]], starts: ` ${['start', ...portArgs].map(quote).join(' ')}\n` }
}

const unxml = (text) => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
// The words of a systemd ExecStart line, as quote() above writes them.
function words(line) {
  const all = []
  for (const m of line.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)) all.push(m[1] !== undefined ? m[1].replace(/\\(["\\])/g, '$1') : m[2])
  return all
}
// The program and its arguments a file of ours runs: [node, cli, 'start', ...].
function argsOf(plan, text) {
  if (plan.kind === 'startup-file') {
    const line = /^start "" \/min .*$/m.exec(text)?.[0]
    if (!line) return null
    // The line as the batch file reads it, quotes or not: %% is one % (winPath writes every % of a
    // path twice), %0 to %9 and %* are its arguments (none at sign-in), %name% is that variable
    // (%USERPROFILE% the home folder) or nothing, and a lone % is dropped. So a file an older
    // version wrote for a folder with % in its name reads back as the folder it starts (review 16).
    const vars = Object.entries(plan.vars ?? {})
    const value = (name) => (name.toLowerCase() === 'userprofile' ? plan.home : (vars.find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1] ?? ''))
    const read = line.replace(/%%|%[0-9*]|%([^%]+)%|%/g, (all, name) => (all === '%%' ? '%' : name === undefined ? '' : value(name)))
    const m = /^start "" \/min "([^"]*)" "([^"]*)" start --background(.*)$/.exec(read)
    if (!m) return null
    const rest = []
    for (const r of m[3].matchAll(/--port (\d+)|--state "([^"]*)"/g)) rest.push(...(r[1] ? ['--port', r[1]] : ['--state', r[2]]))
    return [m[1], m[2], 'start', '--background', ...rest]
  }
  if (plan.kind === 'launch-agent') {
    const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1]
    return array ? [...array.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => unxml(m[1])) : null
  }
  const line = /^ExecStart=(.*)$/m.exec(text)?.[1]
  return line ? words(line) : null
}
// What a file of ours starts: the program (cli), the port and the data folder. A file that names
// no folder starts the default one of the copy it runs: a development checkout's own, else the
// one in the home folder (bridge/config.mjs). null when the file cannot be read that way.
export function autostartTarget(plan) {
  let text
  try {
    text = readFileSync(plan.file, 'utf8')
  } catch {
    return null
  }
  if (!text.includes(MARK)) return null
  const args = argsOf(plan, text)
  if (!args || args.length < 3 || args[2] !== 'start') return null
  const cli = args[1]
  const at = (name) => {
    const i = args.indexOf(name, 3)
    return i > -1 ? args[i + 1] : undefined
  }
  const state = at('--state')
  const root = state ? null : workspaceRoot(dirname(cli))
  const dir = state ? resolve(state) : root ? join(root, '.state', 'session-pager') : join(plan.home, '.session-pager')
  return { cli, port: Number(at('--port') ?? 4177), dir }
}

// Why the file that is there could not be read (an error code), or null.
export function autostartUnreadable(plan) {
  if (!existsSync(plan.file)) return null
  try {
    readFileSync(plan.file, 'utf8')
    return null
  } catch (error) {
    return error?.code ?? String(error?.message ?? error)
  }
}

// 'on' when our file is there and starts this port and data folder, 'another' when ours starts
// another install, 'other' when a file of that name is not ours, 'unreadable' when one is there
// but cannot be read (it may be ours: it is neither taken out nor written over), else 'off'.
export function autostartState(plan) {
  if (!existsSync(plan.file)) return 'off'
  let text
  try {
    text = readFileSync(plan.file, 'utf8')
  } catch {
    return 'unreadable'
  }
  if (!text.includes(MARK)) return 'other'
  if (typeof plan.starts !== 'string') return 'on'
  // The port and the folder the file starts, compared as one folder however it is spelled.
  const target = plan.dir ? autostartTarget(plan) : null
  if (target) return target.port === plan.port && samePath(target.dir, plan.dir) ? 'on' : 'another'
  const fold = (t) => (plan.foldCase ? t.toLowerCase() : t)
  return fold(text).includes(fold(plan.starts)) ? 'on' : 'another'
}

export function writeAutostart(plan) {
  const state = autostartState(plan)
  if (state === 'other') throw new Error(`${plan.file} exists and is not Session Pager's`)
  if (state === 'unreadable') throw new Error(`${plan.file} exists and could not be read`)
  mkdirSync(dirname(plan.file), { recursive: true })
  writeFileSync(plan.file, plan.content)
}

// also: removes a file of ours that starts another install too (one whose hooks uninstall has
// just taken out).
export function removeAutostart(plan, { also = false } = {}) {
  const state = autostartState(plan)
  if (state !== 'on' && !(also && state === 'another')) return false
  removeFile(plan.file)
  if (existsSync(plan.file)) throw new Error('still there')
  // The link `systemctl --user enable` made would point at nothing.
  if (plan.kind === 'systemd-user') {
    const link = join(dirname(plan.file), 'default.target.wants', 'session-pager.service')
    try {
      if (lstatSync(link).isSymbolicLink()) unlinkSync(link)
    } catch {}
  }
  return true
}
