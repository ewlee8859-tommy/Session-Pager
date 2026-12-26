// Claude Code Stop hook for turn-end answers. It runs in the background after a turn has ended
// (`asyncRewake`, bridge/install.mjs): the turn ends on the PC exactly as without it.
//   node stop-hook.mjs [--state <dir>] http://127.0.0.1:4177/stop-wait
//
// It asks the Session Pager bridge on this PC whether the turn ended with a question and waits
// for the owner's pick on the glasses. Only then does it write that one line to stderr and exit
// with code 2, which wakes the idle session with the line as hook feedback. In every other case
// it exits 0 and nothing happens: bridge not running, no question, answered on the PC first,
// glasses approval off, an error, a timeout. It never answers by itself.
// The answer counts only with the bridge's proof (bridge/config.mjs, askBridge): what another
// program on the port says wakes nothing.
// A bridge that goes away while it holds the turn (a restart, an update, a crash) is waited for and
// asked again (waitForLine): the new one holds the turn again only if the session has not gone on
// since (bridge/server.mjs, heldAgain).
// The same hook runs when Claude Code opens a session again (SessionStart, matcher 'resume'): the one
// of its last turn went with the process that ran it, and this one waits for the glasses in its place.
import { pathToFileURL } from 'node:url'
import { AGAIN_HEADER, AT_HEADER, TURN_END_HOOK_S, askBridge, bridgeUrl, hookStart, stateFromArgs } from './config.mjs'
import { MAX_LINE } from './i18n.mjs'
import { readRevive, reviveIfDown } from './revive.mjs'

const WAIT_MS = TURN_END_HOOK_S * 1000 - 10_000 // just under the hook's own timeout (bridge/install.mjs)
const MARK = 'Session Pager:' // every answer line starts with it (bridge/turn-ask.mjs)
// How long a bridge that went away is waited for, from when it went, and how often it is looked for
// (plus up to REJOIN_JITTER_MS at random, so the hooks a restart woke together do not all ask at once).
export const REJOIN_MS = 5 * 60_000
export const REJOIN_EVERY_MS = 2000
export const REJOIN_JITTER_MS = 1000
// The first answer of the bridge (its proof) is waited for this long: a program that takes the port
// and never answers does not keep the hook for its seven days (bridge/config.mjs, askBridge).
export const HEALTH_MS = 5000
// What reviveIfDown says when a bridge is on its way back (bridge/revive.mjs).
const COMING = ['started', 'recent', 'running']

// The line to wake the session with, or null. The bridge builds every line within MAX_LINE, and
// gives none to a session that this would not pass on (bridge/server.mjs).
export function answerLine(answer) {
  const text = answer?.text
  return typeof text === 'string' && text.startsWith(MARK) && text.length <= MAX_LINE && !/[\r\n]/.test(text) ? text : null
}

// The whole wait of one turn's hook. Resolves with the line to wake the session with, or null.
//   ask(again)  one ask of the bridge: askBridge's { state, body } (bridge/config.mjs). again: not
//               the first ask (the bridge then checks that the session has not gone on).
//   revive()    reviveIfDown: whether the bridge is being started again ('started', 'recent',
//               'running') or not ('stopped', 'no-autostart', 'not-windows'…).
//   stopped()   the user stopped the bridge on purpose (`session-pager stop`, Ctrl+C: revive.json).
//   sleep, now  time; until: when the hook's own time is up. jitter(): ms added to each wait.
// The bridge's answer ends it: the pick, or nothing (no question, answered on the PC, approval off,
// the session went on…). A bridge that went away while it held the turn (the connection broke, or it
// answered { again: true } as it stopped) is looked for every everyMs + jitter(), up to rejoinMs from
// when it went and never past `until`, then asked again with the same input. Cut off before the turn
// reached it ('gone': a bridge stopping as it was asked, or a program that cuts every connection):
// asked again the same way, from then, unless that happens twice running. No bridge at the first
// ask: waited for only when it is being started again; else nothing, as before. Stopped on purpose:
// nothing, at once. Something on the port that gives no proof: nothing at the first ask (another
// program), waited through after that (a new bridge whose token this hook read too early).
export async function waitForLine({ ask, revive, stopped, sleep, now, until, rejoinMs = REJOIN_MS, everyMs = REJOIN_EVERY_MS, jitter = () => 0 }) {
  let away = null // when the bridge went away; null at the first ask
  let cut = false // the last ask was cut off before the turn reached the bridge
  for (let again = false; ; again = true) {
    const { state, body } = await ask(again)
    let reply = null
    try {
      reply = state === 'answer' ? JSON.parse(body) : null
    } catch {}
    const told = reply?.again === true // the bridge is stopping: ask the next one
    if (state === 'answer' && !told) return answerLine(reply)
    if (state === 'none' || (state === 'gone' && cut)) return null
    cut = state === 'gone'
    if (told || state === 'lost') away = now() // it held the turn until now
    else if (cut) away ??= now()
    else if (away === null) {
      if (state !== 'refused' || !COMING.includes(await revive())) return null
      away = now()
    } else if (state === 'refused') await revive()
    const wait = everyMs + jitter()
    if (stopped() || now() + wait - away > rejoinMs || now() + wait > until) return null
    await sleep(wait)
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2)
  const url = bridgeUrl(args, 'http://127.0.0.1:4177/stop-wait')
  const dir = stateFromArgs(args)
  const state = args.includes('--state') ? dir : null
  const port = Number(url.port || 4177)
  const done = () => process.exit(0)
  const until = Date.now() + WAIT_MS
  setTimeout(done, WAIT_MS)

  let input = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => (input += chunk))
  process.stdin.on('error', done)
  process.stdin.on('end', async () => {
    // Only this PC: the address is fixed to loopback whatever the argument says. Every ask says
    // when this hook started, an ask after a restart too: the bridge orders the turn by it.
    const at = hookStart()
    const line = await waitForLine({
      ask: (again) => askBridge({ port, path: '/stop-wait', input, dir, detail: true, healthTimeout: HEALTH_MS, headers: { [AT_HEADER]: at, ...(again ? { [AGAIN_HEADER]: '1' } : {}) } }),
      revive: () => reviveIfDown({ port, dir, state }).catch(() => 'failed'),
      stopped: () => readRevive(dir).stopped,
      sleep: (ms) => new Promise((ok) => setTimeout(ok, ms)),
      now: Date.now,
      until,
      jitter: () => Math.random() * REJOIN_JITTER_MS,
    })
    if (!line) return done()
    process.stderr.write(line, () => process.exit(2))
  })
}
