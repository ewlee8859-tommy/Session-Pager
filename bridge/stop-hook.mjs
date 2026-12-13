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
import { pathToFileURL } from 'node:url'
import { AT_HEADER, askBridge, bridgeUrl, hookStart, stateFromArgs } from './config.mjs'
import { MAX_LINE } from './i18n.mjs'

const WAIT_MS = 1_790_000 // just under the hook's own timeout (1800 s, bridge/install.mjs)
const MARK = 'Session Pager:' // every answer line starts with it (bridge/turn-ask.mjs)

// The line to wake the session with, or null. The bridge builds every line within MAX_LINE, and
// gives none to a session that this would not pass on (bridge/server.mjs).
export function answerLine(answer) {
  const text = answer?.text
  return typeof text === 'string' && text.startsWith(MARK) && text.length <= MAX_LINE && !/[\r\n]/.test(text) ? text : null
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2)
  const url = bridgeUrl(args, 'http://127.0.0.1:4177/stop-wait')
  const dir = stateFromArgs(args)
  const done = () => process.exit(0)
  setTimeout(done, WAIT_MS)

  let input = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => (input += chunk))
  process.stdin.on('error', done)
  process.stdin.on('end', async () => {
    // Only this PC: the address is fixed to loopback whatever the argument says.
    const body = await askBridge({ port: url.port || 4177, path: '/stop-wait', input, dir, headers: { [AT_HEADER]: hookStart() } })
    let line = null
    try {
      line = body ? answerLine(JSON.parse(body)) : null
    } catch {}
    if (!line) return done()
    process.stderr.write(line, () => process.exit(2))
  })
}
