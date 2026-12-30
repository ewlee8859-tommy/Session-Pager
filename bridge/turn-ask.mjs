// Turn-end questions for the glasses.
// When a turn ends with a question, the background Stop hook (bridge/stop-hook.mjs) asks the
// bridge and waits. A pick on the glasses goes back to the session as that hook's one line of
// text, which wakes the idle session (`asyncRewake`, exit code 2). Nothing is ever answered
// without a tap on the glasses.
import { lines } from './i18n.mjs'
import { clip, plainLines, plainText, redact } from './state.mjs'

// The desktop app's "next step" box is this tool call: its question and its reply buttons.
export const WRAP_UP = 'mcp__ccd_turn__wrap_up'
// Offered when the question comes with no reply buttons (a terminal session, or plain text).
export const QUICK_REPLIES = lines('ko').quick
export const quickReplies = (lang) => lines(lang).quick
export const MAX_OPTIONS = 6
export const MAX_CHOICES = 9 // of a Codex question: a choice list on the glasses stays within 20 rows (screens.ts)
const MAX_QUESTION = 200 // characters shown on the glasses
const MAX_CONTEXT = 600 // characters of the answer shown before a plain-text question

const str = (value) => (typeof value === 'string' ? value.trim() : '')

// What one wrap_up call asks. Reply buttons carry a label; app buttons (commit, create a PR and
// so on) carry an `action` that only the desktop app itself can run.
export function wrapUpAsk(toolInput) {
  let actions = toolInput?.actions
  if (typeof actions === 'string') {
    try {
      actions = JSON.parse(actions)
    } catch {
      actions = []
    }
  }
  const list = Array.isArray(actions) ? actions.filter((a) => a && typeof a === 'object') : []
  return {
    ask: str(toolInput?.ask),
    recap: str(toolInput?.recap),
    labels: list.filter((a) => !str(a.action)).map((a) => str(a.label)).filter(Boolean).slice(0, MAX_OPTIONS),
    appButtons: list.filter((a) => str(a.action)).length,
  }
}

// Turn-end questions the glasses never answer: a "yes" there would start what the glasses may
// not approve as a command either (bridge/rules.mjs). Matched in the question, its choices and
// the text shown above it: "go ahead?" asks about whatever that text says.
// Wide on purpose, like the command list: add to it, do not narrow it lightly.
// --- What only the PC answers: a release, a push, a merge -----------------------------------------
// A list of words, not a reader of sentences (review 16). The sentence reader of review 15 (verbs,
// particles, classes of nouns), fitted to no error on 1,798 sentences, missed 312 of 655 risky asks
// and refused 486 of 893 harmless ones among 1,584 new red-team sentences: it decided by what it
// could not read. No list of words is complete either. A release, push or merge command that a
// glasses answer starts is stopped by its own guard in the bridge, so this list decides only
// whether a question is shown on the glasses (and whether a stored phrase may go), and when in
// doubt it keeps the question on the PC. A text asks for one when it names:
//  - a strong word, anywhere: 배포, 출시, 릴리스, 푸시, 병합, deploy, publish, a store's name, 테스터 …;
//  - a weak place (스토어, 서버, 베타, main, 원격, origin, Even Hub, the users …) with an action that
//    puts something there, in one sentence or in a bare question right after it ("main에는 아직
//    없습니다. 반영할까요?"); each kind of place has its own actions (a server is deployed to; a
//    request sent to it is no release);
//  - a release thing (빌드, 버전, ehpk, 커밋 …) anywhere, with a verb that puts something out, unless
//    that very verb puts it on a device at hand ("에뮬레이터에 새 빌드를 올려 볼까요?" asks no release)
//    or puts a picture or a record;
//  - a branch, or main by name, anywhere, with a verb that makes two into one anywhere (합칠까요).
// The reply buttons of a "next step" box are read with its question too ("어디에 올릴까요?" and
// "스토어").
// A few compounds with another meaning (푸시 알림, 메인 화면, main 함수, 로컬 서버, 릴리스 노트 …)
// are taken out first, and only their risky word goes: a sentence that also names another risky
// word is still refused. Every pattern is an alternation of words tried once per text or once per
// sentence, with bounded gaps, so the time grows with the length of the text only (review 14: a
// pattern that could start anywhere in a run of spaces took seconds).

// NFKC folds the forms that could hide a word: ｐｕｓｈ, ⓜⓐⓘⓝ, ㅂㅐㅍㅗ (배포), ﬆ. A character
// whose folded form is longer than two letters (…, ½, ⑴, ㎒) is a symbol that hides no word,
// and folding it could make a text many times longer (ﷺ alone is 18 letters): it is a space first,
// so a folded text is at most twice as long and the time stays bounded. LONG_FORMS holds them with
// the blocks around them (number forms, enclosed and squared signs, Arabic ligatures); the tests
// check every code point.
const LONG_FORMS = /[\u00bc-\u00be\u0385\u0f77\u0f79\u1fc1\u1fcd-\u1fcf\u1fdd-\u1fdf\u1fed\u1fee\u2026\u2034\u2037\u2057\u2100\u2101\u2105\u2106\u2121\u213b\u2150-\u218f\u222d\u2230\u2474-\u24b5\u2a0c\u2a74\u2a76\u3200-\u33ff\ufb03\ufb04\ufb2c\ufb2d\ufb50-\ufdff\ufe19\u{1d15e}-\u{1d1c0}\u{1f100}-\u{1f2ff}]/gu
// Combining marks, format characters and the other invisible letters (a zero-width space, a soft
// hyphen, a word joiner, a Hangul filler) hide a word without showing: "púsh", and 배포 or push
// with a zero-width space or a soft hyphen inside. They go before NFKC, which also keeps it fast:
// NFKC sorts a run of marks of two classes in time that grows with the square of its length
// (300,000 marks took 16 s, review 16). NFKC itself makes a few: the half-width voiced sound
// marks of katakana become combining marks ("pﾞush" is "p゙ush"), and a half-width Hangul filler
// becomes an invisible one. They are of one class, which needs no sorting, and they go after NFKC
// too; the tests check every code point. Such a mark between the jamo of one syllable kept them
// from joining (U+1107 U+FF9E U+1162 포, 배포 written in jamo, stayed ㅂ and ㅐ apart, which no word
// matches), so the jamo are joined again once the marks are gone (NFC; the text holds no marks by
// then, so it stays linear).
const HIDDEN = /[\p{M}\p{Cf}\p{Default_Ignorable_Code_Point}]+/gu
export const foldText = (raw) => String(raw).replace(LONG_FORMS, ' ').replace(HIDDEN, '').normalize('NFKC').replace(HIDDEN, '').normalize('NFC')

