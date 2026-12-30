// What a session may do after words spoken to the glasses ('말로 하기'), until the user types in it.
//
// The guard (guard-hook.mjs) holds a session after a pick, a phrase or spoken words by the rules for
// what the glasses may approve (rules.mjs). Those rules go by words anywhere in a command, on purpose.
// Spoken words are the user's own sentence, read on the glasses and sent by a pick of its own, and the
// owner asked for more room after them (2026-12-30: "말로하는건 잘 동작하게해줘"). Of 60 calls the guard
// had held on the owner's PC by then, one was a push and three deleted something; most read a file under
// .claude, wrote a file outside the project or only had a word like 'release' in them.
//
// So after spoken words, and only then:
//   - Edit and Write go on outside the project, but not to settings, hooks, keys, shell profiles, the
//     system's folders or this program's own;
//   - a word like 'release' or 'login' counts where a command runs it, not where one reads or writes it;
//   - naming a folder under .claude is no reason; settings and hooks may be read, not changed;
//   - what the user allowed with the words (a push, a merge: `allow`) goes on for that turn.
// Everything else is held as before. This only ever lets go what rules.mjs held: it adds no rule there.
import { isAbsolute, resolve } from 'node:path'
import { commandForms, DEPLOY_WORD, PHONE_ONLY_COMMANDS } from './rules.mjs'

// --- The acts words can allow -----------------------------------------------------------------
export const WORD_ACTS = ['merge', 'push']
const ACT_WORDS = {
  merge: /병합|머지(?!않)|\bmerg(?:e|es|ed|ing)\b/i,
  push: /(?:푸시|푸쉬)(?!\s*알림)|\bpush(?:es|ed|ing)?\b(?!\s+notif)/i,
}
// The acts the words name, for the row that allows them. "푸시는 하지 말고" names one too: so the row is
// only offered, never picked for the user.
export const namedActs = (text) => WORD_ACTS.filter((act) => ACT_WORDS[act].test(String(text ?? '')))

