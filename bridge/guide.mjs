// The Tailscale part of `session-pager setup` for a person at the terminal: offers the official
// installer, opens the sign-in and the page that allows Serve, shows a QR code for the phone, and
// waits for each until it is done (Enter skips the wait). Without a terminal none of this runs.
//
// Nothing of Tailscale is bundled here. On Windows its own installer comes through winget, the
// package manager of Windows, run in this window so that its questions reach the user; elsewhere
// Tailscale's own page or command is shown. Only pages of tailscale.com are ever opened.
import { spawn } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { win32 } from 'node:path'
import { onPath } from './tailscale.mjs'

export const DOWNLOAD_PAGE = 'https://tailscale.com/download'
export const DNS_PAGE = 'https://login.tailscale.com/admin/dns'

// lstat, as winget.exe is an app alias: existsSync follows it to nowhere and says no.
const isThere = (path) => {
  try {
    return Boolean(lstatSync(path))
  } catch {
    return false
  }
}

// How Tailscale gets onto this PC: { kind: 'winget', file, args } | { kind: 'page' } |
// { kind: 'commands', lines } (Linux, where the installer needs root: the user runs it).
export function installPlan(platform = process.platform, env = process.env, exists = isThere) {
  if (platform === 'win32') {
    const alias = env.LOCALAPPDATA ? win32.join(env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'winget.exe') : null
    const file = alias && exists(alias) ? alias : onPath(['winget.exe'], platform, env, exists)
    // No --accept-... here: if a licence has to be agreed to, winget asks the user.
    return file ? { kind: 'winget', file, args: ['install', '--id', 'Tailscale.Tailscale', '--exact', '--source', 'winget'] } : { kind: 'page' }
  }
  if (platform === 'darwin') return { kind: 'page' }
  return { kind: 'commands', lines: ['curl -fsSL https://tailscale.com/install.sh | sh', 'sudo tailscale up --operator=$USER'] }
}

// Runs the installer in this window. true = it said it went well.
export function runInstaller(plan) {
  return new Promise((ok) => {
    const child = spawn(plan.file, plan.args, { stdio: 'inherit' })
    child.on('error', () => ok(false))
    child.on('exit', (code) => ok(code === 0))
  })
}

// The command that shows a page in the user's browser, without a shell; null = none here.
export function openCommand(url, platform = process.platform, env = process.env, exists = isThere) {
  let page = null
  try {
    page = new URL(url)
  } catch {}
  if (page?.protocol !== 'https:' || !['tailscale.com', 'login.tailscale.com'].includes(page.host)) return null
  if (platform === 'win32') return [win32.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'rundll32.exe'), ['url.dll,FileProtocolHandler', page.href]]
  if (platform === 'darwin') return ['/usr/bin/open', [page.href]]
  const opener = onPath(['xdg-open'], platform, env, exists)
  return opener ? [opener, [page.href]] : null
}

const launch = (command) => {
  if (!command) return
  const child = spawn(command[0], command[1], { detached: true, stdio: 'ignore', windowsHide: true })
  child.on('error', () => {}) // the address is on the screen too
  child.unref()
}
export const openPage = (url) => launch(openCommand(url))
// The Tailscale app of macOS signs in by itself (and asks for the VPN permission).
export const openMacApp = () => launch(['/usr/bin/open', ['-a', 'Tailscale']])

// The link tailscale prints when something has to be done in the browser. Only a whole one: the
// text comes in parts, so it counts once something follows it.
export const tailscaleLink = (text) => /(https:\/\/login\.tailscale\.com\/[^\s"'<>]+)\s/.exec(text)?.[1] ?? null

// https://tailscale.com/download as a QR code (version 2, level L), fixed, so that no QR code
// maker is needed here; a test reads it back.
export const PHONE_QR = [
  '#######.##.#.#....#######',
  '#.....#...####..#.#.....#',
  '#.###.#.#.#..#....#.###.#',
  '#.###.#.##..####..#.###.#',
  '#.###.#.##..#.###.#.###.#',
  '#.....#..#..#...#.#.....#',
  '#######.#.#.#.#.#.#######',
  '.........#..#...#........',
  '####..#.#..#..####..###.#',
  '##.#...#.#.#.#..#..#...#.',
  '.#....#.#..#.#..##..#....',
  '#....#..#...###.##...##..',
  '.#.#.##..#.#####.####.###',
  '.#.##...###.#########...#',
  '.##...#.#....##...#.#.##.',
  '#..###.###.#..#..####...#',
  '.....###..#..##.#########',
  '........#####...#...#.#.#',
  '#######..#...##.#.#.#.###',
  '#.....#.....#..##...#..##',
  '#.###.#..##.#.#.######.##',
  '#.###.#.##.#....###.#####',
  '#.###.#.#####....##.#.##.',
  '#.....#.######.#.##.#.#..',
  '#######.##.####...#######',
]

// The code as terminal lines, with its light border. Every cell is the same half block with both
// colours given: it reads the same on a light or dark theme, and where these characters are drawn
// two columns wide (Korean consoles) the picture only gets wider, evenly.
export function qrLines(rows = PHONE_QR, border = 2) {
  const size = rows.length + border * 2
  const dark = (y, x) => rows[y - border]?.[x - border] === '#'
  const lines = []
  for (let y = 0; y < size; y += 2) {
    let line = ''
    for (let x = 0; x < size; x += 1) line += `\x1b[${dark(y + 1, x) ? 30 : 97};${dark(y, x) ? 40 : 107}m▄`
    lines.push(`  ${line}\x1b[0m`)
  }
  return lines
}

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms))