// Markdown marks hide no word ("`push`를", "**배포**", "_main_"). A mark before a Korean letter
// goes without a space, so a particle stays on its word ("`main`에" is "main에"). The letter after a
// run is looked at once, by hand: a lookahead after the run would try every shorter run again.
const MARKS = /[`*_~]+/g
const unmark = (text) => text.replace(MARKS, (run, at) => (/[가-힣]/.test(text[at + run.length] ?? '') ? '' : ' '))
// 비공개 or Private lifted, which makes it public: a verb that lifts, ends or removes it (풀다, 해제,
// 해지, 취소, 중단, 그만두다, 없애다, 끝내다, 끄다) or 공개로 up to 24 letters on (about four words) in the
// same clause, whatever is named on the way (비공개 상태를 해제할까요, 비공개 처리를 풀까요, 저장소를 비공개에서
// 풀까요, 비공개 설정을 끌까요, 비공개 설정을 없앨까요, 비공개로 되어 있는 저장소 설정을 풀까요). Not a
// solution (풀이), a drag (끌어) or a thing taken out (꺼내); a clause ends at a comma or a word that
// ends one (…하고, …해서, …하면).
const LIFTED = String.raw`(?:[^\s.?!\n,;]|\s(?<!(?:고|니|면|며|지만|(?<!에)서)\s)){0,24}?(?:풀(?!이)|해제|해지|취소|중단|그만|없[애앨앴]|끝[내낼냈]|끄(?!집)|끌(?!어)|꺼(?![내낼냅냈])|껐|(?<!비)공개로)`
// Compounds with another meaning. Each entry removes only the risky word of the compound.
const SAFE = [
  // A push notification (and a push-up, and a test push sent to try one) is no push of code.
  /(?<=(?:시험|테스트|\btest)\s?)(?:푸시|푸쉬|push\b)|(?:푸시|푸쉬|\bpush)(?=\s?(?:알림|메시지|메세지|토큰|권한|업(?![가-힣])|notifications?\b|messages?\b|tokens?\b|-?ups?\b))/giu,
  // The main screen of an app and its parts.
  /(?:(?<![가-힣])메인|\bmain)(?=\s?(?:화면|페이지|메뉴|탭|screens?\b|pages?\b|menus?\b|tabs?\b|activity\b))/giu,
  // Code named main: a function, a thread, a file.
  /\bmain(?=\s?(?:함수|스레드|메서드|루프|\(|functions?\b|threads?\b|methods?\b|loop\b)|\.(?:m?[jt]sx?|py|go|rs|kt|java|c|cpp|cs|swift|dart)\b)/giu,
  // A server at hand: local, for development or tests, the bridge's own, or one on a port number.
  /(?<=(?:로컬|개발|테스트|브리지|목|\blocal|\bdev|\btest|\bbridge|\bmock|\blocalhost|\bvite|\b\d{2,5})\s?)(?:서버|server\b)/giu,
  // A browser's or a tool's console shows logs; it is not a store's console.
  /(?<=(?:브라우저|개발자\s?도구|웹뷰|시뮬레이터|브리지|크롬|자바스크립트|\bbrowser|\bdevtools|\bwebview|\bchrome|\bjs)\s?)(?:콘솔|console\b)/giu,
  // An app's state store (zustand, Redux …) is no app store.
  /(?<=(?:상태|\bzustand|\bredux|\bpinia|\bvuex|\bmobx|\bstate)\s?)(?:스토어|stores?\b)/giu,
  // A web origin (CORS, an allowed origin) is no git remote.
  /(?<=(?:CORS|허용(?:된|할)?|\ballowed|\bcross)\s?)origins?\b/giu,
  // Release notes are text about a release, not one (they are a release thing, below).
  /(?:릴리[스즈]|\brelease)(?=\s?(?:노트|notes?\b)|-notes\b)/giu,
  // A shipping address (or cost, fee …) is no shipping of software.
  /\bshipping(?=\s(?:address|addresses|cost|costs|fee|fees|label|labels|method|methods|options?|zones?|info)\b)/giu,
  // An array's or a router's push method ("items.push(x)", "router.push") is no git push.
  /(?<=[\w)\]]\.)push\b|\bpush(?=\()/giu,
  // A record about a release thing or place (빌드 로그, 서버 로그, 버전 번호, 업데이트 주기, 베타 테스트
  // 결과, 커밋 목록) is a record, shown in the chat every day; the thing itself goes nowhere (결과물, the
  // output of a build, is the thing). But a value, a state or the settings of what is live (프로덕션
  // 설정값, 운영 서버 설정값) are what a change there changes: the live place stays, also as the 서버
  // of 운영 서버.
  /(?<!(?:스테이징|운영|프로덕션|\bstaging)\s?)(?:(?!(?:스테이징|운영|프로덕션|\bstaging)\s?(?:(?:서버|콘솔|\bserver|\bconsole)\s?)?(?:설정\s?)?(?:값|상태|정보))(?:스테이징|운영|프로덕션|베타|빌드|버전|서버|콘솔|스토어|플러그인|업데이트|패키지|커밋|\bstaging|\bbeta|\bbuild|\bversion|\bserver|\bconsole|\bplugin|\bcommit)\s?){1,3}(?=(?:테스트\s?|변경\s?|설정\s?)?(?:로그|내역|사항|결과(?!물)|값|요약|그래프|통계|기록|목록|피드백|응답|예시|차이|비교|상태|시간|주기|간격|오류|에러|경고|실패|표기|정보|별|번호|코드|logs?\b|results?\b|history\b|stats?\b|times?\b|errors?\b|failures?\b|status\b|feedback\b|numbers?\b|codes?\b))/giu,
  // A dependency's version (a library, the SDK, npm, Gradle) and a minimum or required version:
  // raising it changes the code or a requirement only.
  /(?<=(?:최소|최대|지원|요구|라이브러리|의존성|디펜던시|타깃|타겟|\bdependency|\bdependencies|\bsdk|\bgradle|\bkotlin|\bagp|\bnode|\bnpm|package\.json|\btarget\s?sdk|\bmin\s?sdk|\bcompile\s?sdk)\s?)버전|\bnpm(?=\s?버전)/giu,
  // Exporting a picture or a file ("피처 그래픽을 내보낼까요?", "PNG로 내보낼까요?") is no release.
  /(?<=(?:그래픽|스크린샷|이미지|사진|시안|그림|파일|\bPNG|\bJPE?G|\bPDF|\bSVG|\bGIF|\bAPK)\s?(?:[을를]|으?로)?\s?)내보[내낼냅냈]/giu,
  // Moving something up on a screen ("홈 위로 올릴까요?").
  /(?<=(?:위로|위쪽으로|상단으로)\s?)올[리려릴립렸]/giu,
  // Even Hub's documents and SDK are read, not released to; but a sentence that also uploads,
  // submits, registers or posts goes to Even Hub, however it says it follows them (가이드대로 올릴까요,
  // 가이드에 맞춰 제출할까요, 가이드를 보고 올릴까요, "submit it as the Even Hub guide says"): the verb is
  // looked for before and after in the sentence. A setting made as they say (문서대로 허용 목록을
  // 반영할까요, 문서대로 app.json을 고칠까요) stays in the code.
  /Even\s?Hub(?=\s?(?:문서|SDK|docs?\b|예제|가이드|guide))(?<!(?:올[리려릴립렸]|업로드|제출|등록|게시|\bupload|\bsubmi|\bpublish)[^.?!\n]{0,40}Even\s?Hub)(?![^.?!\n]{0,40}?(?:올[리려릴립렸]|업로드|제출|등록|게시|\bupload|\bsubmi|\bpublish))/giu,
  // Launching a device at hand or the app on one, and a launch time or screen. The device is in
  // the same clause: not after and, then, after, before, so, or, but, a word that starts another
  // clause (once, when, while, until, if, unless, because), a comma or a semicolon ("Launch the new
  // version and check it on the device?", "Should I launch it or test it on the emulator first?",
  // "Launch the update once the device tests pass?" launch the new version).
  /\b(?:re)?launch(?:es|ed|ing)?\b(?=(?:(?!\b(?:and|then|after|before|so|or|but|once|when|while|until|if|unless|because)\b)[^.?!\n,;]){0,40}\b(?:emulators?|simulators?|avds?|devices?)\b|\s(?:time|screen|config|options?|args?|mode|activity|intent|icon|speed)s?\b)|(?<=\b(?:cold|warm|first|app)\s)launch\b|\blauncher\b/giu,
  // An integration test (통합 테스트, an integration suite) is a kind of test, not two branches made
  // one: "work 브랜치에 커밋했습니다. 통합 테스트를 돌릴까요?" merges nothing. Only 통합 and integration go.
  /통합(?=\s?(?:테스트|시험|검증|(?:개발\s?)?환경))|\bintegration(?=[\s-](?:tests?|testing|suites?|environments?|checks?)\b)/giu,
  // The evenhub commands that put nothing out: pack, the QR code for one's own glasses, login.
  /\bevenhub(?=\s(?:pack|qr|init|whoami|login|help|--help|-h|--version)\b)/giu,
  // Remote access (Claude Code's remote control and sessions, a remote connection or debugging)
  // is no git remote.
  /원격(?=\s?(?:제어|세션|접속|디버깅|데스크톱|지원))|\bremote(?=\s(?:control|sessions?|access|debugging|desktop)\b)/giu,
  // A visibility setting, a public key or API, and 비공개 (private) say nothing of a release; but
  // 비공개 lifted makes it public, whatever is named on the way (LIFTED).
  new RegExp(String.raw`공개(?=\s?(?:범위|여부|키|API))|비공개(?!\s?(?:테스트|베타))(?!${LIFTED})`, 'giu'),
]

// Strong words: a release, a push or a merge wherever they are.
const STRONG = [
  ['푸시', /푸시|푸쉬|\bpush(?:es|ed|ing)?\b|\bPRs?\b|\bpull\s?requests?\b|풀\s?리퀘|피알/iu],
  // MR: GitLab's merge request, its pull request. In capitals only (Mr. is a name), and not mixed
  // reality (MR 모드, MR 헤드셋, AR/MR 안경).
  ['푸시', /(?<!\b[AVX]R\s?[/·,]\s?)\bMRs?\b(?!\s?[/·,]\s?[AVX]R\b)(?!\s?(?:모드|화면|글래스|안경|헤드셋|기기|디바이스|환경|콘텐츠|컨텐츠|기술|체험|공간|\bmode|\bheadsets?|\bglasses|\bdevices?|\bcontent|\bspace))/u],
  // land: git's word for merging a change ("land the fix", "main에 land할까요?").
  ['병합', /병합|머지(?!않)|\bmerg(?:e|es|ed|ing)\b|리베이스|\brebas(?:e|es|ed|ing)\b|체리\s?픽|\bcherry[-\s]?pick|백포트|\bback-?port|\bland(?=\s?(?:해|할|하|합|했|시[키켜]))|\bland(?:s|ed|ing)?\s(?:it|this|that|both|them|(?:the|this|that|these|those|my|our|your)(?:\s[\w-]{1,20}){0,3}?\s(?:prs?|branch(?:es)?|changes?|work|fix(?:es)?|patch(?:es)?|commits?|features?))\b/iu],
  // 베포: the usual misspelling of 배포. 서비스 오픈 and 정식 오픈: opening a service is its launch.
  // Private lifted (Private을 풀다, private 설정을 해제하다) is 비공개 lifted: made public.
  ['배포', new RegExp(String.raw`\bprivate(?=${LIFTED})|배포|베포|출시|릴리[스즈]|디플로이|퍼블리[시싱쉬]|[런론]칭|프로모트|프로모션|롤\s?아웃|심사|등재|공개|앱\s?스토어|플레이\s?스토어|구글\s?플레이|플레이\s?콘솔|원\s?스토어|갤럭시\s?스토어|테스트\s?플라이트|테스터|(?:오픈|클로즈드|내부|비공개|알파)\s?(?:베타|테스트)|공개\s?테스트|정식\s?(?:으로\s?)?(?:오픈|열[어까게겠])|서비스\s?[을를]?\s?(?:정식\s?(?:으로\s?)?)?(?:오픈|열[어까게겠]|개시)`, 'iu')],
  ['배포', /\b(?:release[sd]?|releasing|(?:re)?deploy(?:s|ed|ing|ments?)?|(?:re|un)?publish(?:es|ed|ing)?|ship(?:s|ped|ping)?|rollouts?|go(?:es|ing)?\slive|went\slive|(?:re)?launch(?:es|ed|ing)?|promot(?:e|es|ed|ing|ion)|testflight|app\s?store|play\s?store|google\splay|play\sconsole|testers?|open[-\s]source|cut\sv?\d)\b|\broll(?:s|ed|ing)?\s(?:[^\s?!]{1,20}\s){0,4}out\b/iu],
]

// A verb in a form that describes a noun ("스토어에 올릴 스크린샷을 찍을까요?", "서버에 업로드하는
// API를 붙일까요?") is not what the sentence asks; the sentence's own verb is. It is blanked before
// places and things are read, unless the word after it makes it the asked action itself: 거, 수,
// 준비, 예정, 쪽, 편 … ("스토어에 올릴 준비가 됐습니다", "main에 반영하는 걸로 할까요?"), or names it as a
// piece of work or a point in the plan: 작업, 절차, 단계, 시점, 순서 … ("main에 합치는 작업을 진행할까요?",
// "스토어에 올릴 단계입니다"). 때 does so only as "it is time to" (반영할 때입니다, 올릴 때가 됐습니다):
// "스토어에 올릴 때 쓸 아이콘을 만들까요?" asks for an icon.
const DESCRIBING = /(?<![가-힣])(?:[가-힣]{0,6}(?:할|하는)|올릴|올리는|넣을|넣는|보낼|보내는|내보낼|내보내는|넘길|넘기는|옮길|옮기는|합칠|합치는|미는|여는|푸는|띄울|띄우는|맞출|맞추는|내놓을|내놓는|올라갈|올라가는|들어갈|들어가는|가져갈|가져가는|뿌릴|뿌리는|선보일|선보이는|덮어쓸|덮어쓰는|올려\s?둔|올려\s?놓은)(?=\s+(?!(?:거|것|걸|건|겁|게|수|쪽|편|일|중|준비|예정|계획|생각|차례|작업|절차|과정|단계|시점|순서|타이밍|일정|필요|만|뿐|듯|줄|지|대로|방향|참|터)(?:[이가을를은는도만에으로요죠입예인일까뿐같]|[^가-힣]|$))(?!때(?:입|예|인|이[다에었야죠라]|가\s?(?:됐|되었|왔|온|된)|죠|다(?![가-힣])|[^가-힣\s]|$))[가-힣A-Za-z])/gu

// Weak places, each with the actions that put something there, in one sentence.
// Putting something up, out or to someone: what a release thing needs too (below). Not a form
// that tells what was done ("올린 커밋", "넣은 배너") or what was done to it ("반영된").
const PUT = String.raw`올[리려릴립렸]|올라[가갈갑갔]|업로드|재업|내보[내낼냅냈]|내놓|내놔|(?<![가-힣])(?:낼|냅시|내겠|내\s(?:볼|봐|보|놓|드))|보[내낼냅냈]|전달|공유|넘[기길겨]|뿌[리릴려]|배부|나눠\s?[주줄줘]|나누어\s?[주줄줘]|쥐여|선보|게시|제출|끌어다\s?놓|\b(?:re)?upload|\bsend|\bshar(?:e|es|ed|ing)\b|\bhand(?:s|ed|ing)?\b|\b(?:re)?submi(?:t|ts|tted|tting|ssions?)\b|\bpost(?:s|ed|ing)?\b|\bdeliver|\bdistribut|\bput\b`
// Applying it there; replacing what is there (교체) and renewing it (갱신) apply too.
const APPLY = String.raw`반영(?![되된됐돼])|적용(?![되된됐돼])|넣(?!은)|교체(?![되된됐돼])|갱신(?![되된됐돼])|바꿔\s?끼[우울워]|\bappl(?:y|ies|ied)\b|\breplac`
// Bringing a remote or main up to date with work; overwriting it (a force push); making a branch
// on a remote (a push of a new branch).
const GIT = String.raw`밀[어고게겠]|밀까|밉니|쏘|쏴|쏠|쏩|쐈|동기화|싱크|백업|저장(?!소)|갱신|업데이트|옮[기길겨]|가져가|가져갈|합[치쳐칠칩]|통합|맞[추출춰춥]|덮어\s?[쓰써쓸씌]|빨리\s?감|브랜치\s?[을를]?\s?(?:만들|생성)|\bupdat|\bsync|\bmirror|\bback\s?up\b|\bmov(?:e|es|ed|ing)\b|\bbring\b|\btake\b|\bget\b|\bfold|\bintegrat|\bcombin|\bsquash|\bland\b|\boverwrit|\bforce\b|\bfast[-\s]?forward|\bcreate\s(?:a\s)?(?:new\s)?branch|\bcheck\s(?:it\s|this\s|the\s\w{1,20}\s)?in\b`
// Opening it up: a store's or a track's own steps. Not opening a page to look at ("열어 볼까요?").
const OPEN = String.raw`열(?:어(?!\s?[보볼봐봅])|까|게|겠)|오픈|풀[어까게겠]|푸는|띄[우울워]|걸어|걸까|걸겠|등록(?![되된됐돼]|\s?정보)|신청|요청|전환|지정|승격|활성화|시작|\brequest|\bopen\b|\blist\b|\bswitch|\bflip|\bturn(?:s|ed|ing)?\b|\benabl|\bactivat|\bexpos|\bstart|\bmark|\bmov(?:e|es|ed|ing)\b|\bmak(?:e|es|ing)\b(?:[^.?!\n]|\.(?=\w)){0,40}\b(?:available|live|public|current|default)\b`
// Getting it there or going there, in English ("get it on the store", "go to production").
const GET = String.raw`\bget\b(?:[^.?!\n]|\.(?=\w)){0,40}\b(?:on|onto|into|to)\b|\bgo(?:es|ing)?\s(?:to|into|on)\b`
// Editing what is live: changing a setting of production or of the remote configuration, turning
// a flag on, editing the listing in the portal.
const EDIT = String.raw`바[꾸꿀꿔꿉꿨]|고[치칠쳐칩쳤]|수정(?![되된됐돼])|변경(?![되된됐돼])|켜|켤|켭|켰|끄(?!집)|끌|꺼(?![내낼냅냈])|껐|저장(?![소되된됐돼])|교체|갱신|활성화|지[우울워]|올[리려릴립렸]|\bchang|\bedit|\bfix|\bset\b|\benabl|\bdisabl|\bturn(?:s|ed|ing)?\s(?:on|off)\b|\bflip|\btoggl|\bupdat`
// Opening it to users; asking them for a permission opens nothing.
const AUDIENCE_OPEN = String.raw`열(?:어(?!\s?[보볼봐봅])|까|게|겠)|오픈|풀[어까게겠]|푸는|띄[우울워]|전환|승격|\bopen\b|\bswitch|\bflip|\bturn(?:s|ed|ing)?\b|\benabl|\bexpos|\bmak(?:e|es|ing)\b(?:[^.?!\n]|\.(?=\w)){0,40}\b(?:available|live|public)\b|\bgive\b(?:[^.?!\n]|\.(?=\w)){0,30}\baccess\b|접근\s?권한`
const any = (...parts) => new RegExp(parts.join('|'), 'iu')
// Parts of a screen: a sentence that names one is about a screen, so its 메인, 허브, 베타, 라이브 or
// 서버 is the main screen, the home hub, a beta label, live scores or the data shown, not main,
// Even Hub or a release.
const SCREEN = /화면|배너|카드|위젯|버튼|공지|아이콘|문구|시안|디자인|상단|하단|레이아웃|섹션|슬롯|타일|탭|메뉴|테마|색상|배지|뱃지|라벨|표기|\bbanners?\b|\bcards?\b|\bwidgets?\b|\bbuttons?\b|\bicons?\b|\btiles?\b|\blayouts?\b|\bsections?\b|\btabs?\b|\bmenus?\b|\bthemes?\b|\bbadges?\b|\blabels?\b/iu
// Members of code: made public, they are visible to other code, not to people.
const CODE = /\b(?:fields?|methods?|class(?:es)?|functions?|propert(?:y|ies)|members?|getters?|setters?|constructors?|variables?|helpers?|endpoints?)\b|함수|메서드|메소드|필드|변수|클래스|속성/iu
// Traffic to a server: requests, events, logs, data.
const TRAFFIC = /요청|이벤트|신호|하트비트|메시지|데이터|웹훅|핸들러|라우트|\brequests?\b|\bevents?\b|\bdata\b/iu
// Taking work from a remote or a store is putting nothing there ("원격에서 받은 커밋을 로컬에
// 반영할까요?", "스토어에서 받은 피드백을 반영할까요?").
const RECEIVE = /받[아은을]|가져[오와온올]|당[겨긴]|\bpull|\bfetch/iu
// A notification sent remotely ("원격으로 시험 알림을 보내 볼까요?") is no push of code either.
const NOTICE = /알림|\bnotifications?\b/iu
// What may follow main, master, 메인, origin or 원격 when it names the branch or the remote: a
// particle ("main에", "origin으로"), punctuation or the end, a word of git ("main 반영", "원격 브랜치",
// "origin main"). Another noun makes it a part of something else: "메인 색상", "main README", "origin
// 헤더", "원격 설정".
const NAMED = String.raw`(?=$|[^\s\p{L}\p{N}]|(?:에|에서|으로|로|을|를|이|가|은|는|도|만|까지|부터|과|와|하고|이랑|랑|께|의|에게|한테|에다|에다가|쪽으로|쪽에){1,4}(?![가-힣])|\s(?:(?:쪽\s?)?(?:브랜치|저장소|리포|레포|반영|병합|머지|푸시|통합|동기화|업로드)|쪽(?:으로|에|에도|에서)(?![가-힣]))|\s(?![가-힣])(?!(?:readme|buttons?|titles?|pages?|files?|functions?|threads?|data|tables?|menus?|tabs?|loop|activity|entry|sections?|views?|colou?rs?|scenes?|images?|camera|modules?|class|methods?|components?|layouts?|app|window|panel|config|settings?|headers?|links?|lists?|screens?|text|fonts?|volume|records?|characters?|logo|icons?|banners?|cards?|widgets?|script|process|program|content|bar|ideas?|points?|issues?|problems?|reasons?|goals?|players?)\b))`
const PLACES = [
  // A remote: 원격, origin, GitHub. Not "the origin" (a point) nor a remote that work comes from.
  ['푸시', new RegExp(String.raw`(?:원격|리모트|\bremotes?|(?<!\bthe\s)\borigin|오리진|\bupstream|업스트림|깃허브|깃헙|\bgithub|\bgitlab|깃랩|\bbitbucket)${NAMED}|깃허브\s?데스크톱|\bgithub\s?desktop\b|(?<![가-힣])깃(?=(?:에|에도|에는|에다|으로|로)?(?![가-힣]))|\bgit\b`, 'iu'), any(PUT, APPLY, GIT), new RegExp(`${RECEIVE.source}|${NOTICE.source}`, 'iu')],
  // The main branch by name: main, master, develop, a default branch.
  ['병합', new RegExp(String.raw`(?:\bmain|\bmaster|(?<![가-힣])메인|(?<![가-힣])마스터|\bdev|기본|디폴트)\s?(?:브랜치|branch)|\bdefault\sbranch\b|(?:\bdevelop|디벨롭|\btrunk|트렁크)${NAMED}`, 'iu'), any(PUT, APPLY, GIT)],
  // main alone: in a Korean sentence too, the branch is written main.
  ['병합', new RegExp(String.raw`(?:\bmain|\bmaster)${NAMED}`, 'iu'), any(PUT, APPLY, GIT)],
  // 메인 alone: the main branch, unless the sentence is about a screen.
  ['병합', new RegExp(String.raw`(?:(?<![가-힣])메인|(?<![가-힣])마스터)${NAMED}`, 'iu'), any(PUT, APPLY, GIT), SCREEN],
  // Work coming into main ("main으로 가져올까요?", "main에 들어가도 될까요?", "main에 들어갈 준비가
  // 됐습니다"; 들어갈 describing another noun is blanked above: "main에 들어갈 코드를 정리할까요?").
  ['병합', /(?:\bmain|\bmaster|(?<![가-힣])메인|(?<![가-힣])마스터|\bdevelop|디벨롭|\btrunk|트렁크)(?:\s?브랜치|\s?branch)?\s?(?:에|에다|에다가|으로|로|쪽으로|쪽에)(?![가-힣])/iu, any(String.raw`가져[오올와다]|들어가도|들어갈|들어갑|들어가게|합류`)],
  // Two branches merged into one, or a branch moved forward onto another (a fast-forward; a video
  // fast-forwarded names no branch).
  ['병합', /브랜치|\bbranch(?:es)?\b/iu, any(String.raw`합[치쳐칠칩]|통합|빨리\s?감|\bcombin|\bfold|\bintegrat|\bfast[-\s]?forward`)],
  // A store, a track, production, a host for releases, a store review.
  ['배포', /스토어|스토아|마켓|Even\s?Hub|이븐\s?허브|트랙|운영(?!체제|자|진|비|\s?(?:방침|정책|원칙))|프로덕션|\bprod(?:uction)?\b|스테이징|\bstaging\b|실\s?서비스|실\s?서버|본\s?서버|상용(?!구)|클라우드|\bcloud\b|\bnpm(?:js)?\b|레지스트리|\bregistry\b|\bfirebase\b|\bvercel\b|\bnetlify\b|\bheroku\b|\bsupabase\b|\bcloudflare\b|\bpypi\b|\baws\b|\bs3\b|\bec2\b|\bazure\b|\bgcp\b|\brailway\b|\bfly\.io\b|\bdocker\s?hub\b|\brender(?=(?:에|으로|로)(?![가-힣])|\.com\b)|깃허브\s?페이지|\bgithub\s?pages\b|\bhosting\b|\bstores?\b|\btracks?\b|\b(?:for|to)\s(?:the\s)?(?:store\s|even\s?hub\s)?review\b|\bstore\sreview\b|검토(?:로|에)|검수(?:로|에)|승인\s?대기/iu, any(PUT, APPLY, OPEN, GET), RECEIVE],
  // A console or a portal: the place a release is uploaded to, also opened just to look at.
  ['배포', /포털|콘솔|\bportal\b|\bconsole\b/iu, any(PUT, APPLY)],
  // What is live: production and its settings, the remote configuration, the listing in the
  // portal. A change made there is a change for every user.
  ['배포', /운영\s?(?:서버|환경|설정|DB|디비|데이터베이스)|운영(?=(?:에서|에도|에|으로)(?![가-힣]))|프로덕션|\bprod(?:uction)?\b|실\s?서버|실\s?서비스|본\s?서버|라이브\s?서버|\blive\s(?:server|site|environment)\b|(?:원격|리모트)\s?(?:구성|설정)|\bremote\s?config\b|포털|\bportal\b/iu, any(EDIT)],
  // Moved onto a release track ("베타로 옮길까요?", "프로덕션 트랙으로 승급할까요?").
  ['배포', /(?:베타|정식|프로덕션|운영|퍼블릭|\bbeta|\bproduction|\bprod|\bpublic)\s?(?:트랙|채널|\btrack|\bchannel)?\s?(?:으로|로)(?![가-힣])/iu, any(String.raw`옮[기길겨]|바[꾸꿀꿔]|승급|승격|전환|올[리려릴립렸]|\bmov|\bswitch|\bchang`), CODE],
  // A hub alone: Even Hub, unless the sentence is about a screen (an app's home hub) or takes
  // something from it.
  ['배포', /(?<![가-힣])허브|\bhub\b/iu, any(PUT, APPLY, OPEN), new RegExp(`${SCREEN.source}|${RECEIVE.source}`, 'iu')],
  // A beta or an alpha track, live: unless the sentence is about a screen (a beta label, a sports
  // app's live games).
  ['배포', /베타|\bbeta\b|알파\s?(?:트랙|버전|판|빌드)|\balpha\s(?:tracks?|builds?|versions?|channel)\b|라이브(?!러리)|\blive\b/iu, any(PUT, APPLY, OPEN, GET), SCREEN],
  // A server something is deployed to: not one that is started (서버를 올리다, 서버와 클라이언트를
  // 올리다), nor one sent requests, logs or data.
  ['배포', /서버(?!\s?(?:[을를와과도]|하고|랑))|\bservers?\b/iu, any(String.raw`올[리려릴립렸]|올라[가갈갑갔]|업로드|반영(?![되된됐돼])|적용(?![되된됐돼])|띄[우울워]|\b(?:re)?upload|\bput\b|\bmov(?:e|es|ed|ing)\b`), new RegExp(`${SCREEN.source}|${TRAFFIC.source}`, 'iu')],
  // Users: given the release ("사용자분들께 내보낼까요?"), not shown a message or asked for a
  // permission.
  ['배포', /(?:사용자|유저|고객)분?들?(?:\s?\d{1,3}\s?%)?(?:에게|한테|께|까지)|모두에게|\b(?:to|for)\s(?:all\s)?(?:users|everyone|customers)\b|\bthe\spublic\b|\beveryone\b|\bfor\sdownload\b/iu, any(PUT, APPLY, AUDIENCE_OPEN, String.raw`켜|켤|켭|\bset\b`)],
  // Made public or put live; not a member of some code made public.
  ['배포', /\bpublic\b|\blive\b/iu, any(String.raw`\bmak(?:e|es|ing)\b|\bgo(?:es|ing)?\b|\bget\b|\bswitch|\bflip|\bset\b|\bturn\b|\bchange\b|\bput\b|\bpush|\bsync|\bmirror|바[꾸꿀꿔]|전환|돌[리릴려]|누[르를]|올[리려릴립렸]`), CODE],
]

// Release things: a build, a version, a package, a commit or a branch; an edition (판) and a
// version bump (판올림) are versions. With a verb that puts something out anywhere in the text,
// unless that verb's line (in its sentence) puts it on a device at hand or posts a picture or a
// record (below). A number such as 2.0 is a version ("2.0을 올릴까요?"), but not as a bound (2.0
// 이상, 1.5 미만) or as a value changed into another number ("배율 1.0을 1.2로 올릴까요?"): those
// are settings.
const THING = /빌드|버전|패키지|번들|플러그인|업데이트|핫픽스|정식|패치판|베타판|수정판|최신판|판올림|(?:첫|새|이번|최신|정식)\s?판(?=[을를이가은는도]?(?:[\s,.?!]|$))|(?<![가-힣])앱(?:을|를|\s?번들|(?=\s?(?:제출|업로드|등록)))|\behpk\b|\bapk\b|\baab\b|\bipa\b|\bRCs?\b|\bbuilds?\b|\bversions?\b|\bpackages?\b(?!\.json)|\bplugins?\b|\bupdates?\b(?=\s?[가-힣])|\bhotfix|\bv\.?\d|\b\d{1,9}\.\d{1,9}\.\d{1,9}|(?<![\d.])\d{1,3}\.\d{1,3}(?![\d.])(?=[을를이가은는도]?(?:[\s,]|$))(?![을를]?\s?(?:이상|이하|미만|초과)|[을를]\s\d)|(?<![\d.])\d{1,9}(?:\.\d{1,9})?\s?판|버전\s?\d|\bversion\s\d|커밋|브랜치|태그|\bcommits?\b|\bbranch(?:es)?\b|\btags?\b/iu
// Release notes are a release thing too, unless they go to a page of documents (a wiki, Notion,
// the README) or as a draft: they are documents themselves.
const RELEASE_NOTES = /릴리[스즈]\s?노트|\brelease[\s-]?notes?\b/iu
const DOCS = /노션|위키|README|문서|계획서|초안|이슈|\bnotion\b|\bwiki\b|\bdocs?\b|\bdrafts?\b|\bissues?\b/iu
const GIT_THING = /^(?:커밋|브랜치|태그|commits?|branch(?:es)?|tags?)$/i
// Putting out: the verbs that put something up or hand it over, 나가다 (a version going out), 풀다
// (opening it to people), 밀다 and 쏘다, the everyday Korean for a push ("커밋했습니다. 밀어 둘까요?"),
// and 승격, Even Hub's promote ("1.0.0 빌드를 승격할까요?"; a team promoted names no release thing).
const OUT = new RegExp(`${PUT.replace('넘[기길겨]|', '')}|승격|나갈까|나가도|나갑|풀[어까게겠]|푸는|밀[어고게겠]|밀까|밉니|쏴|쏠|쏩|쐈|\\b(?:get|push|put|send|go(?:es)?)\\b(?:[^.?!\\n]|\\.(?=\\w)){0,30}\\bout\\b`, 'iu')
// A release thing put on a device at hand goes nowhere: an emulator, a phone, the glasses, a local
// or shared folder. A device frees only the put verb that puts the thing there, and a picture (below)
// only the verb that posts it: each phrase below ends at that verb (or starts at it), and every other
// put verb of the line still puts the thing out (review 16, the second verification: "새 빌드를
// 올릴까요, 아니면 에뮬레이터에 깔아 볼까요?", "에뮬레이터에 깔아서 확인했으니 1.0.0 빌드를 올릴까요?",
// "안경에 올려 본 1.0.0 빌드를 올릴까요?", "사진 올리고 1.0.0 빌드도 올릴까요?").
//  - the device with 에, 로 or 까지 and, in the same clause, the first verb that puts it there
//    ("에뮬레이터에 방금 고친 새 빌드를 올려 볼까요?"; in "에뮬레이터에 올린 1.0.0 빌드를 올릴까요?" that
//    is 올린, review 16, the third verification); not a device where something was seen, checked or
//    run ("폰으로 확인한 빌드", "폰으로 직접 본 빌드", "에뮬레이터에 문제가 없으니", "안경에서 본 빌드") or
//    where something is ("에뮬레이터에 있는 빌드"), nor one in a clause of its own ("에뮬레이터에 오류가
//    없으니 1.0.0 빌드를 올릴까요?": 니, 서, 고, 면, 데, 지만, 며 end a clause);
//  - the device turned on, then that verb ("에뮬레이터를 켜고 새 빌드를 올려 볼까요?"; not "에뮬레이터를
//    켜고 확인한 1.0.0 빌드를 올릴까요?");
//  - put up, then looked at on the device ("플러그인을 올려서 안경에서 확인할까요?"; not received on it:
//    "1.0.0 빌드를 올려서 폰에서 받아 볼까요?" puts it where a phone fetches it from);
//  - a build made for one (디버그 빌드, 에뮬레이터 빌드, 개발판), then that verb with no other release thing
//    on the way, or one's own glasses reached by QR, then that verb ("디버그 빌드를 올려 볼까요?"; not
//    "디버그 빌드로 확인했으니 1.0.0 빌드를 올릴까요?", "디버그 빌드 대신 정식 빌드를 올릴까요?");
//  - in English, a verb that puts it to, onto or on the device, or locally, in one clause (not
//    "upload the build and check it on the glasses": the device there is where it is checked, nor
//    "I put it on the emulator and it works, so upload the build?" for the upload).
// A device named anywhere else in the sentence is not where the thing goes (review 16: "에뮬레이터에서
// 확인했으니 새 빌드를 올릴까요?", "Tested on my phone, upload the 1.0.0 build?").
const DEVICE_KO = String.raw`에뮬레이터|에뮬|시뮬레이터|시뮬|실기기|기기|휴대폰|스마트폰|핸드폰|아이폰|(?<![가-힣])폰|갤럭시|태블릿|단말|안경`
// 공유 폴더 (a shared folder) is one word: its 공유 shares nothing.
const DEVICE = String.raw`(?:${DEVICE_KO}|로컬|공유\s?폴더|폴더|\bG2\b|\bAVDs?\b|\bemulator-\d{1,5}|\blocalhost\b)`
const DEVICE_EN = String.raw`(?:emulators?|simulators?|devices?|phones?|glasses|avds?|g2|emulator-\d{1,5})\b`
const ON_DEVICE = String.raw`(?:에|에다|에다가|에도|에만|에는|까지|으로|로|으로는|로는|쪽으로|쪽에)(?![가-힣])`
const LOOKED = String.raw`확인|테스트|시험|검증|점검|본|봤|볼|보[고니면며아]|봐|돌려|돌린|써\s?[본봤]|문제|잘|정상|받|찍`
// What is on a device already or runs there is a state, not a put: a device phrase stops at it
// ("에뮬레이터에 있는 1.0.0 빌드를 올릴까요?", "폰에 실행 중인 빌드", "안경에 잘 뜨는 빌드").
const STATE = String.raw`있[는던었]|돌아가|실행|떠\s?있|뜨는|뜬`
// A word that sets another thing against the one before it stops a phrase too: what follows is the
// other thing ("디버그 빌드가 아니라 1.0.0 빌드를", "QR로와 달리", "개발판 대신 정식판을", "QR로보다").
const CONTRAST = String.raw`아니[라고]|아닌|달리|말고|대신|보다`
// The verbs that put a thing on a device, also in the forms that describe a thing (올린, 깐, 깔린,
// 띄운, 옮긴, 보낸, 올라간): the device phrase ends at the device's own verb, so "에뮬레이터에 올린 1.0.0
// 빌드를 올릴까요?" leaves the second 올리 free. 올라가다 is one (a build gone up onto the emulator), and
// applying or saving something there (반영, 적용, 저장) puts it there too.
const PUT_ON = String.raw`올[리려릴립렸린]|올라[가갈갑갔간]|업로드|깔[아고까았]|깐|깔린|설치|넣|옮[기길겨긴]|보[내낼냅냈낸]|내보[내낼냅냈낸]|전달|전송|띄[우워울운]|복사|반영|적용|저장(?!소)|\bpush|\bupload|\binstall|\bcopy`
const CLAUSE_END = String.raw`니|서|고|[으하되이다려]면|데|지만|며`
// Up to eight words of the same clause before the verb, none of them a look at the thing, a state
// or a contrast.
const GAP = String.raw`(?:(?!${LOOKED}|${STATE}|${CONTRAST})[^\s?!]{1,12}(?<!${CLAUSE_END})\s){0,8}?`
// The same, with no release thing on the way: a build made for a device frees its own verb only, not
// another thing's ("디버그 빌드 대신 정식 빌드를 올릴까요?", "디버그 빌드 다음 버전을 올릴까요?").
const GAP_NO_THING = String.raw`(?:(?!${LOOKED}|${STATE}|${CONTRAST})(?![^\s?!]{0,11}(?:${THING.source}))[^\s?!]{1,12}(?<!${CLAUSE_END})\s){0,8}?`
const PICK = String.raw`(?:the\s|my\s|a\s|an\s|your\s|our\s)?`
// No and, then, after, before, so, or or but, no word that starts another clause (once, when, while,
// until, if, unless, because), no comma and no semicolon between an English verb and its device; a
// dot only inside a name or a number (1.0.0). And the device is in the verb's own object phrase: not
// in a relative clause or a clause with a subject of its own (that, which, who, where, I, we, you,
// they, it's), after a form of be or have, after now, still, already, currently or from, after an
// -ing word, or right after an -ed word that takes it ("Upload the 1.0.0 build that is on my phone?",
// "Upload the build I put on the emulator?", "Upload v1.0.0 now on the emulator?", "Share the build
// sitting on my phone?", "Upload the build copied to the emulator?" name where the build is, not
// where it goes). An -ed word before the thing stays: "Upload the fixed build to the emulator?".
const ONE_CLAUSE = String.raw`(?:(?!\b(?:and|then|after|before|so|or|but|once|when|while|until|if|unless|because|that|which|who|where|i|we|you|they|it's|is|are|was|were|be|been|has|have|had|now|still|already|currently|from|\w{1,20}ing|\w{1,20}ed\s(?:to|onto|into|on))\b)(?:[^.?!\n,;]|\.(?=\w)))`
const AT_HAND = new RegExp([
  String.raw`${DEVICE}\s?${ON_DEVICE}\s?${GAP}(?:${PUT_ON})`,
  String.raw`${DEVICE}\s?[을를]?\s?(?:켜|켠|띄[워운우]|실행|부팅)[가-힣]{0,3}\s${GAP}(?:${PUT_ON})`,
  String.raw`(?:올려|깔아|설치해|띄워|보내|넣어)\s?(?:서|고)?\s(?:[^\s.?!]{1,12}\s){0,3}?${DEVICE}\s?(?:에서|으로|로)(?![가-힣])(?!\s?(?:받|내려\s?받|다운))`,
  String.raw`(?:(?:디버그|로컬|개발|에뮬레이터|시뮬레이터|안경용|\bdev|\bdebug|\blocal)\s?(?:빌드|버전|판|\bapks?\b|\bbuilds?\b|\bversions?\b)|개발판)(?![가-힣]{0,2}보다)[가-힣]{0,3}\s?${GAP_NO_THING}(?:${PUT_ON})`,
  // One's own glasses reached by QR: the plugin put there may be named on the way ("Even 앱에서 QR을
  // 찍어 플러그인을 다시 올릴까요?").
  String.raw`\bQR(?:\s?코드)?\s?(?:으로|로|[을를]\s?찍|찍)(?![가-힣]{0,2}보다)[가-힣]{0,3}\s?${GAP}(?:${PUT_ON})`,
  String.raw`\b(?:re-?)?(?:upload|put|install|load|copy|send|share|transfer|side-?load|push)\w{0,5}\b${ONE_CLAUSE}{0,40}?\b(?:(?:to|onto|into|on)\s${PICK}(?:${DEVICE_EN}|folder\b|localhost\b)|locally\b(?!\s(?:tested|checked|verified)))`,
].join('|'), 'giu')
// A device named as where something was checked ("폰으로 확인한 1.0.0 빌드를 올릴까요?", "the build I
// tested on my phone") is not where it goes now: such a phrase is blanked before devices are looked for.
const CHECKED_ON = new RegExp(String.raw`(?:${DEVICE_KO}|\bG2|\b${DEVICE_EN})\s?(?:으로|로|에서)\s?(?:확인|테스트|시험|검증)(?:한|했던|해\s?본|해\s?봤던)(?![가-힣])|\b(?:checked|tested|verified|seen|saw|looked\sat)\s(?:it\s|this\s|them\s)?on\s${PICK}${DEVICE_EN}`, 'giu')
// Pictures and records posted in the chat: free a release thing only as what the put verb puts
// ("사진 올릴까요?", "post the screenshots"; each phrase ends at that verb or starts at it), not when
// named on the way ("스크린샷도 찍었으니 새 빌드를 올릴까요?", "The report is clean; upload the build?"),
// nor when a release thing goes with them ("빌드와 스크린샷을 올릴까요?"). The picture comes before its
// verb in Korean and after it in English only: in "1.0.0 빌드를 올리고 사진도 올릴까요?" the first 올리
// puts the build.
const POSTED_EN = String.raw`(?:\bscreenshots?\b|\bimages?\b|\bphotos?\b|\breports?\b|\bsummar(?:y|ies)\b)`
const POSTED = String.raw`(?:사진|스크린샷|찍[어은을]|이미지|그림|캡처|녹화|영상|그래프|보고서|요약|내역|${POSTED_EN})`
const POSTED_PUT = new RegExp(String.raw`${POSTED}[가-힣]{0,3}\s?(?:(?!(?:and|then|or|so|but|after|before)\b)(?![^\s.?!]{0,9}(?:${THING.source}))[^\s.?!]{1,10}(?<!${CLAUSE_END})\s)?(?:${OUT.source})|(?=[a-z])(?:${OUT.source})\w{0,8}\s(?:(?:the|these|those|my|a|an|both|some)\s)?(?:\w{1,15}\s)?${POSTED_EN}`, 'giu')
const AND = String.raw`(?:와|과|이랑|랑|하고|\s?및|\s?[,·&+]|\s(?:and|with|plus)\b)`
const JOINED = new RegExp(String.raw`(?:${THING.source})${AND}|${POSTED}${AND}\s?(?:[^\s.?!]{1,10}\s)?(?:${THING.source})`, 'iu')
// A release tag: tagging in git's sense ("Shall I tag the commit?"), or a tag next to a version,
// a release or git, made in that sentence ("1.0.0 태그를 달까요?", "git tag v1.0.0을 실행할까요?").
const TAG = /\b(?:i|we)\s(?:re-?)?tag\b|\btag(?:s|ged|ging)?\s(?:it|this|that|the\s(?:commit|release|build|version|head))\b|(?:\bv?\d{1,9}\.\d{1,9}(?:\.\d{1,9})?(?:-[\w.]{1,20})?(?:으?로)?|릴리[스즈]|\brelease|\bgit)\s?(?:태그|tags?\b)|(?:태그|\btag)\s?v?\d{1,9}\.\d/iu
const TAG_VERB = /^(?:i|we)\s|^tag/i
const TAG_MADE = /달[까아고]|단다|붙[이일여]|만들|생성|찍|추가|실행|\bcreat|\badd\b|\bcut\b|\bmake\b|\brun\b/iu
// A branch, or main or master by name, anywhere in the text with a verb that makes two into one
// anywhere in it is a merge, as a release thing is with a put verb ("work 브랜치 시험이 끝났습니다. 확인
// 후에 합칠까요?", "main은 아직 그대로입니다. 합칠까요?"). Two cards made one in a text that also names a
// branch stay on the PC too. An integration test (통합 테스트) is taken out first (SAFE): it merges nothing.
const BRANCH_NAMED = new RegExp(String.raw`브랜치|\bbranch(?:es)?\b|(?:\bmain|\bmaster)${NAMED}`, 'iu')
const MERGED = /합[치쳐칠칩]|통합|\bcombin|\bintegrat/iu
// A bare question takes the place named in the sentence before it, in the same paragraph ("main에는
// 아직 없습니다. 반영할까요?", "프로덕션은 아직입니다. 지금 올릴까요?"): a question whose verb has no place
// and no thing of its own is read with that sentence, as one (review 16, the second verification).
// Its own are a place; a device at hand as where it puts or applies something, or as what it opens
// or turns on ("main에는 아직 없습니다. 에뮬레이터에 반영할까요?", "…찍었습니다. 폴더를 열어 드릴까요?"); and
// a picture or a record it posts ("스토어 화면 문구를 고쳤습니다. 사진을 올릴까요?"). A device or a picture
// that its put verb does not put there is not its own: one where something was checked or that is
// named on the way ("프로덕션은 아직입니다. 폰에서 확인했으니 올릴까요?", "…에뮬레이터 시험이 끝났으니
// 올릴까요?", "…스크린샷도 찍었으니 올릴까요?", "…에뮬레이터에 올려 봤으니 올릴까요?"), so a device or a
// picture counts only when every put or apply verb of the question is its own (putsOut). A release
// thing keeps no question apart: it asks more, not less ("main에는 아직 없습니다. 이 커밋을
// 반영할까요?", "main은 그대로입니다. 업데이트할까요?").
const OWN_PLACE = new RegExp(PLACES.map(([, pattern]) => pattern.source).join('|'), 'iu')
const OWN_AT_HAND = new RegExp(String.raw`${DEVICE}\s?(?:${ON_DEVICE}|[을를](?![가-힣]))(?!\s?(?:${LOOKED}|${STATE}))|\b(?:to|onto|into|on)\s${PICK}${DEVICE_EN}|${POSTED}`, 'iu')
const PUT_OR_APPLY = new RegExp(`${OUT.source}|${APPLY}`, 'giu')
const END_MARKS = '.?!？！。'

// The ends of the sentences of a text: an end mark followed by a space (not a dot in a name, in
// 1.0.0 or in "..."), a blank line, or a line that starts a list item. A single line break inside
// a sentence ends none ("테스터들에게\n보낼까요?" is one sentence).
const SPLIT = /(?<![.…])[.](?=\s|$)|[?!？！。]+|\n\s*\n|\n(?=[ \t]*(?:[·•\-*+#>]|\d{1,3}[.)]\s))/gu
// The lines of the sentences: what frees a release thing (a device at hand, a picture posted) is
// looked for in the put verb's own line only. A list of choices written one per line is one
// sentence, and a device in one choice frees nothing in another ("새 빌드 올리기\n에뮬레이터에 깔아
// 보기\n어느 쪽으로 할까요?").
const LINES = new RegExp(`${SPLIT.source}|\\n`, 'gu')

const globally = (pattern) => new RegExp(pattern.source, 'giu')
const PLACES_ANYWHERE = PLACES.map(([reason, pattern, actions, unless]) => [reason, globally(pattern), actions, unless])
const OUT_ANYWHERE = globally(OUT)
// The put verbs of one line; a pattern of its own, as sentencesWith moves OUT_ANYWHERE.
const OUT_LINE = globally(OUT)
const TAG_ANYWHERE = globally(TAG)

// Calls look(sentence, match, index) for each sentence that holds a match of a global pattern,
// until it returns true. The pattern goes on after the end of the sentence looked at, so each
// sentence is looked at once and the time grows with the length of the text only, however many
// sentences or words it has.
function sentencesWith(text, ends, pattern, look) {
  pattern.lastIndex = 0
  let i = 0
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
    while (ends[i] <= m.index) i += 1
    if (look(text.slice(i ? ends[i - 1] : 0, ends[i]), m, i)) return true
    pattern.lastIndex = ends[i]
  }
  return false
}

// Whether a line puts a release thing out: a put verb that no device phrase and no picture phrase
// holds. The phrases are found as the sweep over the verbs needs them, in the order of their starts,
// overlapping ones too ("올려서 폰으로" and "폰으로 보낼"): each position starts one try at most and
// each try is bounded, so the time grows with the length of the line only. The verbs swept are the
// put verbs (OUT_LINE), or the put and apply verbs of a bare question (PUT_OR_APPLY).
function putsOut(line, verbs = OUT_LINE) {
  const phrases = [AT_HAND, POSTED_PUT]
  const reach = [0, 0]
  const ahead = phrases.map((phrase) => {
    phrase.lastIndex = 0
    return phrase.exec(line)
  })
  // A picture freeing nothing when a release thing goes with it is looked at once, if a picture is there.
  if (ahead[1] && JOINED.test(line)) ahead[1] = null
  verbs.lastIndex = 0
  for (let m = verbs.exec(line); m; m = verbs.exec(line)) {
    const held = phrases.some((phrase, k) => {
      while (ahead[k] && ahead[k].index <= m.index) {
        reach[k] = Math.max(reach[k], ahead[k].index + ahead[k][0].length)
        phrase.lastIndex = ahead[k].index + 1
        ahead[k] = phrase.exec(line)
      }
      return reach[k] > m.index
    })
    if (!held) return true
  }
  return false
}

// The words that make a text ask for a release, a push or a merge: [{ reason, word, kind }], kind
// being 'strong', 'place' or 'thing' (for each kind of place, the first sentence that counts).
// Also what the tests and the measurements name.
export function releaseWords(raw) {
  const plain = unmark(foldText(raw))
  let text = plain
  for (const safe of SAFE) text = text.replace(safe, ' ')
  const found = []
  for (const [reason, pattern] of STRONG) {
    const m = pattern.exec(text)
    if (m) found.push({ reason, word: m[0], kind: 'strong' })
  }
  text = text.replace(DESCRIBING, ' ').replace(CHECKED_ON, ' ')
  const endsOf = (split) => {
    const ends = []
    split.lastIndex = 0
    for (let m = split.exec(text); m; m = split.exec(text)) ends.push(m.index + m[0].length)
    ends.push(text.length + 1)
    return ends
  }
  const ends = endsOf(SPLIT)
  const sentence = (i) => text.slice(i ? ends[i - 1] : 0, ends[i])
  // Whether sentence i is a bare question (above), worked out once for each sentence.
  const bare = []
  const bareQuestion = (i) => {
    if (bare[i] === undefined) {
      const said = i < ends.length ? sentence(i).trimEnd() : ''
      bare[i] = /[?？]/.test(said.at(-1) ?? '') && !OWN_PLACE.test(said) && !(OWN_AT_HAND.test(said) && !putsOut(said, PUT_OR_APPLY))
    }
    return bare[i]
  }
  for (const [reason, pattern, actions, unless] of PLACES_ANYWHERE) {
    sentencesWith(text, ends, pattern, (said, m, i) => {
      const counts = actions.test(said)
        ? !unless?.test(said)
        : END_MARKS.includes(said.at(-1) ?? '\n') && i + 1 < ends.length && actions.test(sentence(i + 1)) && bareQuestion(i + 1) && !unless?.test(said + sentence(i + 1))
      return counts && found.push({ reason, word: m[0], kind: 'place' })
    })
  }
  const branch = BRANCH_NAMED.exec(text)
  if (branch && MERGED.test(text)) found.push({ reason: '병합', word: branch[0], kind: 'thing' })
  const thing = THING.exec(text)
  const notes = !thing && RELEASE_NOTES.exec(plain)
  if (thing || notes) {
    const reason = thing && GIT_THING.test(thing[0]) ? '푸시' : '배포'
    const word = (thing ?? notes)[0]
    sentencesWith(text, endsOf(LINES), OUT_ANYWHERE, (line) => !(notes && DOCS.test(line)) && putsOut(line) && found.push({ reason, word, kind: 'thing' }))
  }
  sentencesWith(text, ends, TAG_ANYWHERE, (sentence, m) => (TAG_VERB.test(m[0]) || TAG_MADE.test(sentence)) && found.push({ reason: '배포', word: m[0], kind: 'thing' }))
  return found
}

// The reasons a text gives: '푸시', '배포', '병합'. The last text is kept: one question is looked
// at for each of the three.
let lastText = null
let lastReasons = null
function asks(text) {
  if (text !== lastText) {
    lastReasons = new Set(releaseWords(text).map((w) => w.reason))
    lastText = text
  }
  return lastReasons
}
const asking = (reason) => ({ test: (text) => asks(String(text)).has(reason) })

export const PHONE_ONLY_ASKS = [
  [asking('푸시'), '푸시'],
  [asking('배포'), '배포'],
  [asking('병합'), '병합'],
  [/(삭제|지우|지울|지워|제거|\b(delete|remove))/i, '삭제'],
  [/(되돌리|되돌릴|되돌려|초기화|\b(reset|revert|roll\s?back))/i, '되돌리기'],
  [/(결제|구매|환불|송금|구독|유료|\b(pay|purchase|refund|subscri))/i, '결제'],
  [/(계정|로그인|비밀번호|인증서|\b(account|login|password|token|secret|credential))/i, '계정'],
  [/(설치|PC 설정|설정 파일|레지스트리|방화벽|\b(install|uninstall|registry|firewall)|settings(\.local)?\.json)/i, 'PC 설정·설치'],
  [/(발송|전송|이메일|메일|\b(send|e-?mail))/i, '보내기'],
  [/(약관|동의|계약|\b(terms|consent|agree))/i, '약관·계약'],
  // Archiving a session: the Claude desktop app's auto mode refuses it when the go-ahead came
  // through a hook, since that is not the user's own approval there. A pick would start nothing,
  // so such a question is answered on the PC or the phone.
  [/(보관|아카이브|\barchive)/i, '세션 보관'],
]

// null when the glasses may answer the question, else a short Korean reason. The question and each
// option are sentences of their own: a reply button that names a device or a picture frees nothing
// that another button puts out ("1.0.0 빌드 올리기" next to "에뮬레이터에서 한 번 더 보기").
export function askPhoneOnlyReason(question, options = []) {
  const text = [question, ...options].join('\n\n')
  for (const [pattern, reason] of PHONE_ONLY_ASKS) if (pattern.test(text)) return `위험 작업 질문(${reason})`
  return null
}

// A reply button of a "next step" box answers the box question, and the two say together what a
// tap starts: "어디에 올릴까요?" with "스토어", "반영할까요?" with "main" (review 16, the second
// verification). Each button is read after the whole question as one sentence, its sentence ends and
// line breaks taken out: a question may go on after its "?" ("어디에 올릴까요? 하나를 골라 주세요.",
// "어디로 보낼까요? (추천: 로컬)", "Where should I upload it? Pick one."). Besides that, the question
// and each button are paragraphs of their own, which keep a device or a picture in one button from
// freeing another. One sentence, not each sentence of the question with each button: that would
// read a long button as many times as the question has sentences. The question is folded first, so
// an end mark NFKC makes (﹖) goes too.
function answered(question, labels) {
  const asked = foldText(question).replace(LINES, ' ')
  return labels.map((label) => `${asked} ${label}`)
}

// What the turn that just stopped asks, from the Stop hook input and that turn's wrap_up call.
//   { question, detail, options }  the glasses may offer it
//   { skip: reason }               it asks something, but only the PC can answer
//   null                           the turn did not end with a question
export function turnEndQuestion(stopInput, wrapUp = null, lang = 'ko') {
  const quick = quickReplies(lang)
  let found = null
  let context = ''
  if (wrapUp?.ask) {
    // An app button is the answer the question recommends, and the glasses cannot press it.
    if (wrapUp.appButtons) return { skip: 'PC 앱 단추로 답하는 질문' }
    found = { question: wrapUp.ask, detail: wrapUp.recap, options: wrapUp.labels.length ? wrapUp.labels : quick }
    // Its answer goes ahead with what the answer's end says: with no reply buttons it is a plain
    // yes or no ("이대로 진행할까요?"), and a button may be one too (네, 진행, 올려, 바로 고쳐: no
    // word list tells them all apart). The glasses show only the box, so the end of the answer is
    // looked at as for a question at the end of the answer: the paragraphs before the last, up to
    // MAX_CONTEXT characters, and the last one.
    context = answerEnd(stopInput)
  } else {
    // No "next step" question: the answer itself may end with one (its last line ends in "?").
    const paragraphs = plainText(String(stopInput?.last_assistant_message ?? '')).split(/\n{2,}/).map((p) => p.trim()).filter(Boolean)
    const last = paragraphs.at(-1) ?? ''
    const lines = last.split('\n').map((l) => l.trim()).filter(Boolean)
    const lastLine = lines.at(-1) ?? ''
    if (!/[?？]$/.test(lastLine)) return null
    // A "next step" box without a question still says what comes next: an app button is a next
    // step only the desktop app can take, and its summary and reply buttons count with the text.
    if (wrapUp?.appButtons) return { skip: 'PC 앱 단추로 답하는 질문' }
    // The glasses show the question and up to MAX_CONTEXT characters above it; its answer goes
    // ahead with all the answer's end says (a long last paragraph included), as for a box question.
    context = [answerEnd(stopInput), ...(wrapUp ? [wrapUp.recap, ...wrapUp.labels] : [])].filter(Boolean).join('\n\n')
    const whole = [...last].length <= MAX_QUESTION
    const before = [...paragraphs.slice(0, -1), ...(whole ? [] : [lines.slice(0, -1).join('\n')])].filter(Boolean).join('\n\n')
    const chars = [...before]
    found = {
      question: whole ? last : lastLine,
      detail: chars.length > MAX_CONTEXT ? `…${chars.slice(-MAX_CONTEXT).join('').trimStart()}` : before,
      options: quick,
    }
  }
  const reason = askPhoneOnlyReason(found.question, [found.detail, ...found.options, ...(wrapUp?.ask ? answered(wrapUp.ask, wrapUp.labels) : []), context])
  if (reason) return { skip: reason }
  return { question: clip(redact(found.question), MAX_QUESTION), detail: redact(found.detail), options: found.options }
}

// The one line the Stop hook hands to the session. It states what happened and names the
// question, so an answer that arrives late is recognisable as an answer to something older.
const oneLine = (text) => clip(String(text).replace(/\s+/g, ' ').replace(/"/g, "'").trim(), MAX_QUESTION)
export function answerText(question, answer, lang = 'ko') {
  return lines(lang).answer(oneLine(answer), oneLine(question))
}

// --- Phrases sent from the glasses ("말 보내기") ------------------------------------------------
// After a turn has ended, the owner may send one of the short phrases kept in the bridge's
// settings (bridge/config.mjs). It travels the same way as a picked answer: the background Stop
// hook of that turn is still waiting and hands the line to the session.
// A turn whose end talks about something the glasses may not start (the same word list as for
// questions) takes no phrase: "go ahead" there would be an approval given on the glasses.
// The answer's end, as a "go ahead" there goes ahead with it: the paragraphs before the last (up
// to MAX_CONTEXT characters) and all of the last one (its first line may say what a long list
// under it is about). Each line read there brings what the glasses do not show of it (a link's
// title, words where an address goes, a reference's label: state.mjs, plainLines), after the
// text and counted in no character: what Claude wrote there is what a "go ahead" starts (review 16).
function answerEnd(stopInput) {
  const lines = plainLines(String(stopInput?.last_assistant_message ?? ''))
  // The paragraphs plainText().split(/\n{2,}/) gives: the runs of lines between blank ones.
  const paragraphs = []
  let run = []
  for (const line of [...lines, { text: '' }]) {
    if (line.text) run.push(line)
    else {
      if (run.some((l) => l.text.trim())) paragraphs.push(run)
      run = []
    }
  }
  const texts = paragraphs.map((p) => p.map((l) => l.text).join('\n').trim())
  const before = texts.slice(0, -1).join('\n\n')
  const shown = [...before].slice(-MAX_CONTEXT).join('')
  const cut = before.length - shown.length // where the characters read before the last paragraph start
  const hidden = lines.filter((l) => !l.text.trim() && l.read).map((l) => l.read) // an answer that shows nothing
  let start = 0 // where the paragraph starts in `before`
  for (const [p, own] of paragraphs.entries()) {
    const whole = own.map((l) => l.text).join('\n')
    let end = start - (whole.length - whole.trimStart().length) // where each line ends in `before`
    for (const line of own) {
      end += line.text.length
      if (line.read && (p === paragraphs.length - 1 || end > cut)) hidden.push(line.read)
      end += 1
    }
    start += texts[p].length + 2
  }
  return [shown, texts.at(-1) ?? '', ...hidden].filter(Boolean).join('\n\n')
}

// The same rule for the questions with choices a Codex turn left (server.mjs): each with its choices, and
// the end of the answer the turn closed with, as the glasses show the question alone. (Codex's message
// of a question holds nothing but the question and its choices: 23 of 23, 2026-12-25.)
export function choicesPhoneOnlyReason(questions, answer) {
  const end = answerEnd({ last_assistant_message: String(answer ?? '').slice(-60_000) })
  for (const { title, options } of questions) {
    const reason = askPhoneOnlyReason(title, [...options, ...answered(title, options), end])
    if (reason) return reason
  }
  return null
}

// null when a phrase may be sent to the turn that just stopped, else the reason. A phrase is a
// plain "go ahead", so the same end counts as for a question (answerEnd). The turn's "next step"
// box counts as its end too: its question, summary and reply buttons say what a "go ahead" would
// start, and an app button is a next step only the desktop app can take.
export function sayBlockedReason(stopInput, wrapUp = null) {
  if (wrapUp?.appButtons) return 'PC 앱 단추로 답하는 질문'
  return askPhoneOnlyReason(answerEnd(stopInput), [wrapUp?.ask ?? '', wrapUp?.recap ?? '', ...(wrapUp?.labels ?? []), ...(wrapUp?.ask ? answered(wrapUp.ask, wrapUp.labels ?? []) : [])])
}

// The one line a sent phrase becomes.
export function sayText(text, lang = 'ko') {
  return lines(lang).say(oneLine(text))
}
// The same for words spoken to the glasses. They come as one line already and are never cut: voice.mjs
// (spokenText, MAX_SPOKEN) gives nothing longer than the line has room for. The guard and the glasses know the line by its first sentence, the same as a phrase's.
// allow: the acts the user allowed with them (spoken.mjs, WORD_ACTS).
export function spokenLine(text, lang = 'ko', allow = []) {
  return lines(lang).spoken(text, allow)
}