// --- Reading a command ------------------------------------------------------------------------
// A command as pipelines, each a list of the parts it pipes along (split at ; & | and line ends outside
// quotes), or null when a quote stays open.
function pipelinesOf(command) {
  const lines = [[]]
  let part = ''
  const end = (piped) => {
    if (part.trim()) lines.at(-1).push(part.trim())
    part = ''
    if (!piped) lines.push([])
  }
  let quote = null
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i]
    if (quote) {
      part += c
      if (c === '\\' && quote === '"' && i + 1 < command.length) part += command[(i += 1)]
      else if (c === quote) quote = null
    } else if (c === '"' || c === "'") {
      quote = c
      part += c
    } else if (c === '\\' && i + 1 < command.length && command[i + 1] !== '\n') part += c + command[(i += 1)]
    else if (c === '&' && (command[i - 1] === '>' || command[i + 1] === '>')) part += c // 2>&1, &>
    else if (c === '|' && command[i + 1] === '|') {
      end(false)
      i += 1
    } else if (c === '|') {
      end(true)
      if (command[i + 1] === '&') i += 1 // |&
    } else if (c === ';' || c === '&' || c === '\n' || c === '\r') end(false)
    else part += c
  }
  if (quote) return null
  end(false)
  return lines.filter((line) => line.length)
}
export const partsOf = (command) => pipelinesOf(command)?.flat() ?? null
// Its words, quotes taken off: { text, quoted } (quoted: it held a space, so it is a text, not a name).
function wordsOf(part) {
  const out = []
  for (const [raw] of part.matchAll(/(?:"(?:[^"\\]|\\.)*"|'[^']*'|\\.|[^\s"'\\])+/g)) {
    const text = raw.replace(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g, (_, a, b) => a ?? b)
    out.push({ text, quoted: /["']/.test(raw) && /\s/.test(text) })
  }
  // What only leads in the command that runs: a subshell, a loop's words, a variable set for it.
  while (out.length && /^(?:[({!]+|then|do|else|elif|if|while|until|time|command|exec|nohup)$/.test(out[0].text)) out.shift()
  if (out.length) out[0] = { ...out[0], text: out[0].text.replace(/^[({]+/, '') }
  const set = []
  while (out.length && /^\w+=/.test(out[0].text)) set.push(out.shift().text)
  return { words: out, set }
}
const programOf = (word) => String(word ?? '').split(/[\\/]/).at(-1).replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase()
// Something in it runs first and becomes part of the command: what is run cannot be told from the words.
const RUNS_INSIDE = /\$\(|`|[<>]\(/
const runsInside = (part) => RUNS_INSIDE.test(part.replace(/'[^']*'/g, "''"))
// A PowerShell block ({ … } outside quotes; ${NAME} is a variable).
const hasBlock = (part) => /(?<!\$)\{/.test(part.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""'))

// A part that only reads: a program that reads, writing into no file.
const READERS = new Set(['cat', 'type', 'head', 'tail', 'ls', 'dir', 'tree', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'findstr', 'diff', 'cmp', 'stat', 'file', 'du', 'df', 'date', 'pwd', 'which', 'where',
  'basename', 'dirname', 'realpath', 'readlink', 'cut', 'uniq', 'tr', 'nl', 'tac', 'rev', 'md5sum', 'sha1sum', 'sha256sum', 'jq', 'test', '[', 'echo', 'printf', 'true', 'false', 'sleep', 'cd', 'sort', 'find', 'sed',
  'get-content', 'gc', 'get-childitem', 'gci', 'select-string', 'sls', 'measure-object', 'select-object', 'where-object', 'sort-object', 'get-item', 'test-path', 'resolve-path', 'compare-object', 'get-filehash',
  'format-table', 'format-list', 'write-output', 'write-host', 'set-location'])
// What makes one of them write or run something after all.
const NOT_READING = { sort: /^(-o|--output|--compress-program)/, find: /^-(exec|execdir|ok|okdir|delete|fprint\w*|fls)$/, rg: /^--pre\b/, 'where-object': /./ }
const GIT_READS = new Set(['diff', 'log', 'show', 'status', 'blame', 'ls-files', 'ls-tree', 'grep', 'rev-parse', 'rev-list', 'shortlog', 'cat-file', 'describe'])
// git -c: what may be set for one command. Others name programs to run (core.pager, core.sshCommand, an alias).
const GIT_SET = /^(user\.(name|email)|color\.\w+|core\.(quotepath|autocrlf|longpaths|safecrlf)|commit\.gpgsign|log\.\w+|init\.defaultbranch|advice\.\w+)=/i
const gitSets = (words) => words.some((w, i) => (words[i - 1]?.text === '-c' && !GIT_SET.test(w.text)) || /^--(config-env|exec-path)/.test(w.text))
function gitVerb(words) {
  for (let i = 1; i < words.length; i += 1) {
    const { text } = words[i]
    if (text === '-C' || text === '-c' || /^--(git-dir|work-tree|namespace)$/.test(text)) i += 1
    else if (!text.startsWith('-')) return { verb: text.toLowerCase(), rest: words.slice(i + 1).map((w) => w.text) }
  }
  return { verb: '', rest: [] }
}
export function onlyReads(part) {
  if (runsInside(part)) return false
  const bare = part.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""').replace(/\d?>>?\s*(\/dev\/null|\$null|nul)\b|\d?>&\d/gi, '')
  if (/>/.test(bare)) return false
  const { words } = wordsOf(part)
  const program = programOf(words[0]?.text)
  const rest = words.slice(1).map((w) => w.text)
  if (program === 'git') {
    const { verb, rest: after } = gitVerb(words)
    return GIT_READS.has(verb) && !gitSets(words) && !after.some((w) => /^(--output|-O|--open-files-in-pager|--ext-diff)/.test(w))
  }
  if (program === 'sed') return rest[0] === '-n' && /^[\d,$;p\s]+$/.test(rest[1] ?? '') && !rest.some((w) => /^(-i|--in-place)/.test(w))
  return READERS.has(program) && !rest.some((w) => NOT_READING[program]?.test(w))
}

const TAKES_TEXT = new Set(['cat', 'tee', 'git', 'wc', 'grep', 'diff'])
const CODE = new Set(['node', 'python', 'python3', 'py', 'deno', 'bun', 'ruby', 'perl', 'php', 'tsx', 'ts-node'])
// Code that starts a program or speaks to the network may deploy or sign in; other code only names it.
const REACHES_OUT = /subprocess|\bos\.(system|popen|exec|spawn|startfile)|popen|\bpty\b|child_process|\bexec\w*\s*\(|\bspawn\w*\s*\(|\bfork\s*\(|\beval\s*\(|\bfetch\s*\(|axios|\brequests?\b|urllib|http\.client|\bhttps?\.(get|request)\b|['"](node:)?https?2?['"]|aiohttp|socket|paramiko|smtplib|boto|__import__|importlib|\bimport\s*\(|\brequire\s*\(\s*[^'"\s]|\bsystem\s*\(|\$`/i
// (a ` runs a command in these; elsewhere it stands around a word in a text)
const TICKS_RUN = new Set(['ruby', 'perl', 'php'])
const reachesOut = (text, program) => REACHES_OUT.test(text) || (TICKS_RUN.has(program) && /`|\bqx\b|%x/.test(text))
// And code that loads a script by its name runs it: import deploy, require('./release.js').
const LOADS = /(^|[;\s"'(])(import|from|require|require_relative|load|include|source)\b|\brunpy\b|\brun_(path|module)\b|\bexecfile\b/
const loadsWord = (text, word) => text.split(/[\n;]/).some((line) => LOADS.test(line) && word.test(line)) || (/\brunpy\b/.test(text) && word.test(text))

// --- Words that count only where they are run ---------------------------------------------------
const RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'npx', 'pnpx', 'bunx', 'uvx', 'uv', 'pipx', 'poetry', 'make', 'nmake', 'just', 'task', 'rake', 'gulp', 'grunt', 'gradle', 'gradlew', 'mvn', 'mvnw', 'ant', 'nx',
  'turbo', 'lerna', 'invoke', 'fab', 'dotnet', 'cargo', 'bun'])
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'fish', 'cmd', 'powershell', 'pwsh', 'wsl', 'ssh', 'xargs', 'env', 'sudo', 'start', 'start-process', 'invoke-command', 'parallel', 'watch', 'timeout', 'nice', 'setsid', 'stdbuf', 'winpty', 'source', '.', 'call', 'docker', 'podman'])
// They take names of files, folders and branches, and texts: a word in those runs nothing.
const GIT_NAMES = new Set([...GIT_READS, 'add', 'commit', 'checkout', 'switch', 'branch', 'merge', 'tag', 'fetch', 'pull', 'push', 'stash', 'worktree', 'mv', 'restore', 'reset', 'init', 'clone', 'remote', 'cherry-pick',
  'revert', 'apply'])
const gitNames = (words) => GIT_NAMES.has(gitVerb(words).verb) && !gitSets(words) && !words.some((w) => /^(-O|--(open-files-in-pager|exec|upload-pack|receive-pack))/i.test(w.text))
// Those of them that run a program they are given.
const RUNS_GIVEN = {
  awk: (rest) => rest.some((w) => /system\s*\(|\|/.test(w)),
  find: (rest) => rest.some((w) => NOT_READING.find.test(w)),
  rg: (rest) => rest.some((w) => NOT_READING.rg.test(w)),
  sort: (rest) => rest.some((w) => w.startsWith('--compress-program')),
  sed: (rest) => rest.some((w) => /(^|[\s;{}\d$/,])e(\s|;|$)/.test(w) || /^s(.).*\1[a-z\d]*e[a-z\d]*$/i.test(w)),
  tar: (rest) => rest.some((w) => /^(-I|--(to-command|use-compress-program|checkpoint-action))/.test(w)),
}
const NAMES_ONLY = new Set(['mkdir', 'md', 'cp', 'mv', 'touch', 'ln', 'tar', 'zip', 'unzip', 'chmod', 'tee', 'awk', 'sed', 'sort', 'find', 'pushd', 'popd', 'code', 'new-item', 'copy-item', 'move-item', 'rename-item', 'set-content',
  'add-content', 'out-file', ...READERS])
const TEST_FILE = /\.(test|spec)\.\w+$/i
const SCRIPT = /\.(m?[jt]s|cjs|cts|mts|tsx|jsx|py|sh|bash|ps1|cmd|bat|rb|pl|php)$/i
const BUILD_MODE = new Set(['cargo', 'flutter', 'swift']) // their --release is a way to build
const TESTS_BY_NAME = /^(-t|-g|-k|--grep|--testNamePattern|--test-name-pattern|--filter)(=|$)/
function runsWord(part, word) {
  if (!word.test(part)) return false
  if (runsInside(part) || hasBlock(part)) return true
  if (onlyReads(part)) return false
  const { words, set } = wordsOf(part)
  if (set.some((one) => word.test(one))) return true
  if (!words.length) return false
  const program = programOf(words[0].text)
  const rest = words.slice(1)
  if (word.test(words[0].text)) return true
  if (SHELLS.has(program)) return program !== 'xargs' || takesCommands(part)
  if (program === 'git') return !gitNames(words)
  if (NAMES_ONLY.has(program)) return RUNS_GIVEN[program]?.(rest.map((w) => w.text)) ?? false
  if (CODE.has(program)) {
    const at = rest.findIndex((w) => /^(-c|-e|-p|-pe|--eval|--print)$/.test(w.text))
    if (at >= 0) {
      const code = rest.slice(at + 1).map((w) => w.text).join(' ')
      return reachesOut(code, program) || loadsWord(code, word)
    }
  }
  // The first word that is no option is what a runner or an interpreter runs, by its name or its path.
  const first = rest.find((w) => !w.text.startsWith('-'))
  if ((RUNNERS.has(program) || CODE.has(program)) && first && word.test(first.text) && !TEST_FILE.test(first.text)) return true
  return rest.some((w, i) => {
    if (!word.test(w.text)) return false
    if (TESTS_BY_NAME.test(w.text) || /^[^=]+$/.test(rest[i - 1]?.text ?? '') && TESTS_BY_NAME.test(rest[i - 1]?.text ?? '')) return false // the tests to run, by their name
    if (w.quoted) return true // a text an unknown program may run
    if (w.text === '--release' && BUILD_MODE.has(program)) return false
    const [name, ...value] = w.text.startsWith('-') ? w.text.split('=') : ['', w.text]
    if (word.test(name)) return true // an option that says to do it
    const file = value.join('=')
    const last = file.split(/[\\/]/).at(-1)
    if (word.test(last) && !TEST_FILE.test(last) && (SCRIPT.test(last) || (/^\.{1,2}[\\/]/.test(file) && !last.includes('.')))) return true // a script that some program is given
    return word.test(file) && !/[\\/]/.test(file) && !/\.\w{1,5}$/.test(file) // a name (a task, a subcommand), not a file
  })
}

// --- What becomes of a text in a command ---------------------------------------------------------
// The lines under a command (<<EOF), and what a part prints, are only text, unless something runs them: a
// shell further on in the pipe, or a part that starts the file they are written to.
const HERE = /(?<![\\<])<<-?[ \t]*(["']?)([A-Za-z_]\w*)\1([^\n]*)\n(?:([\s\S]*?)\n)?[ \t]*\2[ \t]*(?=\n|$)/
const HOLE = '\uE000' // stands where such lines were taken out
const HOLES = new RegExp(`${HOLE}(\\d+)${HOLE}`, 'g')
const programIn = (part) => programOf(wordsOf(part).words[0]?.text)
const TAKES_COMMANDS = new Set([...SHELLS, '%', 'foreach', 'foreach-object', 'iex', 'invoke-expression', 'eval', 'at', 'batch'])
function takesCommands(part) {
  const program = programIn(part)
  const rest = wordsOf(part).words.slice(1).map((w) => w.text)
  if (program === 'xargs') {
    const inner = rest.find((w) => !/^(-|\{\}$|\d+$)/.test(w))
    return !(inner && READERS.has(programOf(inner)) && onlyReads(rest.slice(rest.indexOf(inner)).join(' ')))
  }
  if (CODE.has(program)) return !rest.some((w) => /^(-c|-e|-p|-pe|--eval|--print|-m)$/.test(w)) && (rest.includes('-') || !rest.some((w) => !w.startsWith('-')))
  return TAKES_COMMANDS.has(program)
}
// The names of the files a part writes to.
function writtenBy(part) {
  const files = [...part.matchAll(/>\s*("[^"]*"|'[^']*'|[^\s;&|>]+)/g)].map((m) => m[1])
  if (/^(tee|set-content|add-content|out-file|new-item|sc|ac|ni)$/.test(programIn(part))) files.push(...wordsOf(part).words.slice(1).filter((w) => !w.quoted && !w.text.startsWith('-')).map((w) => w.text))
  return files.map((file) => file.replace(/["']/g, '').split(/[\\/]/).at(-1)).filter((name) => name && !/^(null|nul|\$null|\d)$/i.test(name))
}
// The texts of a command, each with whether something runs it as commands (run) or it stands as code for
// an interpreter (code); null when it cannot be read.
function textsOf(command) {
  const bodies = []
  let rest = command
  for (let i = 0; i < 20; i += 1) {
    const it = HERE.exec(rest)
    if (!it) break
    const [whole, quote, , after, text = ''] = it
    // Without quotes around the mark the shell fills the text in first, and runs what stands in $( ).
    bodies.push({ text, fills: !quote && RUNS_INSIDE.test(text) })
    rest = `${rest.slice(0, it.index)}${HOLE}${bodies.length - 1}${HOLE}${after}${rest.slice(it.index + whole.length)}`
  }
  const lines = pipelinesOf(rest)
  if (!lines) return null
  const all = lines.flat()
  const starts = (part, name) => part.includes(name) && !onlyNames(part) && !NAMES_ONLY.has(programIn(part))
  const out = []
  for (const line of lines) {
    for (const [i, raw] of line.entries()) {
      const run = line.slice(i + 1).some(takesCommands) || line.slice(i).flatMap(writtenBy).some((name) => all.some((other) => other !== raw && starts(other, name)))
      // git commit -m "$(cat <<'EOF' ... EOF)": the message of a commit.
      const message = programIn(raw) === 'git' && /^(commit|tag)$/.test(gitVerb(wordsOf(raw).words).verb)
      const part = message ? raw.replace(new RegExp(`\\$\\(\\s*cat\\s*${HOLE}(\\d+)${HOLE}\\s*\\)`, 'g'), '') : raw
      const open = part.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""')
      const program = programIn(part)
      for (const [mark, n] of raw.matchAll(HOLES)) {
        const { text, fills } = bodies[n]
        const read = message && !part.includes(mark)
        const code = !read && CODE.has(program)
        out.push({ text, code, program, body: true, run: run || fills || (!read && (!open.includes(mark) || runsInside(part) || (!code && !TAKES_TEXT.has(program)))) })
      }
      out.push({ text: part, run, code: false, body: false })
    }
  }
  return out
}
// The command runs the word somewhere, and does not only name it. true as well when it cannot be read.
function runs(command, word) {
  const texts = textsOf(command)
  if (texts === null) return word.test(command)
  return texts.some((it) => word.test(it.text) && (it.run || (it.body ? it.code && (reachesOut(it.text, it.program) || loadsWord(it.text, word)) : runsWord(it.text, word))))
}
// A push or a gh command is run, and not only named: read about, or written in a commit's message.
const onlyNames = (part) => {
  if (onlyReads(part)) return true
  const { words, set } = wordsOf(part)
  return programOf(words[0]?.text) === 'git' && !set.length && gitVerb(words).verb !== 'push' && gitNames(words) && !runsInside(part)
}
const onlyNamed = (it) => !it.run && (it.body ? !it.code || !reachesOut(it.text, it.program) : onlyNames(it.text))
function runsAct(command, pattern) {
  const hits = textsOf(command)?.filter((it) => pattern.test(it.text))
  return !hits?.length || !hits.every(onlyNamed) // (none: it stands across two of them)
}
const ACCOUNT_WORD = /\b(login|logout|passwd|credential|keychain|cmdkey|security\s+add-)/i

// --- Settings and secrets -----------------------------------------------------------------------
// Held however they are named: what they hold would be in the session's own record.
const SECRET_FILE = /\.env\b(?!\.(?:example|sample|template)\b)|id_rsa|id_ed25519|\.pem\b|\.ssh[\\/]|\.aws[\\/]|\.npmrc|\.credentials\b|\bcredentials\.(?:json|ya?ml|toml|ini)\b/i
const withoutEnvNames = (text) => text.replace(/\b(?:process|import\.meta|Deno|Bun)\.env\b/g, 'env') // variables, no file
// May be read, not changed.
const SETTINGS_FILE = /settings(\.local)?\.json|\.claude[\\/]+(?:hooks|plugins)|\.git[\\/]+(config|hooks)|\.codex[\\/]/i
// Of the .claude folder only these may be changed: notes, rules and work trees, by a path that says so whole.
const CLAUDE_PLACE = /\.claude[\\/]+(?!(?:projects|rules|skills|agents|commands|memory|worktrees|plans|output-styles)(?![\w-])(?![^\s"'`;|&<>()]*(?:\.\.|[$`{]))|[\w-]+\.md\b)/i
const claudeElsewhere = (text) => CLAUDE_PLACE.test(text)
const staysHeld = (text) => SETTINGS_FILE.test(text) || claudeElsewhere(text)
// git add and git commit take a file into the history as it is, or name it in a message.
const onlyRecords = (part) => onlyNames(part) && /^(add|commit)$/.test(gitVerb(wordsOf(part).words).verb)
const GOES_THERE = /^(cd|chdir|pushd|set-location|sl)$/
function touchesSettings(command) {
  if (SECRET_FILE.test(withoutEnvNames(command))) return true
  const texts = textsOf(command)
  // Gone into the folder, a path from there names it no more.
  if (/\.claude[\\/]/i.test(command) && /\.\.[\\/]/.test(command) && (texts ?? []).some((it) => GOES_THERE.test(programIn(it.text)) && /\.claude\b/i.test(it.text))) return true
  if (!staysHeld(command)) return false
  const hits = texts?.filter((it) => staysHeld(it.text))
  return !hits?.length || hits.some((it) => it.run || (it.body ? it.code : GOES_THERE.test(programIn(it.text)) || (!onlyReads(it.text) && !onlyRecords(it.text))))
}

// --- What the user allowed ------------------------------------------------------------------------
// A push that adds, spelled out: a remote by its name and branches or tags by theirs, with options known
// to be harmless (git takes shortened ones, so the others are not listed: --forc, --del). So nothing
// that overwrites or deletes on the remote, skips the checks before it or names a program to run.
const QUIET = /^\d?>(&\d|\/dev\/null|\$null)$/
const PUSH_OPTION = /^(-[uvq]+|--(set-upstream|verbose|quiet|progress|porcelain|atomic|dry-run))$/
const REF = /^[\w@][\w./@-]*(:[\w@][\w./@-]*)?$/
const plainPush = (words) => {
  const { verb, rest } = gitVerb(words)
  const names = rest.filter((w) => !PUSH_OPTION.test(w) && !QUIET.test(w))
  return verb === 'push' && names.every((w, i) => (i ? REF.test(w) : /^\w[\w.-]*$/.test(w))) && !words.some((w) => w.text === '-c') && !gitSets(words)
}
// A merge of one pull request now: not later by itself, not past the rules of the branch, and the branch stays.
const plainMerge = (words) => words[1]?.text === 'pr' && words[2]?.text === 'merge' && !words.slice(3).some((w) => /[${}]/.test(w.text) || /^(--admin|--auto|--disable-auto|--delete-branch|-(?!-)[a-z]*d)/.test(w.text))
const ALLOWED = { 푸시: ['push', 'git', plainPush], GitHub: ['merge', 'gh', plainMerge] }
// Every part of the command the rule holds is that act, run as it stands.
function allowed(form, pattern, reason, allow) {
  const [act, name, plain] = ALLOWED[reason] ?? []
  if (!act || !allow.includes(act)) return false
  const hits = textsOf(form)?.filter((it) => pattern.test(it.text))
  return Boolean(hits?.length) && hits.every((it) => {
    if (onlyNamed(it)) return true
    const { words, set } = wordsOf(it.text)
    return !it.body && !it.run && !runsInside(it.text) && !set.length && programOf(words[0]?.text) === name && plain(words)
  })
}

// The rule a command is held by after spoken words, or null. Every rule it matches is looked at: a push
// that was allowed takes nothing else along.
export function spokenCommandReason(command, allow = []) {
  // A plain form whose quotes do not close (don't, in a message) says nothing the command itself does not.
  const forms = commandForms(command).filter((form) => form === command || partsOf(form) !== null || partsOf(command) === null)
  for (const [pattern, reason] of PHONE_ONLY_COMMANDS) {
    const hits = forms.filter((form) => pattern.test(form))
    if (!hits.length) continue
    if (pattern === DEPLOY_WORD && !hits.some((form) => runs(form, /\b(deploy|publish|release)\b/i))) continue
    if (reason === '계정' && !hits.some((form) => runs(form, ACCOUNT_WORD))) continue
    if (reason === '설정·비밀' && !hits.some(touchesSettings)) continue
    if (ALLOWED[reason] && !hits.some((form) => runsAct(form, pattern))) continue
    if (hits.every((form) => allowed(form, pattern, reason, allow))) continue
    return reason
  }
  return null
}

// --- Files ----------------------------------------------------------------------------------------
const HELD_FILE = [
  /(^|\/)(\.git|\.ssh|\.aws|\.gnupg|\.config|\.state|\.session-pager|\.codex)(\/|$)/,
  /(^|\/)\.claude\/((hooks|plugins)(\/|$)|settings[^/]*$|\.credentials)/,
  /(^|\/)(\.env(?!\.(example|sample|template)$)[^/]*|settings(\.local)?\.json|\.npmrc|\.gitconfig|\.claude\.json|id_[a-z0-9]+|[^/]*\.(pem|key|pfx|p12))$/,
  // what a shell or Windows runs by itself, and the system's own folders
  /(^|\/)(\.(bashrc|bash_profile|bash_login|profile|zshrc|zprofile|zshenv)|[^/]*profile\.ps1)$/,
  /\/start menu\/|^[a-z]:\/(windows|program files( \(x86\))?|programdata)(\/|$)|^\/(etc|usr|bin|sbin|boot|system|library)(\/|$)/,
]
// The reason a file may not be written after spoken words, or null.
export function spokenFileReason(path, cwd = '') {
  if (!path) return '작업 폴더 밖 파일'
  const full = (isAbsolute(path) ? resolve(path) : resolve(cwd || '.', path)).replace(/\\/g, '/').toLowerCase()
  return HELD_FILE.some((pattern) => pattern.test(full)) ? '설정·비밀 파일' : null
}
