// Claude Code PermissionRequest hook (phase 3): asks the Session Pager bridge on this PC and
// waits for a tap on the glasses.   node permission-hook.mjs [--state <dir>] http://127.0.0.1:4177/permission
//
// It prints a decision only when the bridge returns one (the owner tapped 승인 or 거절, or
// picked an answer, on the glasses). In every other case it prints nothing and exits 0, which
// is "no decision": Claude Code's own permission dialog decides, exactly as without this hook.
// That covers: bridge not running, glasses not connected, a command the glasses may not
// approve, an error, a timeout. It never allows anything by itself.
//
// The answer counts only with the bridge's proof (bridge/config.mjs, askBridge): a program that
// opened the port while the bridge was off cannot read the local token in the data folder, so
// whatever it says is ignored. Even then the hook does not pass the bridge's text on: it writes
// the decision itself, from the request it was given. Allow is a plain allow; deny carries the
// hook's own message; only a question (AskUserQuestion) gets its answers, and only answers that
// are one of that question's own choices. Nothing else (other input, permission rules, mode
// changes) is ever printed.
import { pathToFileURL } from 'node:url'
import { AT_HEADER, askBridge, bridgeUrl, createSettings, hookStart, stateFromArgs } from './config.mjs'
import { lines } from './i18n.mjs'

const WAIT_MS = 295_000 // just under the hook's own timeout (300 s, bridge/install.mjs)

const output = (decision) => ({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } })
const labelOf = (option) => (typeof option === 'string' ? option : option?.label)

// The answers to the request's own questions: each key one of its question texts, each value
// one of that question's choices, every question answered once. Anything else: null.
export function checkedAnswers(toolInput, answers) {
  const questions = Array.isArray(toolInput?.questions) ? toolInput.questions : []
  if (!questions.length || !answers || typeof answers !== 'object' || Array.isArray(answers)) return null
  const out = {}
  for (const question of questions) {
    const text = question?.question
    if (typeof text !== 'string' || !Object.hasOwn(answers, text)) return null
    const labels = (Array.isArray(question.options) ? question.options : []).map(labelOf).filter((label) => typeof label === 'string')
    if (typeof answers[text] !== 'string' || !labels.includes(answers[text])) return null
    out[text] = answers[text]
  }
  return Object.keys(answers).length === Object.keys(out).length ? out : null
}

// What the hook prints for the bridge's answer to `input` (the hook input), or null for no
// decision. lang: the language of the deny message the session reads.
export function decisionFor(input, answer, lang) {
  const decision = answer?.hookSpecificOutput?.decision
  if (decision?.behavior === 'deny') return output({ behavior: 'deny', message: lines(lang).deny })
  if (decision?.behavior !== 'allow') return null
  if (input?.tool_name !== 'AskUserQuestion') return output({ behavior: 'allow' })
  const toolInput = input.tool_input
  const answers = checkedAnswers(toolInput, decision.updatedInput?.answers)
  return answers ? output({ behavior: 'allow', updatedInput: { ...structuredClone(toolInput), answers } }) : null
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2)
  const url = bridgeUrl(args, 'http://127.0.0.1:4177/permission')
  const dir = stateFromArgs(args)
  const done = () => process.exit(0)
  setTimeout(done, WAIT_MS)

  let input = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', (chunk) => (input += chunk))
  process.stdin.on('error', done)
  process.stdin.on('end', async () => {
    // Only this PC: the address is fixed to loopback whatever the argument says.
    const body = await askBridge({ port: url.port || 4177, path: '/permission', input, dir, headers: { [AT_HEADER]: hookStart() } })
    if (!body) return done()
    let printed = null
    try {
      printed = decisionFor(JSON.parse(input), JSON.parse(body), createSettings(dir).get().lang)
    } catch {}
    if (!printed) return done()
    process.stdout.write(JSON.stringify(printed), done)
  })
}
