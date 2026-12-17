// Claude Code event hook (bridge/install.mjs adds it as an *async* hook: Claude Code does not
// wait for it). It passes the hook input to the Session Pager bridge on this PC.
//   node event-hook.mjs [--state <dir>] http://127.0.0.1:4177/hook
//
// The input goes only to a bridge that first proves it is the bridge of this data folder
// (bridge/config.mjs, askBridge): a program that opened the port while the bridge was off
// (another account on the same PC, say) gets nothing of the session. The hook prints nothing,
// can approve or block nothing, and always exits 0. With no bridge on its port it may start one
// again in the background, when autostart is on and the user did not stop it (bridge/revive.mjs).
import { AT_HEADER, askBridge, bridgeUrl, hookStart, stateFromArgs } from './config.mjs'
import { reviveIfDown } from './revive.mjs'

const WAIT_MS = 4000 // under the hook's own timeout (5 s, bridge/install.mjs)

const args = process.argv.slice(2)
const url = bridgeUrl(args, 'http://127.0.0.1:4177/hook')
const dir = stateFromArgs(args)
const state = args.includes('--state') ? dir : null
const done = () => process.exit(0)
setTimeout(done, WAIT_MS)

let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => (input += chunk))
process.stdin.on('error', done)
process.stdin.on('end', async () => {
  // Only this PC: the address is fixed to loopback whatever the argument says.
  // With when this hook started: the bridge orders the events by it (they can arrive out of order).
  const port = Number(url.port || 4177)
  const answer = await askBridge({ port, path: '/hook', input, dir, timeout: WAIT_MS - 500, headers: { [AT_HEADER]: hookStart() } })
  if (answer === null) await reviveIfDown({ port, dir, state }).catch(() => {})
  done()
})
