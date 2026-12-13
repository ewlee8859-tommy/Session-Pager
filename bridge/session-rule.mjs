// Claude Code SessionStart hook for turn-end answers: tells a session (new, resumed or
// compacted) what a "Session Pager:" line from the Stop hook is, so it takes the line as the
// user's answer and says so on the PC. Without it a session may weigh the line at length
// first (once measured at 60 s).
//   node session-rule.mjs [--state <dir>] session-pager-session-rule
// It prints fixed text and exits: it calls nothing, and reads only the bridge's own settings
// file for the language chosen on the phone (the PC's language until a phone has chosen).
import { pathToFileURL } from 'node:url'
import { createSettings, stateFromArgs } from './config.mjs'
import { SESSION_RULE } from './i18n.mjs'

export const RULE = SESSION_RULE.ko
export const rule = (lang) => SESSION_RULE[lang === 'en' ? 'en' : 'ko']

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const dir = stateFromArgs(process.argv.slice(2))
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: rule(createSettings(dir).get().lang) } }))
}
