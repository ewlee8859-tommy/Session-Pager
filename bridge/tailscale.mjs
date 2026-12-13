// Tailscale on this PC: where its command is, whether it is signed in, and the Serve mapping
// that lets the user's own phone reach the bridge.
//
// Only Tailscale Serve is ever used: it is reachable from the user's own tailnet only and adds
// the caller's login to every request. Funnel (the public internet) is never switched on here,
// and a port that has Funnel on is refused.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { posix, win32 } from 'node:path'

// HTTPS ports Serve may listen on for the bridge, in order of preference.
export const SERVE_PORTS = [443, 8443, 10000]

export function tailscaleCandidates(platform = process.platform, env = process.env) {
  if (platform === 'win32') {
    return [`${env.ProgramFiles ?? 'C:\\Program Files'}\\Tailscale\\tailscale.exe`, 'C:\\Program Files\\Tailscale\\tailscale.exe']
  }
  if (platform === 'darwin') {
    return ['/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']
  }
  return ['/usr/bin/tailscale', '/usr/local/bin/tailscale', '/usr/sbin/tailscale']
}

// Where a command is, looking only in the absolute folders of PATH. A bare name is never
// handed to the system: Windows would look first in the folder the user happens to be in,
// and a downloaded folder may hold a program of that name.
export function onPath(names, platform = process.platform, env = process.env, exists = existsSync) {
  const paths = platform === 'win32' ? win32 : posix
  const folders = String(env.PATH ?? env.Path ?? '').split(paths.delimiter).filter((folder) => paths.isAbsolute(folder))
  for (const folder of folders) {
    for (const name of names) if (exists(paths.join(folder, name))) return paths.join(folder, name)
  }
  return null
}

// The first candidate that exists, else the one in PATH, else null (not installed).
export function findTailscale(platform = process.platform, env = process.env, exists = existsSync) {
  if (env.SESSION_PAGER_TAILSCALE) return env.SESSION_PAGER_TAILSCALE
  return tailscaleCandidates(platform, env).find((path) => exists(path)) ?? onPath([platform === 'win32' ? 'tailscale.exe' : 'tailscale'], platform, env, exists)
}

// Runs one tailscale command without a shell. Never rejects. onText gets what it prints as it
// comes (a link to open, while the command waits); signal ends it early.
export function runTailscale(args, { command = findTailscale(), timeout = 8000, signal, onText } = {}) {
  return new Promise((ok) => {
    if (!command) return ok({ ok: false, missing: true, stdout: '', stderr: '' })
    const child = execFile(command, args, { windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024, ...(signal ? { signal } : {}) }, (error, stdout, stderr) => {
      if (error?.code === 'ENOENT') return ok({ ok: false, missing: true, stdout: '', stderr: '' })
      ok({ ok: !error, missing: false, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
    if (onText) for (const stream of [child.stdout, child.stderr]) stream?.on('data', (part) => onText(String(part)))
  })
}

const parse = (text) => {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

// What `tailscale status --json` says about this PC. No login name leaves this function.
export function readStatus(status) {
  const dns = typeof status?.Self?.DNSName === 'string' ? status.Self.DNSName.replace(/\.$/, '').toLowerCase() : ''
  const phones = Object.values(status?.Peer ?? {}).filter((peer) => ['iOS', 'android'].includes(peer?.OS))
  return {
    running: status?.BackendState === 'Running',
    dns: /^[a-z0-9-]+(\.[a-z0-9-]+)*\.ts\.net$/.test(dns) ? dns : null,
    https: Array.isArray(status?.CertDomains) && status.CertDomains.length > 0,
    phones: phones.length,
    phonesOnline: phones.filter((peer) => peer.Online).length,
  }
}

export async function tailnet(options) {
  const run = await runTailscale(['status', '--json'], options)
  if (run.missing) return { installed: false, running: false, dns: null, https: false, phones: 0, phonesOnline: 0 }
  return { installed: true, ...readStatus(run.ok ? parse(run.stdout) : null) }
}

// The owner's tailnet login, for the bridge's owner check. Compared in memory only.
export async function tailnetLogin(options) {
  const run = await runTailscale(['status', '--json'], { timeout: 5000, ...options })
  const status = run.ok ? parse(run.stdout) : null
  const login = status?.User?.[status?.Self?.UserID]?.LoginName
  return typeof login === 'string' && login.includes('@') ? login.toLowerCase() : null
}

// Every HTTPS mapping in `tailscale serve status --json`: [{ port, path, target, funnel }].
export function serveMappings(config) {
  const found = []
  const read = (part) => {
    for (const [hostPort, web] of Object.entries(part?.Web ?? {})) {
      const port = Number(String(hostPort).split(':').pop())
      if (!Number.isInteger(port)) continue
      const funnel = part?.AllowFunnel?.[hostPort] === true || config?.AllowFunnel?.[hostPort] === true
      for (const [path, handler] of Object.entries(web?.Handlers ?? {})) {
        found.push({ port, path, target: String(handler?.Proxy ?? handler?.Path ?? handler?.Text ?? ''), funnel })
      }
    }
  }
  read(config)
  for (const part of Object.values(config?.Foreground ?? {})) read(part)
  return found
}

const targetsBridge = (target, bridgePort) => new RegExp(`^(https?://)?(127\\.0\\.0\\.1|localhost):${bridgePort}/?$`).test(target)

// Where Serve already sends the bridge, and where it could if it does not yet.
//   current: the HTTPS port whose "/" goes to the bridge (null when none)
//   free:    the first preferred port nothing else uses (null when all three are taken)
//   funnel:  true when the current port is also open to the internet (must be fixed by the user)
export function servePlan(config, bridgePort) {
  const mappings = serveMappings(config)
  const mine = mappings.find((m) => m.path === '/' && targetsBridge(m.target, bridgePort))
  const used = new Set(mappings.map((m) => m.port))
  for (const port of Object.keys(config?.TCP ?? {})) used.add(Number(port))
  return { current: mine?.port ?? null, funnel: mine?.funnel === true, free: SERVE_PORTS.find((port) => !used.has(port)) ?? null }
}

export async function serveConfig(options) {
  const run = await runTailscale(['serve', 'status', '--json'], options)
  return run.ok ? parse(run.stdout) ?? {} : null
}

export const serveOnArgs = (httpsPort, bridgePort) => ['serve', '--bg', `--https=${httpsPort}`, `http://127.0.0.1:${bridgePort}`]
export const serveOffArgs = (httpsPort) => ['serve', `--https=${httpsPort}`, 'off']

// What the user types on the phone: the PC's tailnet name, with the port when it is not 443.
export const phoneAddress = (dns, httpsPort) => (httpsPort === 443 ? dns : `${dns}:${httpsPort}`)
