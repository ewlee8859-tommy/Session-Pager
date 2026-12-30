// Session Pager bridge state: Claude Code hook events in, a glasses-sized snapshot out.
// Pure logic (no I/O) so it can be tested without a server.
import { basename } from 'node:path'
import { PHONE_REQUEST, behindLine, glassesLine } from './i18n.mjs'

// Display order: sessions that need the user come first.
export const STATE_ORDER = ['approval', 'done', 'waiting', 'working', 'idle']
const MAX_ANSWER = 6000 // characters kept from the last answer
const MAX_TITLE = 40
const STALE_MS = 12 * 60 * 60 * 1000 // sessions with no event for 12 hours are dropped
const ENDED_MS = 10 * 60 * 1000 // how long an ended session's late events are still dropped
const ENDED_MAX = 256
const END_SLACK_MS = 1000 // events of an ended session stamped up to this much after its end

const chars = (text) => [...text]
export function clip(text, max) {
  const all = chars(text)
  return all.length > max ? `${all.slice(0, max - 1).join('')}…` : text
}

const firstLine = (text) => (text ?? '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? ''

// Mask strings that look like credentials before anything leaves the PC. This is a best effort
// over the common forms, not every form: known key prefixes, a value after a name that says
// password, secret, token or key (GITHUB_TOKEN=…, "password": "…", $env:API_KEY = '…'),
// Authorization headers, the password in a URL, and password or token flags.
const MASK = '[가림]'
const SECRET_PATTERNS = [
  /\b(sk-[A-Za-z0-9_-]{16,})/g, // Anthropic / OpenAI style keys (sk-ant-…, sk-proj-…)
  /\b(gh[pousr]_[A-Za-z0-9]{20,})/g, // GitHub tokens
  /\b(github_pat_[A-Za-z0-9_]{20,})/g,
  /\b((?:AKIA|ASIA)[0-9A-Z]{16})\b/g, // AWS access key id
  /\b(xox[abeprs]-[A-Za-z0-9-]{10,})/g, // Slack
  /\b(AIza[0-9A-Za-z_-]{30,})/g, // Google API key
  /\b([rsp]k_(?:live|test)_[A-Za-z0-9]{10,})/g, // Stripe
  /\b(whsec_[A-Za-z0-9]{20,})/g, // Stripe webhook secret
  /\b(npm_[A-Za-z0-9]{30,})/g, // npm
  /\b(glpat-[A-Za-z0-9_-]{20,})/g, // GitLab
  /\b(hf_[A-Za-z0-9]{30,})/g, // Hugging Face
  /\b(eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g, // JWT
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
]
// A value that names a secret rather than holds one: a variable ($TOKEN, ${TOKEN}, $env:TOKEN,
// $(…), %TOKEN%), a placeholder (<token>, {{token}}), what is masked already, or a type or an
// empty value in code ('password: string', 'token = None').
const NOT_A_SECRET = /^(?:\$[{(A-Za-z_]|%[A-Za-z_]\w*%|<|\{\{|\[가림\]|(?:string|String|number|Number|boolean|Boolean|str|int|bool|any|unknown|null|undefined|None|nil|true|false|True|False)\b|(?:process\.env|os\.environ|os\.getenv)\b)/
const holdsSecret = (value) => !NOT_A_SECRET.test(value.replace(/^["']/, ''))
// A name that ends in password, secret, token or a key word, whatever comes before it
// ('GITHUB_TOKEN', 'DB_PASSWORD', 'PGPASSWORD', '_authToken', 'aws_secret_access_key'), or a
// secret word and then key, hash or salt ('SECRET_KEY', 'SECRET_KEY_BASE'). 'max_tokens',
// 'TOKEN_LIMIT' and 'passwords' do not name a secret.
const KEY = String.raw`[A-Za-z0-9_]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credential)(?:[_-]?(?:key(?:[_-]?base)?|hash|salt))?|pwd`
const VALUE = String.raw`"[^"\n]{4,}"|'[^'\n]{4,}'|["']?[^\s"']{4,}["']?`
const SCHEME = 'Bearer|Basic|Token|Bot|Digest'
// [pattern, when not to mask]: each pattern has two groups, what stays and the value it masks.
const KEYED = [
  // Authorization: Bearer …, Basic …, Token … (the scheme stays), or a bare value with a digit
  [new RegExp(String.raw`(\bAuthorization["']?\s*[:=]\s*["']?(?:${SCHEME})\s+)([^\s"',;]{6,})`, 'gi')],
  [new RegExp(String.raw`(\bAuthorization["']?\s*[:=]\s*["']?)(?!(?:${SCHEME})\b)((?=[^\s"',;]*\d)[^\s"',;]{8,})`, 'gi')],
  // a bearer token anywhere: long and with a digit
  [/(\bBearer\s+)((?=[A-Za-z0-9._~+/-]*\d)[A-Za-z0-9._~+/-]{16,}=*)/gi],
  // the password in a URL: scheme://user:password@host (the user stays)
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]*:)([^\s/@]+)(?=@)/gi],
  // --password value, --token value, -pass value; a lower-case word after one is prose
  [/((?:^|\s)--?(?:password|passwd|pass|token|secret|api-?key|api-token|auth-token|access-token|client-secret)\s+)(["']?[^\s"'-][^\s"']*["']?)/gi, (value) => /^[a-z]+$/.test(value)],
  // mysql -pPASSWORD
  [/(\b(?:mysql|mysqldump|mysqladmin|mariadb)\b[^\n;&|]*?\s-p)(["']?[^\s"']+["']?)/g],
  // NAME=value, NAME: value, "name": "value", $env:NAME = 'value'
  [new RegExp(String.raw`((?<![A-Za-z0-9_])(?:${KEY})["']?\s*(?::=|[:=])\s*)(${VALUE})`, 'gi')],
]

export function redact(text) {
  let out = text ?? ''
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, MASK)
  for (const [pattern, prose] of KEYED) {
    out = out.replace(pattern, (match, kept, value) => (holdsSecret(value) && !prose?.(value) ? `${kept}${MASK}` : match))
  }
  return out
}

// Markdown is noise on a 576 x 288 text screen: keep the words, drop the markup, as the PC shows
// the answer. A link or an image shows its text, a reference definition its label (and title), a
// known HTML tag nothing (an image its description), an HTML comment its words without its marks.
// What only looks like a link ("[a](b c)") stays whole: a reader of the rendered answer sees it.
// The turn-end check reads this text too (bridge/turn-ask.mjs), and what the glasses do not show
// is still what Claude wrote and may act on: words where an address goes ("[다음](배포)", "[다음
// 단계]: build/deploy", "[다음]: deploy:prod"), titles, reference labels, the values of a tag's
// attributes. plainLines() gives each line with them where they were written, for the check (review
// 16); an address (a scheme, a part of a page, a file's name) is no words, nor is how a tag looks
// (class, style). A line whose marks show nothing (<br>, &nbsp;, an image with no description)
// makes no paragraph break the answer did not have: the check reads the last paragraph whole but
// only 600 characters before it.
// No pattern runs past the next bracket, parenthesis, backtick, tag mark or emphasis mark it cannot
// use, and none has two runs of spaces with nothing certain between them, so no input costs more
// than about its length (review 15 and 16; bridge/phrases.test.mjs).
// A code block's fence: three or more backticks or tildes (a backtick fence's info string has none).
// It closes at a fence of the same mark at least as long with nothing after it, so a ```` block
// may show ``` lines.
const FENCE = /^\s*(`{3,}|~{3,})(.*)$/
const INDENTED = /^(?: {4}| {0,3}\t)/ // four columns or more
const LIST_ITEM = /^\s*(?:[-*+]|\d{1,9}[.)])(?:\s|$)/
const TABLE_RULE = /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?$/ // tested on the trimmed line
const THEMATIC_BREAK = /^(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/ // trimmed too
// A link's or an image's address part as CommonMark has it: an address (<…>, or one with a level
// of parentheses inside it, as Wikipedia and Microsoft addresses have) and an optional title. The
// spaces after the address belong to it: with the address left out, the spaces before it, before
// the title and before ")" took turns at one run, and '[a](' and many spaces took seconds.
const ADDRESS = String.raw`\(\s*(?:(<[^<>\n]*>|(?:[^\s()]|\([^\s()]*\))+)(?:\s+("[^"]*"|'[^']*'|\([^()]*\)))?\s*)?\)`
// Link text or an image's description: brackets inside it one level deep.
const LABEL = String.raw`\[((?:[^\][]|\[[^\][]*\])*)\]`
const IMAGE = new RegExp(`!${LABEL}${ADDRESS}`, 'g')
const LINK = new RegExp(`${LABEL}${ADDRESS}`, 'g')
const REFERENCE = new RegExp(String.raw`!?${LABEL}(?:\[([^\][]*)\])?`, 'g') // [text][label], [text][], [text]
// [label]: address "title", on a line of its own (a footnote, [^1]: …, is text and stays).
const DEFINITION = /^ {0,3}\[(?!\^)((?:[^\][\\]|\\.)+)\]:[ \t]*(<[^<>\n]*>|\S+)(?:[ \t]+("[^"]*"|'[^']*'|\([^()]*\)))?[ \t]*$/
// CommonMark lets the address go on the line after the label, and the title on the line after the
// address: "[다음]:" then "배포" is one definition, and so is "[a]: https://…" then "(설명)".
const LABEL_ONLY = /^ {0,3}\[(?!\^)((?:[^\][\\]|\\.)+)\]:[ \t]*$/
const ADDRESS_LINE = /^[ \t]*(<[^<>\n]*>|\S+)(?:[ \t]+("[^"]*"|'[^']*'|\([^()]*\)))?[ \t]*$/
const TITLE_LINE = /^[ \t]*("[^"]*"|'[^']*'|\([^()]*\))[ \t]*$/
// The extensions of the files an answer links to: documents, pictures, sound and video, fonts,
// data, archives and packages, code. A word after a dot that is none of them is a word
// ("npm.publish", "app.deploy").
const EXTENSIONS = 'md|mdx|markdown|txt|text|rst|adoc|org|tex|bib|pdf|html?|xhtml|xml|json[c5l]?|ya?ml|toml|ini|cfg|conf|env|properties|csv|tsv|log|lock|diff|patch|'
  + 'png|jpe?g|gif|webp|svg|bmp|ico|icns|avif|heic|tiff?|psd|sketch|drawio|mmd|mp[34]|m4a|mov|webm|wav|ogg|flac|ttf|otf|woff2?|'
  + 'zip|tar|gz|tgz|bz2|xz|7z|rar|ehpk|apk|aab|ipa|exe|msi|dmg|deb|rpm|jar|wasm|docx?|xlsx?|pptx?|hwpx?|odt|ods|rtf|'
  + 'js|mjs|cjs|jsx|ts|mts|cts|tsx|vue|svelte|astro|css|scss|sass|less|py|pyi|ipynb|rb|go|rs|java|kt|kts|swift|m|mm|dart|c|h|cc|cpp|cxx|hpp|cs|fs|vb|'
  + 'php|lua|pl|r|scala|ex|exs|erl|hs|sh|bash|zsh|fish|ps1|psm1|psd1|bat|cmd|sql|graphql|gql|proto|gradle|plist|xcconfig|pbxproj|storyboard|xib|sln|csproj'
const FILE_NAME = new RegExp(String.raw`\.(?:${EXTENSIONS})$`, 'i')
const unwrap = (destination) => (destination.startsWith('<') && destination.endsWith('>') ? destination.slice(1, -1) : destination)
// A scheme: one with '//' after it (https://, vscode://), or one of those that take none. Any other
// word before a colon is words: npm script names and the like ("deploy:prod", "release:v1.2",
// "git:push") opened nothing and were taken for addresses, so the check did not read them (review 16).
const URL_SCHEME = /^(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:\/\/|(?:mailto|tel|sms|mms|data|urn|file|about|blob|javascript|magnet|news|geo|sip|sips|xmpp|callto|cid|mid):)/i
// An address, in any script: left out ("[a]()"), with a scheme (https://, mailto:), a part of a page
// (#설치, ?tab=2), or a file's name with its extension, maybe with a part of it or a line number
// after it (기획서.md, docs/기획서.md#3-화면-구성, state.mjs:108). Anything else where an address
// goes is words Claude wrote ("배포", "build/deploy", "release/v1.2", "npm.publish", "docs/보고서",
// "deploy:prod"): the glasses show only the link's text, as the PC does, and the turn-end check
// reads them.
function isAddress(destination) {
  const inner = unwrap(destination).trim()
  if (!inner || /^[#?]/.test(inner) || URL_SCHEME.test(inner)) return true
  return FILE_NAME.test(inner.replace(/[#?][\s\S]*$/, '').replace(/(?::\d+){1,2}$/, ''))
}
// The words where an address goes, as written (docs/%EB%B0%B0%ED%8F%AC is docs/배포).
function destinationWords(destination) {
  const inner = unwrap(destination)
  if (!/%[0-9A-Fa-f]{2}/.test(inner)) return inner
  try {
    return decodeURIComponent(inner)
  } catch {
    return inner
  }
}
// What a link, an image, a reference, a definition or a tag hides that the turn-end check reads:
// its title, its label, alt or aria-label text, and words where its address goes. '' if none.
function unseen(destination, ...texts) {
  const words = texts.map((text) => entities(text ?? '').trim())
  if (destination !== undefined && !isAddress(destination)) words.push(entities(destinationWords(destination)).trim())
  return words.filter(Boolean).join(' ')
}
// An autolink (shown as its address), one of the HTML tags an answer uses for layout or emphasis,
// or the start of an HTML comment. Other <words> are text (<dir>, <token>).
const TAG_NAMES = 'a|abbr|b|bdi|bdo|big|blockquote|br|center|cite|code|dd|del|details|dfn|div|dl|dt|em|font|h[1-6]|hr|i|img|ins|kbd|li|mark|ol|p|pre|s|samp|small|span|strike|strong|sub|summary|sup|table|tbody|td|tfoot|th|thead|tr|tt|u|ul|wbr'
const ATTRIBUTE = String.raw`\s+[A-Za-z_:][\w:.-]*(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>]+))?`
const AUTOLINK = String.raw`<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*|[^\s<>@]+@[^\s<>@]+)>`
const TAG = String.raw`<(?:(${TAG_NAMES})(?=[\s/>])((?:${ATTRIBUTE})*)\s*\/?|\/(${TAG_NAMES})\s*)>`
const ANGLE = new RegExp(`${AUTOLINK}|${TAG}|<!--`, 'gi')
// One attribute of a tag, its name and its value (quoted either way, or bare).
const ATTRIBUTES = /\s+([A-Za-z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/g
const SPACED_TAGS = new Set(['br', 'hr', 'p', 'div', 'li', 'td', 'th', 'tr', 'dd', 'dt', 'blockquote', 'table', 'ul', 'ol', 'pre', 'details', 'summary', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'])
// A backslash before one of the marks these rules read makes the mark text ("\*", "\[", "\`"); one
// before anything else stays, as in a Windows path (D:\Project\.cache).
const ESCAPE = /\\([-+`*_[\]()<>#|~!&])/g
// Character references: the common names, and numbers (one a page would not show stays as written).
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', mdash: '—', ndash: '–', middot: '·', bull: '•', times: '×', rarr: '→', larr: '←', harr: '↔', rArr: '⇒', lArr: '⇐', laquo: '«', raquo: '»', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', copy: '©', reg: '®', trade: '™' }
const ENTITY = new RegExp(String.raw`&(?:(${Object.keys(NAMED).join('|')})|#(\d{1,7})|#[xX]([0-9A-Fa-f]{1,6}));`, 'g')
// Strong, then emphasis. Each opening mark pairs with the next closing one, as before; a pair the
// rules of CommonMark do not make emphasis (a space inside the mark, _ inside a word) is kept.
const STRONG = /(\*\*|(?<![\p{L}\p{N}_])__)(?=\S)(.+?)\1/gu
const EMPHASIS = /(?<!\*)\*(?![\s*])([^*]+)\*|(?<![\p{L}\p{N}_])_(?![\s_])([^_]+)_/gu
// GitHub's strikethrough: the words stay, the ~~ go. A single ~ is text (1~3단계, 좋아요~).
const STRIKE = /~~(?=[^\s~])(.+?)~~/g
const WORD = /[\p{L}\p{N}_]/u
// Stands in for a code span or an address while the rest of its line loses its markup.
const HOLD = String.fromCharCode(0xfffc)
const HELD = new RegExp(String.raw`${HOLD}(\d+)${HOLD}`, 'g')
// An address in the text, shown as it is (GitHub's rule: the punctuation that ends it is not part
// of it; brackets around it are link marks; a code span after it is not part of it). Its _ and *
// are not emphasis: __init__.py stays.
const BARE_ADDRESS = new RegExp(String.raw`\b(?:https?|ftp):\/\/[^\s<>[\]${HOLD}]*[^\s<>[\]?!.,:;*_~'"${HOLD}]`, 'g')

const referenceLabel = (text) => text.trim().replace(/\s+/g, ' ').toLowerCase()

// The fence that opens a code block on this line, or null.
function opensFence(raw) {
  const found = FENCE.exec(raw)
  return found && !(found[1][0] === '`' && found[2].includes('`')) ? found[1] : null
}
// Does this line close the code block `fence` opened?
function closesFence(raw, fence) {
  const found = FENCE.exec(raw)
  return Boolean(found && found[1][0] === fence[0] && found[1].length >= fence.length && !found[2].trim())
}

// An HTML comment that starts a line and ends on a later one loses its marks only, as one within a
// line does (holdMarkup): its lines are read as any others. A line left with nothing but the marks
// is no line (skip): it splits no paragraph. A comment that never ends is text and hides nothing
// after it. Neither mark counts inside a code block.
function uncomment(rawLines) {
  let lastEnd = -1 // the last line with an end mark
  for (let i = rawLines.length - 1; i >= 0 && lastEnd < 0; i -= 1) if (rawLines[i].includes('-->')) lastEnd = i
  const lines = [...rawLines]
  const skip = new Set()
  let fence = null
  let comment = false
  for (const [index, raw] of rawLines.entries()) {
    if (fence) {
      if (closesFence(raw, fence)) fence = null
      continue
    }
    let line = raw
    const end = comment ? line.indexOf('-->') : -1
    const opened = comment || index >= lastEnd ? null : /^ {0,3}<!--/.exec(line)
    if (end >= 0) {
      line = line.slice(0, end) + line.slice(end + 3)
      comment = false
    } else if (opened && !line.includes('-->', opened[0].length - 2)) {
      line = line.slice(opened[0].length).trimStart()
      comment = true
    }
    if (line !== raw) {
      lines[index] = line
      if (!line.trim()) skip.add(index)
    }
    fence = opensFence(line)
  }
  return { lines, skip }
}

// What holds a line: quote marks, then the markers of list items ("- - [a]: …" is an item in one).
const CONTAINER = /^(\s{0,3}>(?:\s{0,4}>)*[ \t]?)?((?:\s*(?:[-*+]|\d{1,9}[.)])[ \t]+)+)?/

// Whether a line is in a code block of lines indented four columns or more: after a blank line and
// outside a list (in one, such a line goes on with its item). `state` keeps what tells it from line
// to line ({ indented, list, blank }); a line in a fenced block is not passed.
function indentedCode(raw, state) {
  if (raw.trim() && INDENTED.test(raw) && (state.indented || (state.blank && !state.list))) {
    state.indented = true
    state.blank = false
    return true
  }
  if (raw.trim()) {
    state.indented = false
    if (LIST_ITEM.test(raw) && !THEMATIC_BREAK.test(raw.trim())) state.list = true
    else if (state.blank && !/^\s/.test(raw)) state.list = false // a line at the margin after a blank line ends it
  }
  state.blank = !raw.trim()
  return false
}

// The labels the answer defines, and the lines that define them (label, address, title, and the
// list item's mark the line shows). Whatever its address, a definition is one, as on the PC; one in
// a list item or a quote too ("- [1]: https://…" showed its address and filled the 600 characters
// the turn-end check reads, review 16). A definition begins a paragraph (of the answer, a list item
// or a quote), or follows the definitions that began one: "1. [a]: …" then "2. [b]: …", "> [a]: …"
// then "> [b]: …" or "[b]: …" (only the first of those was taken, and the rest filled the 600
// characters again). Under a line of text it is that text's, and stays text. So what holds each line
// counts, as CommonMark has it: a list item numbered other than 1 begins only where its line goes on
// with no paragraph: after a blank line, a heading or a code block, where a quote around it begins
// or ends, or as the next item of a list (less indented than the text of the item begun last). A
// line of indented code is code. A definition's address or title may be on a line of its own after
// it (parts: those lines, which show nothing).
function referenceDefinitions(rawLines, skip) {
  const labels = new Set()
  const lines = new Map()
  const parts = new Set()
  // The line at `at` as text that goes on with a paragraph `depth` quotes deep, or null: a blank
  // line, one in a quote that begins there, and one that begins a block (an item, a fence, a
  // heading, a rule or an underline) take no part in it.
  const goesOn = (at, depth) => {
    const raw = rawLines[at]
    if (raw === undefined || skip.has(at) || opensFence(raw)) return null
    const [, quote, marker] = CONTAINER.exec(raw)
    const body = raw.slice(quote?.length ?? 0)
    const trimmed = body.trim()
    if (marker || (quote ? quote.split('>').length - 1 : 0) > depth || !trimmed) return null
    return THEMATIC_BREAK.test(trimmed) || /^(?:=+|-+)$/.test(trimmed) || /^\s{0,3}#{1,6}(?:\s|$)/.test(body) ? null : body
  }
  const code = { indented: false, list: false, blank: true } // indentedCode
  let fence = null
  let paragraph = null // the paragraph a line goes on with: { depth: its quotes, defines: it holds definitions only }
  let item = null // the list item begun last: { depth: its quotes, content: the column its text starts at }
  for (const [index, raw] of rawLines.entries()) {
    if (skip.has(index)) continue
    if (fence) {
      if (closesFence(raw, fence)) fence = null
      continue
    }
    if (indentedCode(raw, code)) {
      paragraph = null
      continue
    }
    if (parts.has(index)) continue
    fence = opensFence(raw)
    const [, quote, marker] = CONTAINER.exec(raw)
    const depth = quote ? quote.split('>').length - 1 : 0
    const body = raw.slice(quote?.length ?? 0) // the line inside its quotes
    const trimmed = body.trim()
    if (!trimmed) {
      paragraph = null // a blank line, or a quote's
      continue
    }
    const indent = body.length - body.trimStart().length
    // Out of the item begun last: out of its quotes, or less indented than its text (a quote that
    // begins here, by where its mark is).
    const outside = item !== null && (depth < item.depth || (depth > item.depth ? raw.length - raw.trimStart().length : indent) < item.content)
    const breaks = !fence && THEMATIC_BREAK.test(trimmed)
    const begins = !fence && !breaks && Boolean(marker) &&
      (!paragraph || /^\s*(?:[-*+]|0*1[.)])/.test(marker) || depth !== paragraph.depth || (item !== null && depth === item.depth && indent < item.content))
    if (begins) {
      item = { depth, content: marker.length }
      paragraph = null
    } else if (paragraph && depth > paragraph.depth) paragraph = null // a quote begins: a new paragraph in it
    // The line within what holds it (a numbered line that begins nothing is its paragraph's text).
    const inner = begins ? body.slice(marker.length) : !marker && item !== null && !outside ? body.slice(item.content) : body
    if (!inner.trim()) continue // an item with no text yet: its text may come on the next line
    const underline = paragraph !== null && !paragraph.defines && /^=+$/.test(trimmed)
    if (fence || breaks || underline || /^\s{0,3}#{1,6}(?:\s|$)/.test(inner)) {
      if (!begins && outside) item = null
      paragraph = null
      continue
    }
    if (!begins && outside && !paragraph) item = null // text at the margin that goes on with nothing ends the list
    const can = !paragraph || paragraph.defines
    const within = paragraph?.depth ?? depth // the quotes of the paragraph this line is in
    let found = can ? DEFINITION.exec(inner) : null
    let next = index + 1 // the line after the definition
    if (!found && can) {
      const label = LABEL_ONLY.exec(inner)
      const address = label?.[1].trim() && ADDRESS_LINE.exec(goesOn(next, within) ?? '')
      if (address) {
        found = [inner, label[1], address[1], address[2]]
        parts.add(next)
        next += 1
      }
    }
    if (found && found[1].trim()) {
      const title = found[3] ?? TITLE_LINE.exec(goesOn(next, within) ?? '')?.[1]
      if (title !== undefined && found[3] === undefined) parts.add(next)
      labels.add(referenceLabel(found[1]))
      lines.set(index, { label: found[1].trim(), destination: found[2], title: title?.slice(1, -1) ?? '', item: begins ? marker.replace(/^(\s*)[-*+][ \t]+/, '$1· ') : '' })
      paragraph ??= { depth, defines: true }
    } else if (paragraph) paragraph.defines = false
    else paragraph = { depth, defines: false }
  }
  return { labels, lines, parts }
}

// Puts text aside (it comes back as it is when the line is done), with whatever was put aside
// before inside it.
const hold = (text, held) => `${HOLD}${held.push(text.replace(HELD, (_, i) => held[Number(i)])) - 1}${HOLD}`
const restore = (text, held) => (held.length ? text.replace(HELD, (_, i) => held[Number(i)]) : text)

// What a line hides is left out where it is shown, and put in brackets where it was written when it
// is read (view.read), aside, so that no later pass changes it. view.hides: the line hides some.
function beside(shown, words, held, view) {
  if (!words) return shown
  view.hides = true
  return view.read ? `${shown}${hold(` (${words}) `, held)}` : shown
}

function entities(text) {
  return text.replace(ENTITY, (all, name, decimal, hex) => {
    if (name) return NAMED[name]
    const code = decimal ? Number(decimal) : Number.parseInt(hex, 16)
    const hidden = code < 0x20 || (code >= 0x7f && code < 0xa0) || (code >= 0xd800 && code < 0xe000) || code > 0x10ffff || code === 0xfffc
    return hidden ? all : String.fromCodePoint(code)
  })
}

// Attributes whose value is an address (words there are read: href="배포"; srcset holds several),
// and those that say only how the tag looks (a class name or a width is no words for a reader).
const ADDRESS_ATTRIBUTES = new Set(['href', 'src', 'cite', 'action', 'formaction', 'poster', 'background', 'longdesc', 'usemap', 'ping', 'xlink:href'])
const LOOK_ATTRIBUTES = new Set(['style', 'class', 'width', 'height', 'align'])

// What an autolink or an HTML tag shows: an autolink its address, an image its description (its
// first alt), a tag that ends a line or a block a space, other tags nothing. Every other value of
// its attributes is read (beside), in the order written: Claude wrote it, whatever the attribute
// (data-note="스토어에 배포", id, face, review 16), except words where an address is (an address
// attribute's address) and the values of LOOK_ATTRIBUTES.
function angleText([, address, name, attributes, closing], held, view) {
  if (address !== undefined) return hold(address, held)
  if (!name) return SPACED_TAGS.has(closing.toLowerCase()) ? ' ' : ''
  const tag = name.toLowerCase()
  const image = tag === 'img'
  let description = null
  const words = []
  for (const [, attribute, ...value] of attributes.matchAll(ATTRIBUTES)) {
    const key = attribute.toLowerCase()
    const text = value.find((v) => v !== undefined) ?? ''
    if (image && key === 'alt' && description === null) description = text
    else if (key === 'srcset') words.push(...text.split(',').map((candidate) => unseen(candidate.trim().split(/\s/)[0])))
    else if (ADDRESS_ATTRIBUTES.has(key)) words.push(unseen(text))
    else if (!LOOK_ATTRIBUTES.has(key)) words.push(unseen(undefined, text))
  }
  const shown = image ? (description ? hold(entities(description), held) : '') : SPACED_TAGS.has(tag) ? ' ' : ''
  return beside(shown, words.filter(Boolean).join(' '), held, view)
}

// Code spans, autolinks, HTML tags, HTML comments and escaped marks, left to right: whichever starts
// first wins, as CommonMark has it (a backtick inside a tag or an autolink is not a code span's; a
// tag, an address or a backslash inside a code span is text). What a code span or an autolink holds
// is put aside and shown as it is. A code span is a run of backticks up to the next run of the same
// length (one less for a run whose first backtick is escaped): each run's next one is found in one
// pass from the end, and each pattern looks on only from where the last part ended, so a line
// costs no more than about its length.
function holdMarkup(line, held, view) {
  const runs = [...line.matchAll(/`+/g)].map((m) => ({ at: m.index, end: m.index + m[0].length }))
  const next = []
  const nextShorter = []
  const seen = new Map()
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    const size = runs[i].end - runs[i].at
    next[i] = seen.get(size) ?? -1
    nextShorter[i] = seen.get(size - 1) ?? -1
    seen.set(size, i)
  }
  const from = (pattern, at) => {
    pattern.lastIndex = at
    return pattern.exec(line)
  }
  let out = ''
  let done = 0 // what is read so far
  let run = 0
  let angle = from(ANGLE, 0)
  let escape = from(ESCAPE, 0)
  let ending = null // the comment end found last (-1: there is none further on)
  let closing = Infinity // where the comment opened last ends
  for (;;) {
    while (run < runs.length && runs[run].end <= done) run += 1
    if (angle && angle.index < done) angle = from(ANGLE, done)
    if (escape && escape.index < done) escape = from(ESCAPE, done)
    if (closing < done) closing = Infinity // a code span or a tag begun in the comment ran past its end
    const opens = run < runs.length ? Math.max(runs[run].at, done) : Infinity
    const at = Math.min(opens, angle?.index ?? Infinity, escape?.index ?? Infinity, closing)
    if (at === Infinity) break
    out += line.slice(done, at)
    if (at === closing) {
      done = at + 3
      closing = Infinity
    } else if (escape?.index === at) {
      out += hold(escape[1], held)
      done = at + escape[0].length
    } else if (angle?.[0] === '<!--' && angle.index === at) {
      // An HTML comment that ends on this line loses its marks only: its words are read as any
      // other text. The PC shows none of them, but Claude wrote them and may act on them, so the
      // glasses show them and the turn-end check reads them (review 16). One that does not end
      // here is text, and so is every one after it. The end is looked for once: every comment that
      // opens before the end found last ends there, so many openings before one end cost no more
      // than the line.
      if (ending === null || (ending >= 0 && ending < at + 2)) ending = line.indexOf('-->', at + 2)
      const end = ending
      if (end < 0) {
        out += '<!--'
        done = at + 4
      } else if (end < at + 4) done = end + 3 // <!--> and <!--->
      else {
        done = at + 4
        closing = end
      }
    } else if (angle?.index === at) {
      out += angleText(angle, held, view)
      done = at + angle[0].length
    } else {
      const close = (opens > runs[run].at ? nextShorter : next)[run]
      if (close < 0) {
        out += line.slice(at, runs[run].end) // a run that never closes is text
        done = runs[run].end
      } else {
        let code = line.slice(runs[run].end, runs[close].at)
        if (code.length > 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim()) code = code.slice(1, -1)
        out += hold(code, held)
        done = runs[close].end
      }
    }
  }
  return out + line.slice(done)
}

// A line without its inline markup. view: { read, hides } (beside).
function inlineText(line, labels, view) {
  if (!/[[`<*_&\\~]/.test(line)) return line // no inline markup: most lines
  const held = []
  // A link or an image shows its text; its title and the words where its address goes are read.
  const linkText = (all, text, destination, title) =>
    beside(text, unseen(destination === undefined ? undefined : restore(destination, held), title === undefined ? '' : restore(title, held).slice(1, -1)), held, view)
  let text = holdMarkup(line.replaceAll(HOLD, ''), held, view)
    .replace(IMAGE, linkText)
    .replace(LINK, linkText)
  // A reference link shows its text when its label is defined, and its label is read; [x] with no
  // definition is text.
  if (labels.size) {
    text = text.replace(REFERENCE, (all, shown, label) => {
      if (!labels.has(referenceLabel(label || shown))) return all
      return label && referenceLabel(label) !== referenceLabel(shown) ? beside(shown, unseen(undefined, restore(label, held)), held, view) : shown
    })
  }
  text = text
    .replace(BARE_ADDRESS, (address) => hold(address, held))
    .replace(STRONG, (all, mark, inner, at, whole) =>
      /\s/.test(inner.at(-1)) || (mark === '__' && WORD.test(whole[at + all.length] ?? '')) ? all : inner)
    .replace(EMPHASIS, (all, star, under, at, whole) => {
      const inner = star ?? under
      return /\s/.test(inner.at(-1)) || (under !== undefined && WORD.test(whole[at + all.length] ?? '')) ? all : inner
    })
    .replace(STRIKE, (all, inner) => (/\s/.test(inner.at(-1)) ? all : inner))
  return restore(entities(text), held)
}

// The answer's lines as the glasses show them (text), each with what the turn-end check reads of it
// (read: the line with what it hides in brackets where it was written; null when it hides nothing).
// A line that shows nothing but hides words is no line: they go with the line before it in its
// paragraph, else with the next line that shows something, else with the last one.
export function plainLines(markdown) {
  const { lines: rawLines, skip } = uncomment((markdown ?? '').replace(/\r\n?/g, '\n').split('\n'))
  const { labels, lines: definitions, parts } = referenceDefinitions(rawLines, skip)
  const out = []
  let pending = '' // what lines that showed nothing hid, for the next line that shows something
  const asIs = (text) => out.push({ text, read: null }) // a code line, or a blank line
  const inline = (source) => {
    const view = { read: false, hides: false }
    const text = inlineText(source, labels, view).trimEnd()
    return { text, read: view.hides ? inlineText(source, labels, { read: true, hides: false }).trimEnd() : null }
  }
  const add = ({ text, read }) => {
    if (text.trim()) {
      out.push({ text, read: pending ? `${pending} ${read ?? text}` : read })
      pending = ''
      return
    }
    const words = read?.trim()
    if (!words) return
    const last = out.at(-1)
    if (last?.text.trim()) last.read = `${last.read ?? last.text} ${words}`
    else pending = pending ? `${pending} ${words}` : words
  }
  let fence = null
  let afterText = false // the line before was text: a line of = under it underlines a heading
  const code = { indented: false, list: false, blank: true } // indentedCode
  for (const [index, raw] of rawLines.entries()) {
    if (skip.has(index)) continue // only an HTML comment's marks were there
    if (fence) {
      if (closesFence(raw, fence)) fence = null
      else asIs(raw.replace(/\t/g, '  '))
      continue
    }
    // A code block of lines indented four columns or more is shown as written, as a fenced one is.
    if (indentedCode(raw, code)) {
      asIs(raw.replace(INDENTED, '').replace(/\t/g, '  '))
      afterText = false
      continue
    }
    fence = opensFence(raw)
    const definition = definitions.get(index)
    if (fence || definition || parts.has(index)) {
      afterText = false
      if (definition) {
        // A definition shows its label (and its title, and its list item's mark; a line that holds
        // only its address or title shows nothing); words where its address goes are read after
        // the label as they were written, at the end of what is read
        // when it has no title ("[다음]: git:push" is read "다음: git:push": in brackets, "push)"
        // ended no sentence and the check did not take it for one).
        const label = inline(`${definition.item}${definition.label}`)
        const title = definition.title ? inline(definition.title) : null
        const words = unseen(definition.destination)
        const read = words || label.read || title?.read ? `${label.read ?? label.text}${words ? `: ${words}` : ''}${title ? ` — ${title.read ?? title.text}` : ''}` : null
        add({ text: title ? `${label.text} — ${title.text}` : label.text, read })
      }
      continue
    }
    // Quote marks go first (nested ones too): a quoted line is read as any line. A quote's blank
    // line is a paragraph break, as a blank line is.
    let line = raw.replace(/^\s{0,3}>(?:\s{0,4}>)*\s?/, '')
    const trimmed = line.trim()
    if (!trimmed) {
      asIs('')
      afterText = false
      continue
    }
    const underline = afterText && /^=+$/.test(trimmed)
    afterText = true
    // Table rules, thematic breaks and heading underlines show no words. Tested trimmed: two runs
    // of spaces with nothing certain between them took seconds on a line of many spaces, and the
    // bridge waited (review 15).
    if (TABLE_RULE.test(trimmed) || THEMATIC_BREAK.test(trimmed) || underline) {
      afterText = false
      continue
    }
    if (/^\|.*\|$/.test(trimmed)) {
      // A table row: its cells, split at the pipes that are not escaped (\| is a pipe in a cell).
      line = trimmed.replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replaceAll('\\|', '|')).filter(Boolean).join(' · ')
    }
    const heading = /^\s{0,3}#{1,6}(?:\s+|$)/.exec(line)
    if (heading) {
      // A heading may close with a run of # after a space ("## Title ##").
      line = line.slice(heading[0].length).trimEnd()
      let end = line.length
      while (end > 0 && line[end - 1] === '#') end -= 1
      if (end < line.length && (end === 0 || /\s/.test(line[end - 1]))) line = line.slice(0, end)
    }
    // A line whose marks show nothing (<br>, &nbsp;, ![](a.png), an empty heading) is no blank
    // line: it splits no paragraph (review 16).
    add(inline(line.replace(/^(\s*)[-*+]\s+/, '$1· '))) // bullets
  }
  if (pending) {
    const last = out.findLast((line) => line.text.trim())
    if (last) last.read = `${last.read ?? last.text} ${pending}`
    else out.push({ text: '', read: pending })
  }
  return out
}

export function plainText(markdown) {
  return plainLines(markdown).map((line) => line.text).join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

// StopFailure `error` values (Claude Code hooks reference, 2026-12-06).
export const FAILURE = {
  rate_limit: '사용 한도에 걸렸습니다',
  authentication_failed: '인증이 끊겼습니다',
  oauth_org_not_allowed: '조직 접근이 막혔습니다',
  account_on_hold: '계정이 보류 상태입니다',
  billing_error: '결제 문제가 있습니다',
  invalid_request: '잘못된 요청입니다',
  model_not_found: '모델을 찾지 못했습니다',
  server_error: '서버 오류입니다',
  max_output_tokens: '출력 길이 한도를 넘었습니다',
  cloud_credential_error: '클라우드 인증 오류입니다',
}

// A failed turn of a Codex conversation (bridge/codex.mjs): its kinds, where they mean the same.
const CODEX_FAILURE = { usage_limit_exceeded: FAILURE.rate_limit, unauthorized: FAILURE.authentication_failed }
// The questions of a Codex conversation (codex.mjs, view.asks) as they are shown: in the form of Claude
// Code's own questions, without markdown and credentials.
const MAX_ASKED = 200
const askedText = (text) => clip(redact(plainText(text.slice(0, MAX_ASKED * 10))), MAX_ASKED)
export const shownAsks = (asks) => asks.map((q) => ({ question: askedText(q.title), header: '', options: q.options.map((o) => ({ label: askedText(o), description: '' })) }))
// Under the answer of their turn: the conversation shows them apart from it.
function withAsks(answer, asks) {
  const under = shownAsks(asks).filter((q) => q.question && !answer.includes(q.question))
    .map((q) => [q.question, ...q.options.map((o, i) => `${i + 1}. ${o.label}`)].join('\n')).join('\n\n')
  if (!under) return clip(answer, MAX_ANSWER)
  return [clip(answer, Math.max(MAX_ANSWER / 2, MAX_ANSWER - under.length - 2)), clip(under, MAX_ANSWER / 2)].filter(Boolean).join('\n\n')
}
// A turn that began, never ended and has written nothing for an hour (codex.mjs, STILL_MS).
export const STILL = '한 시간 넘게 기록이 없습니다'

export function projectName(cwd) {
  return basename((cwd ?? '').replace(/[\\/]+$/, '')) || '(폴더 없음)'
}

// What a session's model is called, from the id Claude Code or Codex gives it: 'claude-opus-5-6' reads
// 'Opus 5.6', 'gpt-6.3-astra' 'GPT-6.3 Astra'. By rule, not by a list: a new model reads right without a
// new version. An id of another shape stands as it is when it is a plain short word; '' for anything else:
// the address of a cloud account's own model names that account.
const MAX_MODEL = 24
export function modelName(id) {
  const raw = typeof id === 'string' ? id.trim().replace(/\[[^\]]*\]$/, '') : ''
  const claude = /(?:^|[./])claude-(?:(\d+(?:-\d{1,2})?)-)?([a-z]+)(?:-(\d{1,2})(?:-(\d{1,2}))?)?(?![a-z0-9])/i.exec(raw)
  if (claude) {
    const [, before, family, major, minor] = claude
    const version = before ? before.replace('-', '.') : [major, minor].filter(Boolean).join('.')
    return clip([capital(family.toLowerCase()), version].filter(Boolean).join(' '), MAX_MODEL)
  }
  const gpt = /^gpt-(\d+(?:\.\d+)*[a-z]?)((?:-[a-z]+)*)(?:-\d[\d-]*)?$/i.exec(raw)
  if (gpt) return clip([`GPT-${gpt[1]}`, ...gpt[2].split('-').filter(Boolean).map(capital)].join(' '), MAX_MODEL)
  return /^[\w.@+-]+$/.test(raw) ? clip(redact(raw), MAX_MODEL) : ''
}
const capital = (word) => word.charAt(0).toUpperCase() + word.slice(1)
// How hard it thinks: the level's own word ('low' … 'max'; the glasses put it into their language). '' = none.
export const effortLevel = (level) => (typeof level === 'string' && /^[a-z]{1,12}$/.test(level) && level !== 'none' ? level : '')

// One line describing what a tool is about to do, for the session screen.
export function toolSummary(toolName, input = {}) {
  const pick = (...keys) => keys.map((k) => input?.[k]).find((v) => typeof v === 'string' && v.trim())
  const detail =
    pick('command') ?? // Bash, PowerShell
    pick('file_path', 'notebook_path', 'path') ?? // Edit, Write, Read, NotebookEdit
    pick('pattern', 'query', 'url', 'description', 'prompt') ??
    ''
  return clip(redact(`${toolName ?? '도구'} ${firstLine(detail)}`.trim()), 120)
}

// --- What a session is doing now ------------------------------------------------------------
// The current step of the session's own task list, which Claude writes for people as a short
// phrase ("깨진 문서 링크 고치기"). Three task lists reach the bridge through the PreToolUse and
// PostToolUse hooks it already has (matcher '*'), whatever the user runs:
//  - the Claude desktop app's list, tool `mcp__ccd_turn__update_plan`: {items:[{content,status}]}
//    replaces it, {advance:true} completes the step in progress and starts the next pending
//    one, {done:[n], start:m} use positions counted from 1 (the tool's schema in a desktop
//    session transcript, 2026-12-07). Its `mcp__ccd_turn__wrap_up` closes the turn's list;
//  - Claude Code's TodoWrite: {todos:[{content,status,activeForm}]}, the whole list each time;
//  - Claude Code's TaskCreate {subject,activeForm} (its result: {task:{id}}) and TaskUpdate
//    {taskId,status,subject,activeForm} (Claude Code 2.1.x, read in its program 2026-12-07).
// Calls from a subagent (they carry agent_id) are not the session's own list. The desktop
// app keeps its list across turns ({advance:true} as a new turn's first call goes on with it),
// so the list is kept; but after a new request (typed, or a pick or phrase from the glasses)
// its step is not shown until the session touches that list again. Only working, approval and
// waiting sessions show a step. A step with a path, a file name, a command line, a command flag,
// a hash, a long number or code markup is not shown, and one with a secret is not even kept.
const PLAN_TOOL = 'mcp__ccd_turn__update_plan'
const WRAP_UP_TOOL = 'mcp__ccd_turn__wrap_up'
const MAX_STEP = 80
const MAX_KEPT_STEP = 200 // what state.json keeps of a step
const MAX_TASKS = 100
const ACTIVE = new Set(['working', 'approval', 'waiting'])

// What still runs behind a turn that has ended (the Stop hook's background_tasks, Claude Code 2.1.145
// and later): the session waits for it and goes on by itself, so it is not finished (owner 2026-12-24).
// Only each one's id, its kind and when it was first told are kept: not what it runs.
// A command can run for good (a server): it counts for an hour. Helpers and workflows end (88 minutes at
// most in two weeks of this PC); their limit is for an end that never woke the session.
const HOUR_MS = 60 * 60 * 1000
const BEHIND_MS = new Map([['shell', HOUR_MS], ['monitor', HOUR_MS], ['teammate', HOUR_MS], ['MCP task', HOUR_MS], ['cloud session', HOUR_MS], ['subagent', 3 * HOUR_MS], ['workflow', 3 * HOUR_MS]])
const MAX_BEHIND = 50
const MAX_ID = 64
const AT_ONCE_MS = 2000
const OVER = /^(?:completed|failed|killed|stopped|cancell?ed)$/i
const HELPERS = new Set(['subagent', 'workflow', 'teammate']) // what may ask for something
function keptBehind(list, before, now) {
  const since = new Map((before ?? []).map((task) => [task.id, task.since]))
  return list
    .filter((task) => task && typeof task.id === 'string' && BEHIND_MS.has(task.type) && !(typeof task.status === 'string' && OVER.test(task.status)))
    .slice(0, MAX_BEHIND)
    .map((task) => ({ id: task.id.slice(0, MAX_ID), type: task.type, since: since.get(task.id.slice(0, MAX_ID)) ?? now }))
}
const endOfTask = (task) => task.since + BEHIND_MS.get(task.type)
// The same from state.json, which may be damaged: only what is whole is taken.
const whole = (list, fits) => (Array.isArray(list) ? list.filter((item) => item && typeof item.id === 'string' && item.id.length <= MAX_ID && fits(item)).slice(0, MAX_BEHIND) : [])
const readBehind = (list, now) => whole(list, (task) => BEHIND_MS.has(task.type) && Number.isFinite(task.since)).map(({ id, type, since }) => ({ id, type, since: Math.min(since, now) }))
const readAsks = (list, now) => whole(list, (ask) => (ask.state === 'approval' || ask.state === 'waiting') && typeof ask.notice === 'string' && (ask.at === null || Number.isFinite(ask.at))).map(({ id, state, notice, at }) => ({ id, state, notice, at: at === null ? null : Math.min(at, now) }))
// Plan codes in front of a step: '1. ', '[SD-12] ', '(S2) ', 'SD-12: ', 'S11: ', a code of two
// or more parts ('ABC-PLAN-12 '), and a bare step, phase or task mark ('S11 ', 'P2 ', 'T3 ')
// as plans often write them (a name such as 'S3' goes with it). Anywhere: a code in square
// brackets, or one of two or more parts in round brackets. Names such as 'G2', 'A4', 'UTF-8',
// 'SHA-256' or '(ISO-8601)' stay.
const CODE = String.raw`[A-Z][A-Z0-9]*(?:-[A-Z][A-Z0-9]*)*-\d{2,}`
const LONG_CODE = String.raw`[A-Z][A-Z0-9]*(?:-[A-Z][A-Z0-9]*)+-\d{2,}`
const MARK = String.raw`[A-Z]{1,3}\d+`
const STEP_CODE = new RegExp(String.raw`^\s*(?:\d+[.)]\s+|[[(](?:${CODE}|${MARK})[\])][.:)]?\s+|(?:${CODE}|${MARK})[.:)]\s+|${LONG_CODE}\s+|[SPT]\d{1,3}\s+)+`)
const STEP_CODE_ANYWHERE = new RegExp(String.raw`\s*(?:\[${CODE}\]|\(${LONG_CODE}\))`, 'g')
const STEP_FILE = /\b[\w-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|jsonl|md|py|css|html|png|svg|yml|yaml|toml|sh|ps1|bat|txt|kt|swift|java|go|rs|c|h|cpp|cs|rb|php|sql|lock|log|env)\b/i
// Product names that look like file names ('Node.js', 'Next.js', 'D3.js', 'p5.js'), and dates.
const PRODUCT_JS = /\b(?:[A-Z][a-z]+|D3|p5)\.js\b/g
const DATE = /\b\d{4}[/.-]\d{1,2}[/.-]\d{1,2}\b/g
// Paths (drive, absolute, home, dot folders such as '.github/', three parts, backslashes),
// commit hashes (7 to 40 hex characters with a digit and a letter), numbers of seven digits or
// more, command options ('-v', '--watch') and code marks.
const STEP_UNREADABLE = /`|[A-Za-z]:[\\/]|(?:^|[\s(])(?:~|\.{1,2})?\/[\w.-]|(?:^|[\s(])\.[\w-]+\/|[\w.-]\/[\w.-]+\/|\\[\w.-]|\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b|\b\d{7,}\b|(?:^|\s)--?[A-Za-z]/
// A command line: a step that starts with a command-line tool and its argument ('git push
// origin main', 'Run npm install', 'npx tsc 돌리기'), or a well-known command anywhere ('빌드 후
// npm run build'). 'Fix git hooks' or 'Set up docker containers' read as words and stay.
const TOOLS = 'npm|npx|pnpm|yarn|bun|deno|git|gh|pip3?|uv|cargo|rustc|cmake|docker|kubectl|curl|wget|tsc|vite|adb|gradlew?|mvn|dotnet|pwsh|powershell|bash|cd|ls|rm|mv|cp|grep|rg|sed|awk|chmod|ssh|scp'
const STEP_COMMAND = new RegExp(String.raw`^(?:(?:Run|run|Running|running)\s+)?(?:${TOOLS})\s+[a-z@.~/-]`
  + String.raw`|\b(?:npm|pnpm|yarn|bun) (?:install|i|ci|run|test|start|build|publish|exec)\b|\bnpx [a-z@]`
  + String.raw`|\bgit (?:push|pull|commit|checkout|merge|rebase|reset|stash|add|status|log|diff|clone|fetch|cherry-pick|tag|switch|restore|branch|revert)\b`
  + String.raw`|\bdocker (?:run|build|compose|exec|push|pull)\b|\bpip3? install\b|\bcargo (?:build|run|test|add)\b`)
// Two path parts ('src/glasses', 'plugins/agent-watch', 'utils/format') where one part is a
// usual code folder or has a dot or an underscore; 'and/or', 'android/ios', 'x86/arm64' are words.
const CODE_DIRS = new Set(['src', 'lib', 'bin', 'docs', 'packages', 'plugins', 'scripts', 'bridge', 'dist', 'components', 'node_modules', 'tools', 'utils', 'routes', 'hooks'])
const slashPath = (line) =>
  [...line.matchAll(/\b([a-z][\w.-]*)\/([a-z][\w.-]*)/g)].some((m) => CODE_DIRS.has(m[1]) || CODE_DIRS.has(m[2]) || /[._]/.test(m[1] + m[2]))

// A task-list step as the glasses show it, or '' when it would not read as words.
export function readableStep(text) {
  const line = firstLine(typeof text === 'string' ? text : '').replace(STEP_CODE, '').replace(STEP_CODE_ANYWHERE, '').trim()
  if (!line) return ''
  // Product names and dates are not paths or file names.
  const probe = line.replace(PRODUCT_JS, 'X').replace(DATE, 'D')
  if (STEP_FILE.test(probe) || STEP_UNREADABLE.test(probe) || STEP_COMMAND.test(probe) || slashPath(probe)) return ''
  const shown = redact(line)
  return shown === line ? clip(line, MAX_STEP) : ''
}

// What is kept of a step: its first line, cut; nothing when it holds a secret (it would not be
// shown anyway, and state.json keeps nothing that redact() would mask).
const keptStep = (text) => {
  const line = firstLine(String(text ?? ''))
  return redact(line) === line ? clip(line, MAX_KEPT_STEP) : ''
}
// A Task-tool task as shown: its activeForm, else its subject ('text': kept by an earlier build).
const taskText = (task) => task?.active || task?.subject || task?.text || ''
// A long session keeps at most MAX_TASKS: finished ones go first, then pending ones, oldest
// first; tasks in progress stay.
function trimTasks(tasks) {
  for (const drop of ['completed', 'pending']) {
    for (const key of Object.keys(tasks)) {
      if (Object.keys(tasks).length <= MAX_TASKS) return tasks
      if (drop === 'completed' ? tasks[key].status === 'completed' : tasks[key].status !== 'in_progress') delete tasks[key]
    }
  }
  return tasks
}
const steps = (list, text, status) =>
  Array.isArray(list) ? list.map((item) => ({ text: keptStep(text(item)), status: String(status(item) ?? 'pending') })) : null

export function createStore({ now = () => Date.now() } = {}) {
  const sessions = new Map()
  // Sessions that ended lately, with when (the hook's start, else the bridge's clock): an event
  // of theirs that arrives after SessionEnd does not bring them back (applyHook).
  const ended = new Map()
  function forgetEnded() {
    for (const [id, at] of ended) if (ended.size > ENDED_MAX || now() - at > ENDED_MS) ended.delete(id)
  }
  let usage = { fiveHour: null, weekly: null, at: null, source: null }
  let version = 1
  const bump = () => {
    version += 1
    return true
  }

  function upsert(id, cwd) {
    let s = sessions.get(id)
    if (!s) {
      s = {
        id, cwd: cwd ?? '', project: projectName(cwd), title: '', state: 'idle',
        at: now(), startedAt: now(), prompt: '', answer: '', answerAt: null,
        notice: '', tool: '', unread: false, error: '', named: false,
        since: now(), steps: [], current: -1, tasks: {}, task: '', fresh: false, taskFresh: false,
      }
      sessions.set(id, s)
    }
    if (cwd && cwd !== s.cwd) {
      s.cwd = cwd
      s.project = projectName(cwd)
    }
    return s
  }

  // A session name (--name, /rename, or the app's own title) beats the first prompt line.
  function rename(s, name) {
    const title = clip(redact(firstLine(name)), MAX_TITLE)
    if (!title || (s.named && s.title === title)) return false
    s.title = title
    s.named = true
    return true
  }

  function set(s, state) {
    if (s.state !== state) s.since = now()
    s.state = state
    s.at = now()
    asksItself.delete(s)
  }
  // Sessions that ask for something themselves, as their own PermissionRequest hook said (it names the
  // helper when one asks): a helper that works meanwhile says nothing about it.
  const asksItself = new WeakSet()

  // The step the session's own list has in progress (kept text), '' when none. The list touched
  // last wins (a plan or todo list clears the task in front); each list shows only once touched
  // since the last request.
  function stepText(s) {
    if (s.taskFresh && s.task && s.tasks?.[s.task]?.status === 'in_progress') return taskText(s.tasks[s.task])
    if (!s.fresh) return ''
    return s.steps?.[s.current]?.status === 'in_progress' ? s.steps[s.current].text : ''
  }
  // over: the session's turn has ended, as a Stop hook that tells of its tasks said (behind: those tasks).
  const running = (s) => (s.over && s.state === 'done' ? s.behind.filter((task) => now() < endOfTask(task)).length : 0)
  // What its helpers ask for (the agent_id of the PermissionRequest hook, which is the id of the helper's
  // task at a turn's end: trial 2026-12-24). Such a request waits for the wearer whatever the session
  // itself does, so it stands beside the session's own state: { id, state, notice, at }, the newest last.
  const asking = (s) => s.asks?.at(-1)
  function settle(s, over) { // over(ask): it was answered, or its helper is gone
    const left = (s.asks ?? []).filter((ask) => !over(ask))
    const fewer = left.length < (s.asks?.length ?? 0)
    s.asks = left
    return fewer
  }
  // Still at work in the background: told of at the end of the last turn, or started since. (The helpers
  // of a workflow have ids of their own.)
  const atWork = (s, helper) => Boolean(s.behind?.some((task) => task.id === helper || task.type === 'workflow' || task.type === 'teammate'))
  // How many of its own tasks a session whose turn has ended still waits for.
  const behind = (s) => (asking(s) ? 0 : running(s))
  const shownState = (s) => asking(s)?.state ?? (behind(s) ? 'working' : s.state)
  // (Of a Codex conversation: the question it left while it works on; it has no task list.)
  const doing = (s) => (s.app === 'codex' ? s.asked ?? '' : behind(s) ? behindLine(behind(s)) : !s.over && ACTIVE.has(shownState(s)) ? readableStep(stepText(s)) : '')
  // A request that named no helper was answered. When the turn had ended (a helper asked), it is still over.
  const goOn = (s) => set(s, s.over ? 'done' : 'working')

  // A task-list call (PreToolUse, or PostToolUse for the Task tools whose ids come back in the
  // result). Returns true when the session's step changed. at: when its hook started, or null
  // (applyHook): a list call older than the last one applied is skipped, and so is an update of
  // a task older than that task's last one.
  function applyList(s, input, post, at = null) {
    if (input.agent_id) return false
    const name = input.tool_name
    const given = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {}
    const before = stepText(s)
    const older = (last) => at !== null && typeof last === 'number' && at < last
    if (!post && [PLAN_TOOL, WRAP_UP_TOOL, 'TodoWrite'].includes(name) && older(s.planAt)) return false
    if (!post && name === PLAN_TOOL) {
      const items = steps(given.items, (i) => (i && typeof i === 'object' ? i.content : i), (i) => i?.status)
      if (items) {
        s.steps = items
        s.current = items.findIndex((i) => i.status === 'in_progress')
      }
      if (given.advance === true) {
        const at = s.steps.findIndex((i) => i.status === 'in_progress')
        if (at !== -1) s.steps[at].status = 'completed'
        const next = s.steps.findIndex((i, k) => k > at && i.status === 'pending')
        if (next !== -1) s.steps[next].status = 'in_progress'
        s.current = next
      }
      for (const n of Array.isArray(given.done) ? given.done : []) if (s.steps[n - 1]) s.steps[n - 1].status = 'completed'
      if (Number.isInteger(given.start) && s.steps[given.start - 1]) {
        s.steps[given.start - 1].status = 'in_progress'
        s.current = given.start - 1
      } else if (s.steps[s.current]?.status !== 'in_progress') s.current = s.steps.findIndex((i) => i.status === 'in_progress')
      s.task = ''
      s.fresh = true
    } else if (!post && name === WRAP_UP_TOOL) {
      for (const step of s.steps) if (step.status === 'in_progress') step.status = 'completed'
      s.current = -1
    } else if (!post && name === 'TodoWrite') {
      const todos = steps(given.todos, (i) => i?.activeForm || i?.content, (i) => i?.status)
      if (!todos) return false
      s.steps = todos
      s.current = todos.findIndex((i) => i.status === 'in_progress')
      s.task = ''
      s.fresh = true
    } else if (post && name === 'TaskCreate') {
      const id = input.tool_response?.task?.id
      if (id === undefined || id === null || typeof id === 'object' || String(id) === '__proto__') return false
      // An update of the task can arrive first: it keeps its status, the names fill in.
      const was = Object.hasOwn(s.tasks ?? {}, String(id)) ? s.tasks[String(id)] : null
      const task = was
        ? { ...was, subject: was.subject || keptStep(given.subject), active: was.active || keptStep(given.activeForm) }
        : { subject: keptStep(given.subject), active: keptStep(given.activeForm), status: 'pending', ...(at === null ? {} : { at }) }
      s.tasks = trimTasks({ ...s.tasks, [String(id)]: task })
    } else if (post && name === 'TaskUpdate') {
      const id = given.taskId === undefined || given.taskId === null || typeof given.taskId === 'object' ? '' : String(given.taskId)
      if (!id || id === '__proto__') return false
      const known = Object.hasOwn(s.tasks ?? {}, id)
      if (known && older(s.tasks[id].at)) return false
      const task = { ...(known ? s.tasks[id] : { subject: '', active: '', status: 'pending' }) }
      if (at !== null) task.at = at
      if (typeof given.activeForm === 'string' && given.activeForm.trim()) task.active = keptStep(given.activeForm)
      if (typeof given.subject === 'string' && given.subject.trim()) task.subject = keptStep(given.subject)
      const was = task.status
      if (typeof given.status === 'string') task.status = given.status
      if (task.status === 'in_progress' && was !== 'in_progress') task.started = now()
      const tasks = { ...s.tasks }
      if (task.status === 'deleted') delete tasks[id]
      else tasks[id] = task
      s.tasks = trimTasks(tasks)
      if (task.status === 'in_progress' && s.tasks[id]) {
        s.task = id
        s.taskFresh = true
      } else if (s.task === id) {
        // Another task still in progress takes its place: the one started last.
        const going = Object.keys(s.tasks).filter((key) => s.tasks[key].status === 'in_progress')
        s.task = going.reduce((last, key) => (last && (s.tasks[last].started ?? 0) > (s.tasks[key].started ?? 0) ? last : key), '')
      }
    } else return false
    if (at !== null) {
      if (!post) s.planAt = at
      else s.taskAt = Math.max(s.taskAt ?? at, at)
    }
    return stepText(s) !== before
  }

  // What the session ran with last, as the hooks of its tool calls and turn ends say (seen with 2.1.358; its
  // start and a new prompt do not say it). A helper's calls name the helper's own, and an event that comes late
  // an older one: neither counts. No news by itself: it goes along with whatever the glasses are told next.
  function ranWith(s, input, when) {
    const model = modelName(input.model)
    if (!model || input.agent_id || (when !== null && typeof s.ranAt === 'number' && when < s.ranAt)) return
    Object.assign(s, { model, effort: effortLevel(input.effort?.level) })
    if (when !== null) s.ranAt = when
  }
  const ran = (s) => (s.model ? { model: s.model, ...(s.effort ? { effort: s.effort } : {}) } : {})

  // Applies one Claude Code hook input. Returns true when the snapshot changed.
  // at: when the hook that sent it started (bridge/config.mjs, AT_HEADER), null when not known.
  // Claude Code does not wait for the event hooks, so an event can arrive after a later one. An
  // event older than one already applied changes no state (a PreToolUse arriving after Stop would
  // show a finished session as working again); what it brings (its request line, a list call, the
  // answer) is kept when nothing newer replaced it. An event older than the session's end is dropped.
  // held: the bridge itself holds a request of this session (bridge/server.mjs, /permission): its
  // notice stands whatever the hook times say, until a newer event of the session.
  // holds(helper): the bridge still has a request of that helper open, and tells when the call it is for
  // has finished (bridge/approvals.mjs): another call of the helper that finishes says nothing.
  function applyHook(input, at = null, { held = false, holds = () => false } = {}) {
    const id = typeof input?.session_id === 'string' ? input.session_id : ''
    if (!id) return false
    const event = input.hook_event_name
    const when = typeof at === 'number' && Number.isFinite(at) ? at : null
    const endedAt = ended.get(id)
    // After its end only a new start (resume) brings a session back; anything else of it that
    // arrives then, even with a time a moment later (two hook processes started together can
    // read their start times the other way round), is part of the run that ended.
    if (endedAt !== undefined && when !== null && (when <= endedAt || (event !== 'SessionStart' && when <= endedAt + END_SLACK_MS))) return false
    if (event === 'SessionStart') ended.delete(id) // running again: its own events count from here
    if (event === 'SessionEnd') {
      // The last event of a run: it ends the session unless the session started again after it
      // (a late end of a session resumed since).
      if (when !== null && (sessions.get(id)?.startAt ?? -Infinity) > when) return false
      ended.set(id, when ?? now())
      forgetEnded()
      return sessions.delete(id) ? bump() : false
    }
    const s = upsert(id, input.cwd)
    const late = !held && when !== null && typeof s.eventAt === 'number' && when < s.eventAt
    const helper = typeof input.agent_id === 'string' ? input.agent_id.slice(0, MAX_ID) : ''
    // (Not an event of a helper: started before the turn's end and applied first, it would make that end late.)
    if (when !== null && !late && !helper) s.eventAt = Math.max(s.eventAt ?? when, when)
    if (event === 'SessionStart' && when !== null && !late) s.startAt = when
    const newer = (last) => when === null || typeof last !== 'number' || when >= last
    // Where the session's transcript is (for "이전 대화 읽기"). Stays on this PC: session() and
    // snapshot() leave it out.
    if (typeof input.transcript_path === 'string' && input.transcript_path) s.transcript = input.transcript_path
    ranWith(s, input, when)
    // What a helper asked is settled when it goes on to its next call (Claude Code 2.1.355 does not stop
    // the hook that waits here when the PC answers; calls it makes at once start together), and when it
    // gives its result in the turn it worked in.
    let settled = false
    // An event older than the request says nothing about it.
    const past = (ask) => when === null || ask.at === null || when >= ask.at
    if (helper && /^P(?:re|ost)ToolUse/.test(event)) {
      const from = (ask) => ask.at + (event === 'PreToolUse' ? AT_ONCE_MS : 0)
      if (event === 'PreToolUse' || !holds(helper)) settled = settle(s, (ask) => ask.id === helper && (when === null || ask.at === null || when > from(ask)))
    } else if (event === 'PostToolUse' && typeof input.tool_response?.agentId === 'string') {
      const launched = input.tool_response.agentId.slice(0, MAX_ID)
      const listed = s.over && !(when !== null && typeof s.answerFrom === 'number' && when > s.answerFrom) // by the end of its turn
      if (input.tool_response.status !== 'async_launched') settled = settle(s, (ask) => ask.id === launched)
      // Started in the background: it goes on asking when the user says more in mid-turn. (A turn's end
      // lists them all. Stopping the turn ends them too, without an event: the hook that waits here is
      // stopped with them. Trial 2026-12-24, 2.1.355.)
      else if (!listed && !s.behind?.some((task) => task.id === launched)) s.behind = [...(s.behind ?? []), { id: launched, type: 'subagent', since: now() }].slice(-MAX_BEHIND)
    }
    switch (event) {
      case 'SessionStart':
        if (late) return input.session_title && rename(s, input.session_title) ? bump() : false
        if (input.source === 'startup' || input.source === 'clear') Object.assign(s, { steps: [], current: -1, tasks: {}, task: '', fresh: false, taskFresh: false })
        if (input.session_title) rename(s, input.session_title)
        // (A compaction ends none of its helpers and none of its own work.)
        if (input.source === 'compact' && running(s)) break
        // Opened again (Claude Code reopens the sessions it had when it starts again, after an update
        // say): a finished one is still finished, with its answer, read or not, from when it finished
        // (owner 2026-12-26: "쉬는중이아니라 대기중인데 다 쉬는중으로나온다"). What it was doing went
        // with the process that did it. (Anything newer than this start would have made it late.)
        if (input.source === 'resume') {
          s.openedAt = now()
          if (s.state !== 'done') set(s, 'idle')
        } else if (s.state !== 'working' && !(input.source === 'compact' && s.state === 'done')) set(s, 'idle')
        if (input.source !== 'compact') Object.assign(s, { behind: [], asks: [] })
        if (!asking(s)) s.over = false
        break
      case 'UserPromptSubmit': {
        // Claude Code also sends this when a notice wakes the session (a background task ended,
        // a hook's feedback; seen 2026-12-06). That is not what the user asked: the title and
        // the request line stay, except that a pick on the glasses is shown as the request.
        const notice = /^\s*<task-notification>/.test(input.prompt ?? '')
        // (bridge/i18n.mjs: the line of a pick, of a phrase sent from the glasses, or of the
        // request for phone input, '안경 요청: 폰에서 직접 입력' in either language)
        const picked = notice ? glassesLine(input.prompt) : null
        const line = notice ? (picked ? (picked.kind === 'phone' ? PHONE_REQUEST : clip(redact(`${picked.kind === 'say' ? '안경 말' : '안경 답'}: ${picked.text}`), MAX_TITLE)) : s.prompt) : clip(redact(firstLine(input.prompt)), MAX_TITLE)
        if (input.session_title) rename(s, input.session_title)
        if (!s.title && line && !notice) s.title = line
        // The newest request's line, whatever order the events came in.
        if (newer(s.promptAt)) {
          s.prompt = line
          if (when !== null) s.promptAt = when
        }
        // A new request (typed, or picked on the glasses): the last step belongs to the old one
        // until the list is touched again (a list call that came before it in time but arrived
        // first is this request's). Other notices (a background task ended) are not.
        if (!notice || picked) {
          if (newer(s.planAt)) s.fresh = false
          if (newer(s.taskAt)) s.taskFresh = false
        }
        if (late) return bump()
        s.notice = ''
        s.error = ''
        s.unread = false
        s.over = false
        // The notice names the task that ended, in its first line (the result below it may quote another
        // notice); a helper that still works still asks. A request typed by the user ends what a helper
        // of the running turn asked.
        const gone = notice ? /^\s*<task-notification>\s*<task-id>([\w-]+)<\/task-id>/.exec(input.prompt)?.[1]?.slice(0, MAX_ID) : null
        settle(s, (ask) => past(ask) && (notice ? ask.id === gone : !atWork(s, ask.id)))
        if (gone && s.behind) s.behind = s.behind.filter((task) => !(HELPERS.has(task.type) && task.id === gone))
        set(s, 'working')
        break
      }
      case 'PreToolUse':
        if (late) return applyList(s, input, false, when) || settled ? bump() : false
        if (s.over && helper) { // at work behind the ended turn
          if (s.state === 'approval' || s.state === 'waiting') goOn(s) // a request that named no helper
          else if (!settled) return false
          break
        }
        if (helper && asksItself.has(s)) {
          if (!settled) return false
          break
        }
        s.over = false
        applyList(s, input, false, when)
        s.tool = toolSummary(input.tool_name, input.tool_input)
        if (s.state !== 'working') set(s, 'working')
        else s.at = now()
        break
      case 'PostToolUse':
      case 'PostToolUseFailure': {
        const stepChanged = event === 'PostToolUse' && applyList(s, input, true, when) && s.state === 'working'
        if (!late && !helper) s.over = false // its own call: a Stop hook sent it on
        if (!late && (s.state === 'approval' || s.state === 'waiting') && !(helper && asksItself.has(s))) goOn(s)
        else if (!stepChanged && !settled) return false // nothing visible changed; avoid waking every glasses poll
        break
      }
      case 'Notification': {
        if (late) return false
        const type = input.notification_type ?? ''
        const message = clip(redact(firstLine(input.message)), 200)
        const asks = type === 'permission_prompt' ? 'approval' : type === 'agent_needs_input' || type === 'elicitation_dialog' ? 'waiting' : null
        if (asks && helper) {
          settle(s, (ask) => ask.id === helper)
          s.asks.push({ id: helper, state: asks, notice: message, at: when })
          s.since = s.at = now()
          break
        }
        // Claude Code tells of the same request again some seconds later, without the helper's id.
        if (asks && !held && asking(s)) return false
        if (held) s.over = false // the session itself asks: a Stop hook sent it on
        const itself = asks && (held || asksItself.has(s)) // (said again some seconds later)
        if (type === 'permission_prompt') {
          s.notice = message
          set(s, 'approval')
        } else if (type === 'idle_prompt') {
          if (s.state === 'done') return false
          s.notice = message
          set(s, 'waiting')
        } else if (type === 'agent_needs_input' || type === 'elicitation_dialog') {
          s.notice = message
          set(s, 'waiting')
        } else {
          return false // auth, quota and other notices do not change the session list
        }
        if (itself) asksItself.add(s)
        break
      }
      case 'Stop':
        // The newest turn's answer (a late Stop of an earlier turn leaves a newer one).
        if (newer(s.answerFrom)) {
          s.answer = clip(redact(plainText(input.last_assistant_message ?? '')), MAX_ANSWER)
          s.answerAt = now()
          if (when !== null) s.answerFrom = when
        }
        if (late) return bump()
        s.unread = true
        s.notice = ''
        s.over = Array.isArray(input.background_tasks)
        s.behind = s.over ? keptBehind(input.background_tasks, s.behind, now()) : []
        settle(s, (ask) => past(ask) && !atWork(s, ask.id))
        set(s, 'done')
        break
      case 'StopFailure':
        if (late) return false // a newer event: the session went on after it
        s.error = FAILURE[input.error] ?? clip(redact(firstLine(input.error_details ?? input.error ?? '알 수 없는 오류')), 200)
        s.unread = true
        s.over = false
        settle(s, (ask) => past(ask) && !atWork(s, ask.id))
        set(s, 'done')
        break
      default:
        return false
    }
    return bump()
  }

  // A session opened again of which the end is not known here (it left the list after STALE_MS, it was
  // closed, or its turn ended while no bridge ran): finished, with the answer its transcript ends with
  // (bridge/history.mjs, endBefore). Read: nobody can tell, and it is no news. Not when anything came
  // of it since it was opened.
  function finished(id, { answer, at }) {
    const s = sessions.get(id)
    if (!s || s.app === 'codex' || s.state !== 'idle' || typeof s.openedAt !== 'number') return false
    if (typeof s.eventAt === 'number' && typeof s.startAt === 'number' && s.eventAt > s.startAt) return false
    Object.assign(s, { answer: clip(redact(plainText(answer)), MAX_ANSWER), answerAt: at, unread: false, error: '', notice: '', state: 'done', at, since: at })
    return bump()
  }

  // Status-line input from Claude Code (rate_limits arrive only for Pro/Max plans,
  // after the session's first API response).
  function applyStatus(input) {
    // The status line also carries the session name (custom or the app's own title).
    let renamed = false
    const id = typeof input?.session_id === 'string' ? input.session_id : ''
    if (id && input.session_name && sessions.has(id)) renamed = rename(sessions.get(id), input.session_name)
    const limits = input?.rate_limits
    if (!limits || typeof limits !== 'object') return renamed ? bump() : false
    const window = (w) =>
      w && typeof w.used_percentage === 'number'
        ? { percent: Math.round(w.used_percentage), resetsAt: typeof w.resets_at === 'number' ? w.resets_at * 1000 : null }
        : null
    const changed = setUsage({ fiveHour: window(limits.five_hour), weekly: window(limits.seven_day) }, 'status line')
    return changed || renamed ? bump() : false
  }

  // Usage from Claude Code's /usage command (bridge/usage.mjs), polled every few minutes while
  // the glasses watch. Always a new version, so the glasses' "N분 전 갱신" stays true.
  function applyUsage(next) {
    setUsage({ fiveHour: next?.fiveHour ?? null, weekly: next?.weekly ?? null }, 'usage command')
    return bump()
  }

  // Records the newest windows; true when what the glasses show changed (the 'updated' age
  // is refreshed without waking every poll).
  function setUsage(next, source) {
    const same = JSON.stringify(next) === JSON.stringify({ fiveHour: usage.fiveHour, weekly: usage.weekly })
    usage = { ...next, at: now(), source }
    return !same
  }

  // The Codex app's conversations as their records show them (bridge/codex.mjs): all of them each
  // time, so one that is not among them any more leaves the list (prune leaves them alone). They
  // have no hooks: their times are the record's own, not this bridge's clock. since: when they were
  // looked at before, null for the first look since the bridge started or the setting was turned on.
  // A turn of a conversation not known here is news only when it ended after that.
  function applyCodex(views, { since = null } = {}) {
    const listed = new Set(views.map((v) => v.id))
    let changed = false
    for (const [id, s] of sessions) if (s.app === 'codex' && !listed.has(id)) changed = sessions.delete(id) || changed
    for (const v of views) {
      const before = sessions.get(v.id)
      if (before && before.app !== 'codex') continue
      const s = upsert(v.id, v.cwd)
      s.app = 'codex'
      const shown = () => JSON.stringify([s.title, s.project, s.state, s.unread, s.notice, s.prompt, s.answer, s.error, s.turn, s.asked, s.model, s.effort])
      const was = before ? shown() : ''
      const ended = v.state !== 'working'
      const state = v.state === 'working' ? (v.still ? 'idle' : 'working') : v.state === 'stopped' ? 'idle' : 'done'
      const news = state === 'done' && (before ? s.turn !== v.turn || s.state !== 'done' : since !== null && v.at > since)
      s.prompt = clip(redact(firstLine(v.prompt.slice(0, MAX_TITLE * 100))), MAX_TITLE) // (each time: never all of a pasted file)
      if (v.title) rename(s, v.title)
      else if (!s.title) s.title = s.prompt
      // (An answer is cleaned once: megabytes of it take a fifth of a second.)
      if (ended && (!before || s.turn !== v.turn || s.answerAt !== v.at)) {
        s.answer = withAsks(redact(plainText(v.answer.slice(0, MAX_ANSWER * 10))), v.asks ?? [])
        s.answerAt = v.at
      }
      s.error = v.state === 'failed' ? CODEX_FAILURE[v.error?.kind] ?? (clip(redact(firstLine(v.error?.message)), 200) || '알 수 없는 오류') : ''
      s.notice = v.still ? STILL : ''
      Object.assign(s, { model: modelName(v.model), effort: effortLevel(v.effort) })
      s.asked = state === 'working' && v.asks?.length ? clip(askedText(v.asks.at(-1).title), MAX_STEP) : '' // it goes on working meanwhile
      s.unread = news || (state === 'done' && s.unread)
      if (s.state !== state || s.turn !== v.turn || !before) s.since = v.startedAt ?? v.at
      Object.assign(s, { state, turn: v.turn, at: v.at })
      if (!before || shown() !== was) changed = true
    }
    return changed ? bump() : false
  }

  // The title the app shows, read from the session's transcript (bridge/title.mjs).
  function applyTitle(id, title) {
    const s = sessions.get(id)
    return s && title && rename(s, title) ? bump() : false
  }
  const named = (id) => Boolean(sessions.get(id)?.named)

  // A permission request was answered on the glasses: show the session as working again at once.
  function resume(id) {
    const s = sessions.get(id)
    if (!s || (s.state !== 'approval' && s.state !== 'waiting')) return false
    s.notice = ''
    goOn(s)
    return bump()
  }

  // The closing question of a finished turn was answered on the glasses: the hook is about to
  // wake the session, so show it as working at once.
  function wake(id) {
    const s = sessions.get(id)
    if (!s || s.state === 'working') return false
    s.notice = ''
    s.unread = false
    s.over = false
    set(s, 'working')
    return bump()
  }

  // A helper's request, held by the bridge, was answered (on the glasses, or on the PC: its hook ended).
  function helperAnswered(id, helper) {
    const s = sessions.get(id)
    return s && settle(s, (ask) => ask.id === helper) ? bump() : false
  }
  const helperAsks = (id, helper) => Boolean(sessions.get(id)?.asks?.some((ask) => ask.id === helper))

  function markSeen(id) {
    const s = sessions.get(id)
    if (!s || !s.unread) return false
    s.unread = false
    return bump()
  }

  function markAllSeen() {
    let changed = false
    for (const s of sessions.values()) {
      if (s.unread) {
        s.unread = false
        changed = true
      }
    }
    return changed ? bump() : false
  }

  // The last sign of a session: what it did, or that it was opened again (`at` stays when it finished).
  const lastSeen = (s) => Math.max(s.at ?? 0, s.openedAt ?? 0)
  const seenAt = (id) => (sessions.has(id) ? lastSeen(sessions.get(id)) : 0)

  let looked = now() // (load() tells of what ended before)
  function prune() {
    let changed = false
    for (const [id, s] of sessions) {
      if (s.app !== 'codex' && now() - lastSeen(s) > STALE_MS) changed = sessions.delete(id) || changed
    }
    // Work that no longer counts since the last look: no event says so, and the glasses have to be told.
    const before = looked
    looked = now()
    for (const s of sessions.values()) if (s.over && s.behind.some((task) => endOfTask(task) > before && endOfTask(task) <= looked)) changed = true
    forgetEnded()
    return changed ? bump() : false
  }

  // A finished session already read on the glasses needs nothing: it sorts after the working ones.
  // Within a group the session that entered its state last comes first. Not its last tool call:
  // working sessions would swap places under the glasses' cursor every few seconds.
  const rank = (s) => (shownState(s) === 'done' && !s.unread ? STATE_ORDER.indexOf('working') + 0.5 : STATE_ORDER.indexOf(shownState(s)))

  // What the glasses poll: no answer text (that is fetched per session).
  function snapshot() {
    const list = [...sessions.values()]
      .sort((a, b) => rank(a) - rank(b) || (b.since ?? b.at) - (a.since ?? a.at))
      .map((s) => {
        const { id, project, title, at, unread, tool, prompt, error, app } = s
        return { id, project, title, state: shownState(s), at, unread, notice: asking(s)?.notice ?? s.notice, tool, prompt, error, doing: doing(s), ...(behind(s) ? { behind: behind(s) } : {}), ...(app ? { app } : {}), ...ran(s) }
      })
    return { version, now: now(), sessions: list, usage: { fiveHour: usage.fiveHour, weekly: usage.weekly, at: usage.at } }
  }

  function session(id) {
    const s = sessions.get(id)
    if (!s) return null
    const { transcript, steps: _steps, current, tasks, task, fresh, taskFresh, since, eventAt, startAt, promptAt, answerFrom, planAt, taskAt, turn, asked, over, behind: _behind, asks, openedAt, model, effort, ranAt, ...rest } = s
    const shown = { ...rest, ...ran(s) }
    if (!behind(s)) return { ...shown, state: shownState(s), notice: asking(s)?.notice ?? s.notice, doing: doing(s) }
    // Its last answer can be read meanwhile. Plugins up to 1.2 show of a working session only its request
    // and its last tool call: they get the answer in the place of that call.
    return { ...shown, state: 'working', doing: doing(s), behind: behind(s), tool: s.answer || s.tool }
  }
  const transcript = (id) => sessions.get(id)?.transcript ?? null
  // The last turn of a Codex conversation (null: not known); undefined for any other session.
  const codexTurn = (id) => (sessions.get(id)?.app === 'codex' ? sessions.get(id).turn ?? null : undefined)
  // When the session's newest prompt started (its hook's time: a typed prompt or a notice that woke
  // it), -Infinity when none with a time is known; null when the session is not in the list (ended,
  // dropped, never seen). Kept across restarts (save, load): for a turn held again after one
  // (bridge/server.mjs, heldAgain).
  function promptStart(id) {
    const s = sessions.get(id)
    if (!s) return null
    return typeof s.promptAt === 'number' ? s.promptAt : -Infinity
  }

  // Persistence across bridge restarts.
  function save() {
    // What runs behind the turns stands apart: an older PC program put back would send fields of a session
    // it does not know on to the phone, and it writes this file without them.
    const behindTurns = []
    const opened = {} // (apart for the same reason)
    const models = {}
    const list = [...sessions.values()].map(({ over, behind: tasks, asks, asked, openedAt, model, effort, ranAt, ...s }) => {
      if (over || asks?.length || tasks?.length) behindTurns.push({ id: s.id, over: Boolean(over), behind: tasks ?? [], asks: asks ?? [] })
      if (typeof openedAt === 'number') opened[s.id] = openedAt
      if (model) models[s.id] = { model, effort, ...(typeof ranAt === 'number' ? { at: ranAt } : {}) }
      return s
    })
    return { savedAt: now(), sessions: list, usage, behindTurns, opened, models }
  }
  function load(data) {
    if (!data || !Array.isArray(data.sessions)) return
    for (const saved of data.sessions) {
      const openedAt = Number.isFinite(data.opened?.[saved?.id]) ? Math.min(data.opened[saved.id], now()) : undefined
      if (!saved?.id || now() - lastSeen({ at: saved.at, openedAt }) > STALE_MS) continue
      const { over: _over, behind: _behind, asks: _asks, openedAt: _openedAt, model: _model, effort: _effort, ranAt: _ranAt, ...s } = saved // (these come from behindTurns, opened and models, read with care)
      if (openedAt !== undefined) s.openedAt = openedAt
      const last = Object.hasOwn(data.models ?? {}, s.id) ? data.models[s.id] : null
      if (typeof last?.model === 'string') Object.assign(s, { model: clip(last.model, MAX_MODEL), effort: effortLevel(last.effort), ...(Number.isFinite(last.at) ? { ranAt: last.at } : {}) })
      // Saved by an older bridge: no task list yet.
      sessions.set(s.id, { steps: [], current: -1, tasks: {}, task: '', fresh: false, taskFresh: false, since: s.at ?? now(), ...s })
    }
    for (const kept of Array.isArray(data.behindTurns) ? data.behindTurns : []) {
      const s = sessions.get(kept?.id)
      if (s) Object.assign(s, { over: kept.over === true, behind: readBehind(kept.behind, now()), asks: readAsks(kept.asks, now()) })
    }
    if (data.usage) usage = data.usage
    looked = now()
    bump()
  }

  return { applyHook, finished, seenAt, applyStatus, applyUsage, applyTitle, applyCodex, codexTurn, named, resume, wake, helperAnswered, helperAsks, touch: bump, markSeen, markAllSeen, prune, snapshot, session, transcript, promptStart, save, load, version: () => version }
}