// Looks every two seconds until `check` finds something; null when the user presses Enter first.
export async function waitFor(ctx, check) {
  const key = ctx.io.enter?.()
  let skipped = !key // nobody to press it: one look is all
  key?.pressed.then(() => {
    skipped = true
  })
  try {
    for (;;) {
      const found = await check()
      if (found || skipped) return found || null
      await Promise.race([sleep(ctx.deps.pollMs), key.pressed])
    }
  } finally {
    key?.close()
  }
}

// Shows and opens the first link a tailscale command prints.
function onLink(ctx, say, then = () => {}) {
  let text = ''
  let link = null
  return (part) => {
    if (link) return
    text += part
    link = tailscaleLink(text)
    if (!link) return
    ctx.out(say(link))
    ctx.out(ctx.t.guideWait)
    ctx.deps.openPage(link)
    then()
  }
}

// `tailscale serve`, which on its first use in a tailnet prints a link and goes on by itself once
// the user has allowed it there. Enter gives up.
export async function runServe(ctx, args) {
  const stop = new AbortController()
  let key = null
  try {
    return await ctx.deps.runTailscale(args, {
      timeout: 15 * 60_000,
      signal: stop.signal,
      onText: onLink(ctx, ctx.t.guideServeLink, () => {
        key = ctx.io.enter?.()
        key?.pressed.then(() => stop.abort())
      }),
    })
  } finally {
    key?.close()
  }
}

async function install(ctx, net, ask) {
  const plan = ctx.deps.installPlan()
  if (plan.kind === 'commands') {
    ctx.out(ctx.t.guideInstallShell)
    for (const line of plan.lines) ctx.out(`  ${line}`)
  } else {
    if (!(await ask(plan.kind === 'winget' ? ctx.t.guideInstallAsk(`winget ${plan.args.join(' ')}`) : ctx.t.guideInstallPageAsk(DOWNLOAD_PAGE)))) return net
    if (plan.kind === 'winget') {
      await ctx.deps.runInstaller(plan)
      const now = await ctx.deps.tailnet()
      if (now.installed) return now
      ctx.out(ctx.t.guideInstallFailed(DOWNLOAD_PAGE))
    }
    ctx.deps.openPage(DOWNLOAD_PAGE)
  }
  ctx.out(ctx.t.guideWait)
  return (await waitFor(ctx, async () => {
    const now = await ctx.deps.tailnet()
    return now.installed ? now : null
  })) ?? net
}

async function signIn(ctx, net, ask) {
  const { platform } = ctx.deps
  if (!(await ask(ctx.t.guideSignInAsk))) return net
  const stop = new AbortController()
  if (platform === 'win32') {
    let linked = false
    ctx.deps.runTailscale(['up'], { timeout: 15 * 60_000, signal: stop.signal, onText: onLink(ctx, ctx.t.guideSignInLink, () => {
      linked = true
    }) }).then((run) => {
      if (!run.ok && !linked && !stop.signal.aborted) ctx.out(ctx.t.guideSignInTray)
    })
  } else {
    if (platform === 'darwin') ctx.deps.openMacApp()
    ctx.out(platform === 'darwin' ? ctx.t.guideSignInMac : ctx.t.guideSignInShell)
    ctx.out(ctx.t.guideWait)
  }
  const now = await waitFor(ctx, async () => {
    const seen = await ctx.deps.tailnet()
    return seen.running && seen.dns ? seen : null
  })
  stop.abort()
  return now ?? net
}

// Takes a PC from "no Tailscale" to "signed in", as far as the user goes along. Returns the last look.
export async function guideTailscale(ctx, first, ask) {
  let net = first
  if (!net.installed) {
    net = await install(ctx, net, ask)
    if (!net.installed) return net
    ctx.out(ctx.t.guideInstalled)
  }
  return net.running && net.dns ? net : signIn(ctx, net, ask)
}

// The certificates the phone needs. Allowing Serve turns them on as well; this is for a tailnet
// where they are still off after that.
export async function guideHttps(ctx) {
  if ((await ctx.deps.tailnet()).https) return
  ctx.out(ctx.t.guideHttps(DNS_PAGE))
  ctx.out(ctx.t.guideWait)
  ctx.deps.openPage(DNS_PAGE)
  if (!(await waitFor(ctx, async () => (await ctx.deps.tailnet()).https))) ctx.out(ctx.t.tsNoHttps)
}

export async function guidePhone(ctx) {
  ctx.out(ctx.t.guidePhone)
  for (const line of qrLines()) ctx.out(line)
  ctx.out(`  ${DOWNLOAD_PAGE}`)
  ctx.out(ctx.t.guideWait)
  const found = await waitFor(ctx, async () => (await ctx.deps.tailnet()).phones > 0)
  ctx.out(found ? ctx.t.guidePhoneFound : ctx.t.phones(0, 0))
}
