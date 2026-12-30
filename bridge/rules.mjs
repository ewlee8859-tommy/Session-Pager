// Which permission requests the glasses may answer.
// The glasses answer only a short list of tools, and not a command this list recognises as
// deleting, force-pushing, deploying, publishing, touching accounts or payments, or changing this
// PC's settings. The check reads the command text, so it cannot catch every form (a script that
// deletes inside it, say): the glasses show the full command before the choices.
// Everything else is shown on the glasses as "폰이나 PC에서" and left to the normal dialog.
// The lists start wide on purpose: add to them, do not narrow them lightly.
import { isAbsolute, relative, resolve } from 'node:path'
import { redact } from './state.mjs'

// The glasses show a command in full before the choices appear; longer ones go to the PC.
export const MAX_COMMAND = 1500

// Tools whose approval the glasses may give. MCP tools and anything new stay phone-only.
const GLASSES_TOOLS = new Set(['Bash', 'PowerShell', 'Edit', 'Write', 'NotebookEdit', 'Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch'])

// A line carried on to the next one, joined as a shell joins it: bash with a backslash that is
// not itself escaped and cmd with a caret leave nothing between the two lines ('git
// pu\<newline>sh' is 'git push'), PowerShell reads a backtick and the line end as a space. Which
// shell reads a command is not known (Git bash runs 'cmd /c', PowerShell runs bash), so the rules
// read each shell's join, and all of them at once. They read the command without a join as well:
// in PowerShell and cmd a backslash at a line end ends a path ('cd D:\Project\<newline>git.exe
// push'), and in bash an escaped one ends the line ('echo C:\\<newline>"rm" -rf build').
const JOINS = {
  all: (text) => text.replace(/[\\^]\r?\n/g, '').replace(/`\r?\n/g, ' '),
  bash: (text) => text.replace(/(?<!\\)((?:\\\\)*)\\\r?\n/g, '$1'),
  cmd: (text) => text.replace(/\^\r?\n/g, ''),
  powershell: (text) => text.replace(/`\r?\n/g, ' '),
}
const CARRIED = /[\\^`]\r?\n/

// A command in the plain form the rules read, beside the command as written: PowerShell
// backticks and cmd carets inside words go ('Re`move-Item', 'd^el'), so do empty quote pairs
// inside words ("r''m"), quotes around a program name and a backslash in front of it ('"git"',
// '\rm'), and a program's '.exe' ('git.exe').
// join: first a line carried on to the next one joins it (JOINS), as one shell or as all of them
// would; false joins nothing.
export function plainCommand(command, { join = 'all' } = {}) {
  const text = String(command ?? '')
  return (join ? JOINS[join](text) : text)
    .replace(/`(?=[^\s`])/g, '')
    .replace(/(?<=\w)\^(?=\w)/g, '')
    .replace(/(?<=\S)(?:''|"")+(?=\S)/g, '')
    .replace(/(?<=(?:^|[;&|({\n])\s*)(["'])([\w.:\\/-]+)\1(?=[\s;&|)]|$)/g, '$2')
    .replace(/(?<=(?:^|[;&|({\n])\s*)\\(?=[A-Za-z])/g, '')
    .replace(/\.exe\b(?=["']?(?:[\s;&|)]|$))/gi, '')
}

// git and the options it takes before its subcommand: 'git -C <dir> push', 'git -c k=v push',
// 'git --no-pager push', 'git --git-dir=<dir> push'. One way to read each option, so a long
// list of options cannot make the match slow.
const QUOTED = String.raw`(?:"[^"]*"|'[^']*'|[^\s"']+)`
const GIT_OPTION = String.raw`(?:-[Cc]\s+${QUOTED}|--(?:git-dir|work-tree|namespace|config-env|super-prefix)\s+${QUOTED}|--[A-Za-z][\w-]*(?:=\S*)?|-[ABD-Zabd-z]\b)`
const GIT = String.raw`\bgit["']?(?:\s+${GIT_OPTION})*\s+`
const git = (rest) => new RegExp(GIT + rest, 'i')
// The rest of one command: up to the next ; & | or line.
const REST = String.raw`[^;&|\n]*`

// The deploying words count wherever a command names them, since a script or a task may be called
// anything ('npm run release', './deploy.sh'). One place does not: the folder a command moves to
// (cd, Set-Location, 'git -C') when the word is only a part of its name ('release-work'). A project
// in such a folder had every command held, a plain 'git status' too (2026-12-14). A folder called
// just 'deploy' still counts, and so does a part that holds $( ), a block or a backtick: it may run
// something.
const DEPLOYING = /\b(deploy|publish|release)\b/i
const DEPLOYING_ALONE = /(?<![\w.-])(deploy|publish|release)(?![\w.-])/i
const MOVES = /^\s*(cd|chdir|pushd|sl|Set-Location|Push-Location)\s/i
const GIT_FOLDER = new RegExp(String.raw`^\s*git\s+-C\s+(${QUOTED})`)
export const DEPLOY_WORD = {
  test: (command) => command.split(/[;&|\r\n]/).some((part) => {
    if (!DEPLOYING.test(part) || /[`({]/.test(part)) return DEPLOYING.test(part)
    if (MOVES.test(part)) return DEPLOYING_ALONE.test(part)
    return DEPLOYING.test(part.replace(GIT_FOLDER, (whole, folder) => (DEPLOYING_ALONE.test(folder) ? whole : 'git')))
  }),
}

// Shell commands the glasses never approve. Matched anywhere in the command, any case.
export const PHONE_ONLY_COMMANDS = [
  // deleting
  [/\b(rm|unlink|shred)\s/i, '삭제'],
  [/\b(rmdir|rd)\s+.*\/s\b/i, '삭제'],
  [/\b(del|erase)\s/i, '삭제'],
  // Remove-Item and its aliases ri, rd, rmdir, del, erase, also as cmd writes them ('rd/s/q').
  [/(?<![-\w./\\$=:@~+#])(ri|rd|rmdir|del|erase)(?=[\s/]|$)/i, '삭제'],
  [/\bRemove-Item\b/i, '삭제'],
  [/\b(Clear-Content|Clear-RecycleBin)\b/i, '삭제'],
  [/\bformat(\.com)?\s+[a-z]:|\b(Format-Volume|Clear-Disk|Initialize-Disk|mkfs|diskpart|fsutil)\b|\bdd\s+if=|\bcipher\s+\/w/i, '디스크'],
  [/\bfind\b.*\s-delete\b/i, '삭제'],
  [/\btruncate\s/i, '삭제'],
  [/\b(mv|cp|Move-Item|Copy-Item)\b[^;&|\n]*(?<![>\s])\s+\/dev\/null\b/i, '삭제'],
  [/\brobocopy\b[^;&|\n]*\/(MIR|PURGE)\b/i, '삭제'],
  [/\brsync\b[^;&|\n]*\s--(delete|remove-source-files)/i, '삭제'],
  [/\bvssadmin\s+(delete|resize)\b/i, '삭제'],
  [/\bcrontab\s+-r\b/i, '삭제'],
  // deleting from a script or .NET: node -e, python -c, ruby -e, PowerShell [IO.File]::Delete
  [/\b(rmSync|rmdirSync|unlinkSync|rimraf|rmtree|removedirs|rm_rf|rm_r|deleteSync)\b/i, '삭제'],
  [/\b(os|shutil|fs|fsp|promises|Deno|FileUtils|File|Dir)\.(remove|unlink|rmdir|rm|rmtree|delete)\b\s*[('"\s]/, '삭제'],
  [/\.unlink\s*\(|\bunlink\s*\(|\]::Delete\s*\(|\$[\w.]+\.Delete\s*\(/i, '삭제'],
  // databases
  [/\b(DROP|TRUNCATE)\s+(DATABASE|TABLE|SCHEMA)\b|\bDELETE\s+FROM\b|\bFLUSH(ALL|DB)\b|\bdropdb\b|\bmigrate\s+reset\b|\bdb:(drop|reset)\b|--force-reset\b/i, '삭제'],
  // history and remotes
  [git(String.raw`push\b`), '푸시'],
  [git(String.raw`reset\b${REST}\s--hard\b`), 'Git 되돌리기'],
  [git(String.raw`clean\b`), 'Git 정리'],
  [git(String.raw`(checkout|restore)\s+(--\s+)?\.(\s|$)`), 'Git 되돌리기'],
  // checkout with '--' or a path, or with --force; restore unless it only unstages.
  [git(String.raw`checkout\b${REST}\s--(\s|$)`), 'Git 되돌리기'],
  [git(String.raw`checkout\b${REST}\s(\.[\\/]\S*|(?!-)[^\s;&|]*(\*|\.[A-Za-z][A-Za-z0-9]{0,6}))(?=[\s;&|"']|$)`), 'Git 되돌리기'],
  [git(String.raw`(checkout|switch)\b${REST}\s(-f|--force|--discard-changes)\b`), 'Git 되돌리기'],
  [git(String.raw`restore\b(?!${REST}\s(--staged|-S)\b)`), 'Git 되돌리기'],
  [git(String.raw`restore\b${REST}\s(--worktree|-W)\b`), 'Git 되돌리기'],
  [git(String.raw`stash\s+(drop|clear)\b`), '삭제'],
  [git(String.raw`branch\b${REST}\s(-[a-zA-Z]*[dD][a-zA-Z]*|--delete)\b`), 'Git 브랜치 삭제'],
  [git(String.raw`(rebase|filter-branch|filter-repo|update-ref|reflog\s+(expire|delete)|gc\s+--prune)\b`), 'Git 이력'],
  [git(String.raw`tag\b${REST}\s(-d|--delete)\b`), 'Git 태그 삭제'],
  [git(String.raw`worktree\s+remove\b${REST}\s(-f|--force)\b`), '삭제'],
  [/\bgh\s+(pr\s+(merge|create|close|edit|comment|review|ready)|issue\s+(create|comment|close|edit|delete|transfer)|gist\s+(create|edit|delete)|release|repo\s+(delete|create|edit|rename|archive|fork|sync)|secret|variable|auth|api|ssh-key|gpg-key|workflow\s+(run|enable|disable))\b/i, 'GitHub'],
  // deploying and publishing
  [DEPLOY_WORD, '배포'],
  [/\b(vercel|netlify|firebase|flyctl|fly|heroku|wrangler|amplify)\b/i, '배포'],
  [/\b(kubectl|helm|terraform|pulumi)\b/i, '인프라'],
  [/\bdocker\s+(push|rm|rmi|system\s+prune|volume\s+rm)\b/i, '컨테이너'],
  // an image sent to a registry by another name or tool
  [/\b(docker\s+(image\s+push|buildx\s+build\b[^;&|\n]*\s--push)|podman\s+push|buildah\s+push)\b/i, '컨테이너'],
  [/\bdocker\s+((system|volume|image|container|network|builder|buildx)\s+prune|compose\s+down\b[^;&|\n]*\s(-v|--volumes))\b/i, '컨테이너'],
  [/\b(npm|pnpm|yarn|cargo|twine|gem)\s+(publish|unpublish|owner|login|logout|adduser|token)\b/i, '배포'],
  // packages uploaded by the tools' own verbs (PyPI's twine upload, RubyGems' gem push, NuGet)
  [/\b(twine\s+upload|gem\s+push|nuget\s+push)\b/i, '배포'],
  [/\b(npm|pnpm|yarn|bun)(\s+--?(?!-)[\w-]+([= ](?!-)\S+)?)*\s+(publish|unpublish|dist-tag|deprecate|owner|access|adduser|token|login|logout)\b/i, '배포'],
  [/\b(vsce|ovsx)\b[^;&|\n]*\s(publish|unpublish|login|logout|create-publisher|delete-publisher)\b/i, '배포'],
  [/\b(evenhub|eh)\b.*\b(create|upload|update|promote|delist|rm|delete|remove|submit|testers|login|logout)\b/i, 'Even Hub'],
  [/\btailscale\s+(funnel|serve|up|down|logout|set|cert)\b/i, '네트워크'],
  // accounts, money, cloud
  [/\b(aws|gcloud|az|stripe|paypal|doctl|oci)\s/i, '클라우드·결제'],
  [/\b(login|logout|passwd|credential|keychain|cmdkey|security\s+add-)/i, '계정'],
  // this PC
  [/\b(shutdown|reboot|Stop-Computer|Restart-Computer|Stop-Process|taskkill|kill\s+-9)\b/i, 'PC 제어'],
  [/\b(reg(\.exe)?\s+(add|delete|import|copy|restore|load|unload)|Set-ItemProperty|New-ItemProperty|Remove-ItemProperty)\b/i, '레지스트리'],
  [/\b(Set-ExecutionPolicy|netsh|icacls|takeown|cacls|bcdedit|sc(\.exe)?\s+(config|delete|create)|schtasks|New-Service)\b/i, '시스템 설정'],
  [/\b(setx|SetEnvironmentVariable|(Register|Unregister|Set)-ScheduledTask|(Set|Add|Remove)-MpPreference)\b|\bwmic\b.*\b(delete|call|set|create)\b/i, '시스템 설정'],
  // writing PowerShell's or the shell's profile
  [/\b(Add-Content|Set-Content|Out-File|New-Item|Copy-Item|Move-Item|Tee-Object)\b[^;|\n]*\$PROFILE\b|>>?\s*["']?\$PROFILE\b/i, '시스템 설정'],
  [/>>?\s*["']?(~|\$HOME|\$env:USERPROFILE)[\\/]\.(bashrc|bash_profile|zshrc|zprofile|profile)\b/i, '시스템 설정'],
  // settings for every project on this PC
  [new RegExp(GIT + String.raw`config\b(?=${REST}\s--(global|system)\b)(?!${REST}\s(--get(-all|-regexp|-urlmatch)?|--list|-l|get|list)\b)`, 'i'), '시스템 설정'],
  [/\b(npm|pnpm|yarn)\s+config\s+(set|delete|rm|edit)\b|\b(npm|pnpm)\s+set\s|\bpip3?\s+config\s+(set|unset|edit)\b/i, '시스템 설정'],
  [/\b(sudo|runas|Start-Process\b.*-Verb\s+RunAs)\b/i, '관리자 권한'],
  [/\b(chmod|chown)\s+-R\b/i, '권한'],
  [/\b(winget|choco|scoop|msiexec)\s+(install|uninstall|upgrade|remove)\b/i, '설치'],
  // running what was just downloaded, or a string whose content the glasses cannot show
  [/\b(curl|wget|iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b.*\|\s*(sh|bash|zsh|iex|Invoke-Expression|python|node)\b/i, '내려받아 실행'],
  [/\b(iex|Invoke-Expression)\b/i, '문자열 실행'],
  [/\b(powershell|pwsh)\b[^;&|\n]*\s-(e|ec|en[a-z]*)\s+[A-Za-z0-9+/=]{8,}|\[scriptblock\]::Create\b|(?:^|[;&|({\n]\s*)eval\s/i, '문자열 실행'],
  [/\b(sh|bash|zsh|eval)\b[^;&\n]*\$\([^)]*\bbase64\s+(-d|--decode|-D)\b|\bbase64\s+(-d|--decode|-D)\b[^;&\n]*\|\s*(sh|bash|zsh|python3?|node|iex|Invoke-Expression)\b/i, '문자열 실행'],
  // settings and secrets
  [/(\.claude[\\/]|settings(\.local)?\.json|\.env\b|id_rsa|\.pem\b|\.ssh[\\/]|\.aws[\\/]|\.npmrc|\.git[\\/](config|hooks))/i, '설정·비밀'],
]

// Paths the glasses never let a tool write, wherever they are.
const SENSITIVE_PATH = /(^|[\\/])(\.claude|\.git|\.ssh|\.aws|\.config|\.state)([\\/]|$)|(^|[\\/])(\.env[^\\/]*|settings(\.local)?\.json|\.npmrc|\.gitconfig|id_[a-z0-9]+|[^\\/]*\.(pem|key|pfx|p12))$/i

function inside(path, cwd) {
  if (!path || !cwd) return false
  const full = isAbsolute(path) ? path : resolve(cwd, path)
  const rel = relative(resolve(cwd), full)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

// A command as the rules read it: as written and in its plain form, with its carried-on lines joined in
// each way (JOINS) and not joined.
export function commandForms(command) {
  const all = new Set([command, plainCommand(command, { join: false })])
  if (CARRIED.test(command)) for (const join of Object.keys(JOINS)) all.add(plainCommand(command, { join }))
  return [...all]
}
// The first rule a command matches in one of its forms; null when none does.
export function riskyCommandReason(command) {
  const forms = commandForms(command)
  for (const [pattern, reason] of PHONE_ONLY_COMMANDS) if (forms.some((form) => pattern.test(form))) return reason
  return null
}

// Returns null when the glasses may answer, else a short Korean reason for "폰이나 PC에서".
export function phoneOnlyReason(toolName, toolInput = {}, cwd = '') {
  if (toolName === 'AskUserQuestion') {
    const questions = Array.isArray(toolInput?.questions) ? toolInput.questions : []
    if (!questions.length) return '질문 형식'
    if (questions.some((q) => q?.multiSelect)) return '여러 개 고르는 질문'
    if (questions.some((q) => !Array.isArray(q?.options) || q.options.length < 1)) return '질문 형식'
    return null
  }
  if (toolName === 'ExitPlanMode') return '계획 승인'
  if (!GLASSES_TOOLS.has(toolName)) return toolName?.startsWith('mcp__') ? '외부 연결 도구' : '안경에서 승인하지 않는 도구'
  if (toolName === 'Bash' || toolName === 'PowerShell') {
    const command = String(toolInput?.command ?? '')
    if (!command.trim()) return '명령 없음'
    if (command.length > MAX_COMMAND) return '긴 명령'
    // A masked command cannot be read in full on the glasses, so it is not approved there.
    if (redact(command) !== command) return '비밀값이 든 명령'
    const reason = riskyCommandReason(command)
    return reason ? `위험 명령(${reason})` : null
  }
  if (toolName === 'Read' && SENSITIVE_PATH.test(String(toolInput?.file_path ?? ''))) return '설정·비밀 파일'
  if (toolName === 'Edit' || toolName === 'Write' || toolName === 'NotebookEdit') {
    const path = String(toolInput?.file_path ?? toolInput?.notebook_path ?? '')
    if (SENSITIVE_PATH.test(path)) return '설정·비밀 파일'
    if (!inside(path, cwd)) return '작업 폴더 밖 파일'
    return null
  }
  return null
}
