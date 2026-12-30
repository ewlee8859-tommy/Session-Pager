#!/usr/bin/env node
// Session Pager on the PC: one command for setting up, running and looking after the bridge.
//
//   session-pager setup            guided setup: program folder, Claude Code hooks, Tailscale (its
//                                install, sign-in and Serve, bridge/guide.mjs), start with the PC,
//                                first pairing. Every change is shown and asked first.
//   session-pager start            run the bridge in this window (Ctrl+C stops); --background detaches
//   session-pager stop             stop a bridge running in the background
//   session-pager pair             the address and a one-time code to type on the phone
//   session-pager status           what is installed and running, and what to fix
//   session-pager doctor           the same; exits with 1 when something needs fixing
//   session-pager devices          paired phones
//   session-pager revoke <id|all>  forget a paired phone
//   session-pager serve on|off     the Tailscale Serve mapping for the bridge
//   session-pager autostart on|off start the bridge when you sign in
//   session-pager usage on|off     the plan usage check (claude -p /usage while the glasses watch)
//   session-pager voice on|off     writing down what is said to the glasses (bridge/voice-setup.mjs)
//   session-pager hooks <...>      the hook installer itself (plan | install | uninstall | status)
//   session-pager uninstall        remove hooks, autostart and the Serve mapping (--purge: data too)
// Options: --yes (yes to every question), --lang ko|en, --port <n>, --verbose
//
// Nothing here talks to anything but this PC's own bridge (127.0.0.1) and the local tailscale
// command. No account, no server of ours, no telemetry.
import { spawn } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, parse, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { autostartPlan, autostartState, autostartTarget, autostartUnreadable, removeAutostart, writeAutostart } from './autostart.mjs'
import { codexLeft } from './codex-send.mjs'
import { bareOrQuoted, createSettings, defaultStateDir, DENIED, GONE, isLink, leadsNowhere, linkTarget, LOCAL_HEADER, newNonce, NONCE_HEADER, programCommand, PROOF_HEADER, provenByBridge, quoted, readLocalToken, removeFile, removeTree, runnable, STATE_FILES, STATE_FOLDERS, stateDir, statCode, VERSION, workspaceRoot } from './config.mjs'
import { startDetached } from './detach.mjs'
import { MAX_DEVICES } from './devices.mjs'
import { LAUNCHER_CMD, LAUNCHER_SH, RUNTIME, packageJson } from './files.mjs'
import { guideHttps, guidePhone, guideTailscale, installPlan, openMacApp, openPage, runInstaller, runServe } from './guide.mjs'
import { isLang, osLang } from './i18n.mjs'
import { hookPorts, installed, namesFolder, parseSettings, PORT_TAKEN, portFolders, run as hooks, usesFolder } from './install.mjs'
import { markStopped, markTried, readRevive } from './revive.mjs'
import { phoneAddress, runTailscale, serveConfig, serveOffArgs, serveOnArgs, servePlan, tailnet } from './tailscale.mjs'
import { claudeSettingsDir, forgetClaudeDir, forgetSettingsFile, recordedSettings, samePath, unreadableRecord } from './title.mjs'
import { clearUsageOff, usageSkipReason, usageState, writeUsageOff } from './usage.mjs'
import { strangersInVoice, voiceCommand } from './voice-setup.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_PORT = 4177
const NPX = /[\\/]_npx[\\/]/ // where npx keeps what it runs, until it is cleaned
const MIN_NODE = 24

// --- Words -------------------------------------------------------------------------------
const WORDS = {
  ko: {
    yes: '(--yes: 예)',
    noTty: '(물어볼 수 없는 창이라 건너뜁니다. 터미널에서 실행하거나 --yes를 붙이세요)',
    title: (v) => `Session Pager PC 프로그램 ${v}`,
    usage: [
      '쓰는 법: session-pager <명령>',
      '  setup            처음 설정(폴더, Claude Code 훅, Tailscale Serve, 자동 시작, 폰 연결). 바꾸기 전에 매번 묻습니다',
      '  start            이 창에서 실행(Ctrl+C로 끝). --background는 창 없이 실행',
      '  stop             창 없이 실행 중인 것을 끝냄',
      '  pair             폰에 넣을 주소와 일회용 코드',
      '  status           설치·실행 상태',
      '  doctor           상태와 고칠 곳',
      '  devices          연결된 폰 목록',
      '  revoke <id|all>  폰 연결 지우기',
      '  serve on|off     Tailscale Serve 연결',
      '  autostart on|off 로그인할 때 자동 시작',
      '  usage on|off     안경에 보일 요금제 사용량 확인(claude -p /usage, 5분마다) 켜기·끄기',
      '  voice on|off     안경에 대고 한 말을 이 PC에서 받아쓰기 켜기·끄기(약 580 MB)',
      '  uninstall        훅·자동 시작·Serve 연결 지우기(--purge: 저장한 자료까지)',
      '옵션: --yes(모두 예), --lang ko|en, --port <번호>, --verbose',
    ],
    unknown: (c) => `모르는 명령입니다: ${c}`,
    oldNode: (v) => `Node.js ${v}입니다. ${MIN_NODE} 이상에서 확인했습니다. 문제가 생기면 Node.js를 올리세요.`,
    // start / stop
    running: (port) => `실행 중입니다 (127.0.0.1:${port}). 끝내려면 Ctrl+C`,
    alreadyRunning: (port) => `이미 실행 중입니다 (127.0.0.1:${port}).`,
    portBusy: (port) => `포트 ${port}를 다른 프로그램이 쓰고 있습니다. 그 프로그램을 끄거나 --port로 다른 번호를 고르세요.`,
    startedBackground: (port) => `창 없이 실행했습니다 (127.0.0.1:${port}). 끝내기: session-pager stop`,
    startFailed: (log) => `실행하지 못했습니다. 기록: ${log}`,
    startTied: (why) => `Windows가 따로 실행하지 못해(${why}) 이 창이나 이 앱에 딸린 채로 실행했습니다. 이 창이나 앱이 닫히면 함께 꺼질 수 있습니다.`,
    stopped: '끝냈습니다.',
    notRunning: '실행 중이 아닙니다. 먼저 session-pager start (또는 start --background)를 실행하세요.',
    ownElsewhere: (port, use, stop) => [`이 저장 폴더의 PC 프로그램이 이미 포트 ${port}에서 실행 중입니다. 한 저장 폴더에 PC 프로그램을 하나 더 실행하면 로컬 토큰을 새로 써서, 포트 ${port}의 것은 이 폴더의 명령에 더 답하지 않습니다. 그 포트를 쓰거나, 먼저 그것을 끄세요.`, `그 포트를 쓰려면: ${use}`, `먼저 끄려면: ${stop}`],
    otherState: (port) => `포트 ${port}에서 실행 중인 Session Pager는 다른 저장 폴더를 씁니다. 같은 --state(또는 SESSION_PAGER_STATE)로 명령하거나, 그쪽을 끄고 다시 실행하세요. 둘 다 쓰려면 이쪽에 다른 포트(--port)를 주세요.`,
    stopNotOurs: '끝내지 못했습니다. 다른 창에서 직접 실행했다면 그 창에서 Ctrl+C를 누르세요.',
    nextPair: '폰 연결: 다른 터미널에서 session-pager pair',
    // tailscale
    tsMissing: 'Tailscale이 없습니다. https://tailscale.com/download 에서 설치하고 로그인한 뒤 다시 실행하세요.',
    tsOff: 'Tailscale에 로그인되어 있지 않습니다. Tailscale을 열어 로그인하세요.',
    tsNoHttps: 'Tailscale HTTPS 인증서가 꺼져 있습니다. https://login.tailscale.com/admin/dns 에서 HTTPS Certificates를 켜세요.',
    tsReady: (dns) => `Tailscale 켜짐: ${dns}`,
    // setup's Tailscale guide (bridge/guide.mjs)
    guideWait: '끝나면 저절로 이어집니다. (기다리지 않고 넘어가려면 Enter)',
    guideInstallAsk: (c) => `Tailscale이 없습니다. 폰과 PC를 안전하게 잇는 무료 앱입니다. 지금 설치할까요? (공식 설치 파일을 받습니다. Windows가 허용할지 물으면 '예'를 누르세요)  ${c}`,
    guideInstallPageAsk: (url) => `Tailscale이 없습니다. 폰과 PC를 안전하게 잇는 무료 앱입니다. 다운로드 페이지를 열까요?  ${url}`,
    guideInstallShell: 'Tailscale이 없습니다. 폰과 PC를 안전하게 잇는 무료 앱입니다. 다른 터미널에서 공식 설치 명령과 로그인 명령을 차례로 실행하세요.',
    guideInstallFailed: (url) => `설치가 끝나지 않았습니다. 다운로드 페이지를 열었으니 거기서 설치하세요: ${url}`,
    guideInstalled: 'Tailscale이 설치되어 있습니다.',
    guideSignInAsk: 'Tailscale에 로그인해야 합니다. 로그인 페이지를 열까요? (구글·애플·마이크로소프트 계정 등으로 됩니다. 처음이면 무료로 가입됩니다)',
    guideSignInLink: (url) => `브라우저에서 로그인하고 Connect를 누르세요. 열리지 않으면 이 주소를 여세요: ${url}`,
    guideSignInTray: '로그인 페이지를 열지 못했습니다. 화면 오른쪽 아래의 Tailscale 아이콘을 누르고 Log in을 고르세요.',
    guideSignInMac: 'Tailscale 앱을 열었습니다. 앱에서 로그인하세요. VPN 구성을 추가할지 물으면 허용하세요.',
    guideSignInShell: '다른 터미널에서 실행하고, 나오는 주소를 열어 로그인하세요: sudo tailscale up --operator=$USER',
    guideServeLink: (url) => `처음 한 번은 Tailscale에서 허용해야 합니다. 브라우저에 열린 페이지에서 Enable을 누르세요. Funnel(인터넷 공개) 선택이 보이면 끄세요. 쓰지 않습니다. 적용에 1분쯤 걸릴 수 있습니다. 열리지 않으면 이 주소를 여세요: ${url}`,
    guideHttps: (url) => `Tailscale HTTPS 인증서가 꺼져 있습니다. 열린 페이지의 맨 아래 HTTPS Certificates에서 Enable HTTPS를 누르세요: ${url}`,
    guidePhone: '폰에도 Tailscale이 있어야 합니다. 폰 카메라로 이 QR을 찍어 설치하고, 이 PC와 같은 계정으로 로그인하세요.',
    guidePhoneFound: '폰이 연결되었습니다.',
    guideLater: '폰 연결이 남았습니다. Tailscale을 준비한 뒤 setup을 다시 실행하면 이어서 합니다.',
    copyNpx: 'npx로 실행한 파일은 임시 폴더에 있어 지워질 수 있으므로, 복사하지 않으면 설정할 수 없습니다. 아무것도 바꾸지 않았습니다.',
    serveOn: (address) => `Tailscale Serve 연결됨: 폰에 넣을 주소 ${address}`,
    serveMissing: 'Tailscale Serve 연결이 없습니다. session-pager serve on 을 실행하세요.',
    serveAsk: (command) => `내 Tailscale 망 안에서만 열립니다. 실행할까요?  ${command}`,
    serveNoPort: '443, 8443, 10000 포트를 모두 다른 연결이 쓰고 있습니다. 하나를 비우고 다시 실행하세요.',
    serveFailed: 'Tailscale Serve를 켜지 못했습니다. tailscale이 한 말:',
    serveNone: 'Session Pager용 Tailscale Serve 연결이 없습니다.',
    serveOffAsk: (command) => `Serve 연결을 지울까요?  ${command}`,
    serveOffDone: 'Serve 연결을 지웠습니다.',
    funnel: (port) => `위험: 포트 ${port}에 Tailscale Funnel이 켜져 있어 인터넷 전체에 열려 있습니다. 먼저 끄세요: tailscale funnel --https=${port} off`,
    phones: (n, online) => (n ? `내 Tailscale 망의 폰 ${n}대, 지금 연결된 것 ${online}대` : '내 Tailscale 망에 폰이 없습니다. 폰에 Tailscale을 설치하고 같은 계정으로 로그인하세요.'),
    // pair
    pairHead: 'Even 앱의 Session Pager 화면(폰)에 넣으세요.',
    pairAddress: (a) => `  PC 주소   ${a}`,
    pairCode: (c) => `  연결 코드 ${c}`,
    pairNote: '  코드는 5분 동안 한 번만 쓸 수 있습니다. 이 PC와 같은 Tailscale 계정의 폰만 연결됩니다.',
    pairLocal: '  (--local: 이 PC에서 시험할 때만 씁니다)',
    // devices
    noDevices: '연결된 폰이 없습니다.',
    device: (d, seen) => `  ${d.id}  ${d.name}  마지막 사용 ${seen}`,
    never: '없음',
    revoked: (n) => `폰 연결 ${n}개를 지웠습니다.`,
    revokeWhich: '지울 폰의 id를 적으세요(session-pager devices에 나옵니다). 모두 지우려면 all',
    revokeNone: '그런 id의 폰이 없습니다.',
    phonesFull: (n) => `PC에 연결된 폰이 ${n}대로 가득 찼습니다. session-pager devices로 id를 보고 session-pager revoke <id|all>로 지운 뒤 다시 연결하세요.`,
    // autostart
    autoOn: (file) => `자동 시작이 켜져 있습니다: ${file}`,
    autoOff: '자동 시작이 꺼져 있습니다.',
    autoOther: (file) => `같은 이름의 다른 파일이 있어 건드리지 않습니다: ${file}`,
    autoAnother: (file) => `자동 시작 파일이 다른 Session Pager 설치(다른 포트나 저장 폴더)를 시작하므로 그대로 둡니다: ${file}. 이 설치를 대신 시작하게 하려면 그 파일을 지우고 autostart on을 다시 실행하세요.`,
    autoAnotherKept: (file) => `자동 시작 파일은 다른 Session Pager 설치(다른 포트나 저장 폴더)를 시작하므로 그대로 둡니다: ${file}`,
    autoAnotherAway: (dir, cmd, named) => `${named ? '자동 시작 파일' : '그 파일'}은 이 포트로 저장 폴더 ${dir}을 시작하는데, 그 폴더에 지금 닿지 않습니다. 그 폴더가 아주 없어졌다면 이 명령으로 끄세요: ${cmd}`,
    autoAnotherHere: (dir, cmd, named) => `${named ? '자동 시작 파일' : '그 파일'}은 이 포트로 저장 폴더 ${dir}을 시작합니다. 그 설치를 더 쓰지 않는다면 이 명령으로 끄세요: ${cmd}`,
    autoAnotherShort: '다른 설치를 시작함',
    autoUnreadShort: '파일을 읽지 못함',
    autoUnreadable: (file, why) => `자동 시작 파일이 있지만 읽지 못했습니다(${why}). Session Pager의 파일이면 직접 지우세요: ${file}`,
    autoAsk: (file) => `로그인할 때 자동으로 시작하게 이 파일을 만들까요?  ${file}`,
    autoMoveAsk: (file, port) => `자동 시작 파일이 이 저장 폴더를 포트 ${port}로 시작합니다. 이 포트로 바꿀까요?  ${file}`,
    autoMoveAskHooks: (file, port) => `자동 시작 파일이 이 저장 폴더를 포트 ${port}로 시작하고, 이 폴더의 훅도 그 포트에 있습니다(이 포트에는 없습니다). 그래도 이 포트로 바꿀까요?  ${file}`,
    autoMoveKept: (file, port, there) => `자동 시작 파일이 이 저장 폴더를 포트 ${port}로 시작하므로${there ? '(이 폴더의 훅이 그 포트에 있습니다)' : ''} 그대로 둡니다: ${file}. 그 포트로 설정하려면 setup을 --port ${port}로 실행하고, 이 포트로 옮기려면 먼저 이 포트에 훅을 설치하세요.`,
    autoWarnTheirs: (port, dirs) => `주의: 포트 ${port}의 Session Pager 훅은 저장 자료를 ${dirs.join(', ')}에 둡니다. 로그인할 때 이 저장 폴더의 PC 프로그램이 그 포트로 시작하면 그 훅의 포트를 빼앗습니다.`,
    autoWarnAway: (ports) => `주의: 이 저장 폴더의 훅은 포트 ${ports.join(', ')}에 있고 이 포트에는 없습니다. 로그인할 때 이 포트로 시작한 PC 프로그램은 그 훅에서 아무것도 받지 못합니다.`,
    autoAskAnyway: (file) => `그래도 이 파일을 만들까요?  ${file}`,
    autoMoveAskAnyway: (file, port) => `자동 시작 파일이 이 저장 폴더를 포트 ${port}로 시작합니다. 그래도 이 포트로 바꿀까요?  ${file}`,
    autoAway: (ports) => `자동 시작은 설정하지 않았습니다: 이 저장 폴더의 훅은 포트 ${ports.join(', ')}에 있고 이 포트에는 없어서, 로그인할 때 이 포트로 시작한 PC 프로그램은 그 훅에서 아무것도 받지 못합니다.`,
    autoSkipped: '자동 시작은 설정하지 않았습니다. 훅이 들어가지 않았기 때문입니다. 원인을 고친 뒤 setup을 다시 실행하세요.',
    autoTaken: (port) => `자동 시작은 설정하지 않았습니다: 포트 ${port}에서 다른 저장 폴더의 Session Pager가 실행 중입니다.`,
    autoElsewhere: (port, dirs) => `자동 시작은 설정하지 않았습니다: 포트 ${port}의 Session Pager 훅은 저장 자료를 ${dirs.join(', ')}에 둡니다. 이 저장 폴더의 PC 프로그램이 그 포트를 쓰면 그 훅의 포트를 빼앗습니다.`,
    autoWrote: (file) => `만들었습니다: ${file} (지우면 자동 시작이 꺼집니다)`,
    autoMoved: (file, from, to) => `바꿨습니다: ${file}이 이제 이 저장 폴더를 포트 ${from} 대신 ${to}로 시작합니다 (지우면 자동 시작이 꺼집니다)`,
    autoRun: '아래 명령을 한 번 실행하면 지금부터 적용됩니다:',
    autoRemoved: '자동 시작 파일을 지웠습니다.',
    autoRemoveFailed: (file, why) => `자동 시작 파일을 지우지 못했습니다(${why}). 직접 지우세요: ${file}`,
    autoUntried: '(macOS·Linux의 자동 시작은 아직 실제 기기에서 확인하지 못했습니다)',
    autoFirstMayFail: '(첫 명령이 그런 작업이 없다고 알려도 괜찮습니다)',
    // status / doctor
    stBridge: (v, port) => `PC 프로그램   실행 중, 버전 ${v}, 127.0.0.1:${port}`,
    stBridgeOff: 'PC 프로그램   실행 중이 아님',
    stState: (dir) => `저장 폴더     ${dir}`,
    stHooks: (n, of, extra) => `Claude Code 훅 ${n}/${of}${extra}`,
    stHooksNone: (file) => `Claude Code 훅 설치 안 됨 (${file})`,
    stApproval: '안경 승인',
    stAnswer: '턴 끝 답',
    stStatusLine: '상태 표시줄',
    stGlasses: (s) => `안경          ${s}`,
    glassesSeen: (sec) => `${sec}초 전에 확인함`,
    glassesNever: '아직 연결된 적 없음',
    stDevices: (n) => `연결된 폰     ${n}대`,
    stAuto: (s) => `자동 시작     ${s}`,
    stUsage: (s) => `사용량 확인   ${s}`,
    usageOff: (why) => `꺼짐 (${why})`,
    usageWhy: { model: '모델 호출 감지', user: 'session-pager usage off로 끔', env: (name) => `${name} 설정됨`, none: '이 실행에서는 쓰지 않음', unknown: '꺼짐 기록 파일 있음' },
    usageModel: 'Claude Code가 사용량 확인 명령을 모델로 보냈습니다. 다시 켜려면 session-pager usage on (또 그러면 다시 꺼집니다)',
    usageOnDone: '사용량 확인을 켰습니다. 안경이 보는 동안 5분마다 claude -p /usage를 실행합니다.',
    usageOnEnv: (name) => `다만 ${name}이(가) 설정된 환경에서는 실행하지 않습니다(요금제 사용량이 없는 계정).`,
    usageOffDone: '사용량 확인을 껐습니다. 안경의 사용량 화면에는 "정보 없음"이 나옵니다. 다시 켜기: session-pager usage on',
    on: '켜짐',
    off: '꺼짐',
    hookBroken: (path) => `훅이 가리키는 파일이 없습니다: ${path}  (session-pager setup을 다시 실행하세요)`,
    reopenMissing: 'Claude 앱을 껐다 켜서 다시 열린 세션이 안경의 말을 기다리지 않습니다(session-pager setup을 다시 실행하세요)',
    guardMissing: '턴 끝 답 훅에 안전장치가 없거나 모든 도구를 보지 않는 이전 것이어서, 안경에서 받은 답 뒤에도 위험한 도구 호출이 다 막히지 않습니다(session-pager setup을 다시 실행하세요)',
    allGood: '고칠 곳이 없습니다.',
    toFix: '고칠 곳:',
    // setup
    step: (n, of, name) => `\n${n}/${of} ${name}`,
    sFolder: '프로그램 위치',
    sHooks: 'Claude Code 훅',
    sTailscale: 'Tailscale',
    sAuto: '자동 시작',
    sPair: '실행과 폰 연결',
    copyAsk: (dir) => `프로그램을 ${dir} 에 복사할까요? (훅이 이 위치를 가리킵니다. 내려받은 폴더는 지워도 됩니다)`,
    copied: (dir) => `복사했습니다: ${dir}`,
    copyKept: '지금 폴더를 그대로 씁니다. 이 폴더를 옮기거나 지우면 훅이 멈춥니다.',
    carried: (dir, names) => `예전 이름(Agent Pager)의 설정을 가져왔습니다: ${names.join(', ')} (${dir}에서). 폰은 새 앱으로 다시 연결합니다.`,
    inPlace: (dir) => `위치: ${dir}`,
    hooksFile: (file) => `설정 파일: ${file} (바꾸기 전에 백업합니다)`,
    hooksBase: '  ① 세션 보기: 훅 9개와 상태 표시줄 덧씌우기. 읽기만 하고, 아무것도 승인하거나 막지 않습니다.',
    hooksAnswer: '  ② 안경에서 승인·답하기: 권한 요청 훅과 턴 끝 답 훅. 안경에서 고를 때만 답합니다. 위험 명령 목록에 맞는 요청은 PC에 남깁니다. 목록이 모든 명령을 알아보지는 못하니 승인하기 전에 요청 전체를 읽으세요. 안경의 답이나 말을 받은 세션은 PC에서 입력할 때까지 그런 명령을 실행하지 못합니다.',
    hooksRisk: [
      '  주의: 안경에서 승인한 요청은 PC에서 승인한 것과 똑같이 바로 실행되며, 되돌릴 수 없는 것도 있습니다.',
      '  ②는 모든 세션이 시작할 때 "Session Pager:" 글이 안경에서 고른 답이라는 짧은 안내도 넣습니다.',
    ],
    hooksAskBase: '①을 설치할까요?',
    hooksAskAnswer: '②도 설치할까요?',
    hooksSkipped: '훅을 설치하지 않았습니다. 안경에 세션이 보이지 않습니다.',
    hooksFailed: '훅을 설치하지 못했습니다. 이유는 위에 있습니다. 이대로는 안경에 세션이 보이지 않습니다. 원인을 고친 뒤 setup을 다시 실행하세요.',
    startAsk: 'PC 프로그램을 지금 창 없이 실행할까요?',
    done: '\n설정을 마쳤습니다.',
    doneExceptHooks: '\n훅을 빼고 설정을 마쳤습니다.',
    doneExceptPort: '\n자동 시작과 실행을 빼고 설정을 마쳤습니다.',
    doneExceptAll: '\n훅, 자동 시작과 실행을 빼고 설정을 마쳤습니다.',
    doneExceptStart: '\n실행을 빼고 설정을 마쳤습니다.',
    doneExceptHooksStart: '\n훅과 실행을 빼고 설정을 마쳤습니다.',
    portElsewhere: (port, dirs) => `PC 프로그램을 실행하지 않았습니다: 포트 ${port}의 Session Pager 훅은 저장 자료를 ${dirs.join(', ')}에 둡니다. 그 포트를 이 저장 폴더로 옮기려면 setup을 다시 실행해 훅을 설치하세요(그쪽 PC 프로그램이 꺼져 있을 때 됩니다). 둘 다 쓰려면 이쪽에 다른 포트(--port)를 주세요.`,
    portAway: (ports) => `PC 프로그램을 실행하지 않았습니다: 이 저장 폴더의 훅은 포트 ${ports.join(', ')}에 있고 이 포트에는 없어서, 이 포트로 실행하면 그 훅에서 아무것도 받지 못합니다. ${ports.length > 1 ? '그 포트 가운데 하나로 설정하려면 setup을 그 --port로' : `그 포트로 설정하려면 setup을 --port ${ports[0]}로`} 실행하고, 이 포트로 옮기려면 setup을 다시 실행해 훅을 설치하세요.`,
    doneNext: '다음: 폰의 Even 앱에서 Session Pager를 열고 위의 주소와 코드를 넣으세요.',
    command: (c) => `이 명령은 이렇게 실행합니다: ${c}`,
    // uninstall
    unAsk: 'Session Pager의 훅, 자동 시작, Serve 연결을 지울까요? (Claude Code 설정은 백업 후 원래대로 돌립니다)',
    unPurgeAsk: (dir) => `저장한 자료(연결된 폰, 설정, 기록)도 지울까요?  ${dir}`,
    unPurged: (dir) => `지웠습니다: ${dir}`,
    unPurgeFailed: (dir, why) => `다 지우지 못했습니다(${why}). 남은 것은 직접 지우세요: ${dir}`,
    unPurgeKept: (dir, names) => `지우지 않았습니다. 이 폴더에는 Session Pager가 만들지 않은 파일도 있습니다(${names}). 필요한 것만 직접 지우세요: ${dir}`,
    unDone: '지웠습니다. 폰의 Session Pager 화면에서 "연결 끊기"를 누르면 폰 쪽도 정리됩니다.',
    unNoFolder: (dir) => `Claude Code 폴더를 찾지 못해 그 안의 훅은 확인하지 못했습니다: ${dir}. 그 폴더가 다시 보일 때 uninstall을 한 번 더 실행하세요.`,
    unPurgeHooksLeft: (dir, file, ports, cmds) => `지우지 않았습니다: ${dir}. ${file}에 Session Pager 훅(포트 ${ports.join(', ')})이 아직 있고, 그 훅이 이 폴더의 프로그램이나 저장 자료를 씁니다. 먼저 ${cmds.join(', 이어서 ')}로 훅을 지운 뒤 uninstall --purge를 다시 실행하세요.`,
    unPurgeUnchecked: (dir, folders) => `지우지 않았습니다: ${dir}. ${folders.join(', ')} 폴더를 찾지 못해 그 안의 훅을 확인하지 못했기 때문입니다. 그 폴더가 다시 보일 때 uninstall --purge를 다시 실행하세요. ${folders.length > 1 ? '그 폴더가 모두' : '그 폴더가'} 아주 없어졌다면 ${dir}을 직접 지우세요.`,
    unPurgeUnread: (dir, file) => `지우지 않았습니다: ${dir}. ${file}을 설정으로 읽지 못해 그 안에 있을 수 있는 Session Pager 훅을 지우지 못했습니다. 그 파일을 고친 뒤 uninstall --purge를 다시 실행하세요.`,
    unPurgeUnreadable: (dir, file, code) => `지우지 않았습니다: ${dir}. ${file}이 있지만 읽지 못해(${code}) 그 안의 훅을 확인하지 못했습니다. 읽을 수 있게 고친 뒤 uninstall --purge를 다시 실행하세요.`,
    unPurgeUnparsed: (dir, file) => `지우지 않았습니다: ${dir}. ${file}이 올바른 설정(JSON 객체)이 아니어서 그 안에 남아 있을 수 있는 Session Pager 훅을 확인하지 못했습니다. 그 파일을 고친 뒤 uninstall --purge를 다시 실행하세요.`,
    unPurgeRecord: (dir, record, cmd) => `지우지 않았습니다: ${dir}. Session Pager가 훅을 넣은 설정 파일의 목록(${record})을 읽지 못해 그 파일들을 확인하지 못했습니다. 그 목록을 고치거나, 설정했던 모든 설정 파일에서 Session Pager를 지운 뒤(${cmd}, 다른 포트나 폴더로 설정한 것은 그 값으로) 그 목록을 지우고 uninstall --purge를 다시 실행하세요.`,
    unPurgeAutostart: (dir, file, cmd) => `지우지 않았습니다: ${dir}. 자동 시작 파일(${file})이 아직 이 폴더의 프로그램이나 저장 자료를 쓰는 브리지를 시작합니다. 먼저 ${cmd}로 끈 뒤 uninstall --purge를 다시 실행하세요.`,
    unCodexLeft: (count, dir, cmds) => `안경에서 Codex 앱으로 보낸 말 ${count}개를 아직 거둬들이지 못했습니다. 그대로 두면 Codex 앱이 나중에 실행할 수 있습니다. ${cmds.start}로 브리지를 다시 켜 1분쯤 두면 거둬들입니다. 그 뒤 ${cmds.again}을 다시 실행하세요. Codex 앱을 이미 지웠다면 그 말은 Codex의 대기열에 남아 있고, 앱을 다시 설치하면 실행될 수 있습니다. 그때는 앱을 열기 전에 브리지를 먼저 켜세요. 그럴 일이 없으면 ${dir} 폴더를 직접 지우면 됩니다.`,
    unPurgeAutostartLeft: (dir, file) => `지우지 않았습니다: ${dir}. 자동 시작 파일(${file})이 남아 있어 이 폴더의 프로그램이나 저장 자료를 쓰는 브리지를 시작할 수 있습니다. 그 파일을 직접 지운 뒤 uninstall --purge를 다시 실행하세요.`,
    unPurgeLink: (dir, real, cmd) => `지우지 않았습니다: ${dir}은 ${real}을 가리키는 링크입니다. 저장한 자료를 지우려면 ${cmd}를 실행한 뒤 링크 ${dir}을 지우세요.`,
    unPurgeNothing: (dir) => `지울 것이 없었습니다: ${dir}이 없습니다.`,
    unPurgeMadeGone: '그 폴더는 이번 실행이 위의 백업을 두려고 만든 것이라 다시 지웠습니다.',
    unPurgeTheirs: (port, dir, cmd) => `포트 ${port}의 훅은 저장 자료를 ${dir}에 두었습니다. 그 자료를 지우려면: ${cmd}`,
    unPurgeNotOurs: (dir, gone) => `지우지 않았습니다: ${dir}은 이번 실행 전부터 있던 폴더인데 Session Pager만 만드는 파일(연결된 폰, 키, 기록, 로그)이 하나도 없고, 이 포트의 훅은 저장 자료를 ${gone.length ? `다른 폴더 ${gone.join(', ')}에 두었는데 ${gone.length > 1 ? '그 폴더가 모두' : '그 폴더가'} 지금 없습니다` : '다른 폴더(아래)에 두었습니다'}.`,
    unPurgeBackupGone: '이번 실행이 위의 백업을 두려고 그 안에 만든 것은 다시 지웠습니다.',
    unNowhere: (dir, target) => `바꾼 것이 없습니다: ${dir}은 ${target ?? '다른 폴더'}을 가리키는 링크인데, 그곳이 지금 없습니다. 연결하지 않은 드라이브에 있다면 연결한 뒤 다시 실행하세요. 아주 없어졌다면 링크 ${dir}을 지우고 다시 실행하세요.`,
    unPurgeElsewhere: (dir, file, cmds) => `지우지 않았습니다: ${dir}. ${file}에 이 폴더의 프로그램이나 저장 자료를 쓰는 훅이나 상태 표시줄이 남아 있습니다. ${cmds.length ? `먼저 ${cmds.join(', 이어서 ')}로 지운 뒤` : 'Session Pager가 쓴 것이 아니므로 그 파일에서 직접 지운 뒤'} uninstall --purge를 다시 실행하세요.`,
    unUnread: (file) => `${file}을 설정으로 읽지 못해 그 안의 Session Pager 훅을 지우지 못했습니다. 그 파일을 고친 뒤 uninstall을 다시 실행하세요.`,
    unHooksFailed: (file) => `${file}의 Session Pager 훅을 지우지 못했습니다(이유는 위에 있습니다). 고친 뒤 uninstall을 다시 실행하세요.`,
    unPurgeHooksFailed: (dir, file) => `지우지 않았습니다: ${dir}. ${file}의 Session Pager 훅을 지우지 못했습니다(이유는 위에 있습니다). 고친 뒤 uninstall --purge를 다시 실행하세요.`,
    unNowhereAbove: (dir, link, target) => `바꾼 것이 없습니다: 저장 폴더 ${dir}은 ${link} 안에 있는데, ${link}은 ${target ?? '다른 폴더'}을 가리키는 링크이고 그곳이 지금 없습니다. 연결하지 않은 드라이브에 있다면 연결한 뒤 다시 실행하세요. 아주 없어졌다면 링크 ${link}을 지우고 다시 실행하세요.`,
    unNoDrive: (dir, root) => `바꾼 것이 없습니다: 저장 폴더 ${dir}이 있는 ${root}이 지금 없습니다(연결하지 않은 드라이브일 수 있습니다). 연결한 뒤 다시 실행하세요. 아주 없어졌다면 --purge 없이, 같은 --port에 새 빈 폴더를 --state로 주어 uninstall을 실행하세요. 그 포트의 Session Pager 훅을 어느 저장 폴더를 적었든 지우고, 백업은 그 폴더에 둡니다.`,
    unInTheWay: (dir, path) => `바꾼 것이 없습니다: ${path}이 파일이어서 저장 폴더 ${dir}에 닿지 못합니다. 그 파일을 옮기거나 이름을 바꾼 뒤 다시 실행하세요.`,
    unNoAccess: (dir, path, code) => `바꾼 것이 없습니다: ${path}을 확인하지 못해(${code}) 저장 폴더 ${dir}을 읽지 못했습니다. 접근 권한을 고친 뒤 다시 실행하세요.`,
    unAway: (dir, path, code) => `바꾼 것이 없습니다: ${path}에 닿지 못해(${code}) 저장 폴더 ${dir}을 읽지 못했습니다. 지금 연결되지 않은 네트워크 공유나 드라이브라면 연결한 뒤 다시 실행하세요. 아주 없어졌다면 --purge 없이, 같은 --port에 새 빈 폴더를 --state로 주어 uninstall을 실행하세요. 그 포트의 Session Pager 훅을 어느 저장 폴더를 적었든 지우고, 백업은 그 폴더에 둡니다.`,
    unPurgeLinkRoot: (dir, real) => `지우지 않았습니다: ${dir}은 드라이브의 맨 위 폴더 ${real}을 가리키는 링크이고, 드라이브의 맨 위 폴더는 지우지 않습니다. 링크가 더 필요 없으면 링크 ${dir}만 직접 지우세요.`,
    unDoneExcept: '위에 적은 것을 빼고 지웠습니다. 폰의 Session Pager 화면에서 "연결 끊기"를 누르면 폰 쪽도 정리됩니다.',
    cancelled: '그만뒀습니다. 바뀐 것은 없습니다.',
  },
  en: {
    yes: '(--yes: yes)',
    noTty: '(cannot ask in this window: skipped. Run it in a terminal or add --yes)',
    title: (v) => `Session Pager PC program ${v}`,
    usage: [
      'Usage: session-pager <command>',
      '  setup            first setup (folder, Claude Code hooks, Tailscale Serve, autostart, pairing). Asks before each change',
      '  start            run in this window (Ctrl+C stops). --background runs without a window',
      '  stop             stop the one running without a window',
      '  pair             the address and a one-time code for the phone',
      '  status           what is installed and running',
      '  doctor           status and what to fix',
      '  devices          paired phones',
      '  revoke <id|all>  forget a paired phone',
      '  serve on|off     the Tailscale Serve mapping',
      '  autostart on|off start when you sign in',
      '  usage on|off     the plan usage check for the glasses (claude -p /usage, every 5 minutes)',
      '  voice on|off     write down on this PC what you say to the glasses (about 580 MB)',
      '  uninstall        remove hooks, autostart and the Serve mapping (--purge: stored data too)',
      'Options: --yes (yes to all), --lang ko|en, --port <n>, --verbose',
    ],
    unknown: (c) => `Unknown command: ${c}`,
    oldNode: (v) => `This is Node.js ${v}. Session Pager was tried on ${MIN_NODE} and later; update Node.js if something fails.`,
    running: (port) => `Running (127.0.0.1:${port}). Ctrl+C stops it`,
    alreadyRunning: (port) => `Already running (127.0.0.1:${port}).`,
    portBusy: (port) => `Port ${port} is used by another program. Close it or pick another with --port.`,
    startedBackground: (port) => `Started without a window (127.0.0.1:${port}). To stop: session-pager stop`,
    startFailed: (log) => `Could not start. Log: ${log}`,
    startTied: (why) => `Windows could not start it on its own (${why}), so it runs tied to this window or app and may stop when that closes.`,
    stopped: 'Stopped.',
    notRunning: 'Not running. Run session-pager start (or start --background) first.',
    ownElsewhere: (port, use, stop) => [`This data folder's bridge is already running on port ${port}. A second bridge of one data folder writes a new local token, and the one on port ${port} would then no longer answer this folder's commands. Use that port, or stop that bridge first.`, `To use that port: ${use}`, `To stop that bridge first: ${stop}`],
    otherState: (port) => `The Session Pager running on port ${port} keeps its data in another folder. Use the same --state (or SESSION_PAGER_STATE), or stop that one and start again. To run both, give this one a port of its own (--port).`,
    stopNotOurs: 'Could not stop it. If it runs in another window, press Ctrl+C there.',
    nextPair: 'To connect a phone: session-pager pair (in another terminal)',
    tsMissing: 'Tailscale is not installed. Get it at https://tailscale.com/download, sign in, then run this again.',
    tsOff: 'Tailscale is not signed in. Open Tailscale and sign in.',
    tsNoHttps: 'Tailscale HTTPS certificates are off. Turn on HTTPS Certificates at https://login.tailscale.com/admin/dns',
    tsReady: (dns) => `Tailscale is on: ${dns}`,
    // setup's Tailscale guide (bridge/guide.mjs)
    guideWait: 'Setup goes on by itself when that is done. (Enter: go on without it)',
    guideInstallAsk: (c) => `Tailscale is not installed. It is a free app that connects your phone and this PC privately. Install it now? (This gets the official installer. When Windows asks whether to allow it, choose Yes)  ${c}`,
    guideInstallPageAsk: (url) => `Tailscale is not installed. It is a free app that connects your phone and this PC privately. Open the download page?  ${url}`,
    guideInstallShell: 'Tailscale is not installed. It is a free app that connects your phone and this PC privately. In another terminal, run the official install command, then the sign-in command.',
    guideInstallFailed: (url) => `The installation did not finish. The download page is open: install it from there: ${url}`,
    guideInstalled: 'Tailscale is installed.',
    guideSignInAsk: 'Tailscale needs you to sign in. Open the sign-in page? (A Google, Apple or Microsoft account will do; the first sign-in creates a free account)',
    guideSignInLink: (url) => `Sign in and press Connect in the browser. If no page opened, open this address: ${url}`,
    guideSignInTray: 'The sign-in page could not be opened. Click the Tailscale icon at the bottom right of the screen and choose Log in.',
    guideSignInMac: 'The Tailscale app is open. Sign in there, and allow the VPN configuration when macOS asks.',
    guideSignInShell: 'Run this in another terminal and open the address it prints to sign in: sudo tailscale up --operator=$USER',
    guideServeLink: (url) => `The first time, Tailscale asks you to allow this. Press Enable on the page that opened. If it offers Funnel (open to the internet), turn that off: it is not used. It can take about a minute. If no page opened, open this address: ${url}`,
    guideHttps: (url) => `Tailscale HTTPS certificates are off. On the page that opened, press Enable HTTPS under HTTPS Certificates, at the bottom: ${url}`,
    guidePhone: 'The phone needs Tailscale too. Scan this with the phone camera, install it, and sign in with the same account as on this PC.',
    guidePhoneFound: 'The phone is connected.',
    guideLater: 'The phone is not connected yet. Get Tailscale ready and run setup again: it goes on from here.',
    copyNpx: 'What npx runs is in a temporary folder that may be deleted, so setup cannot go on without the copy. Nothing was changed.',
    serveOn: (address) => `Tailscale Serve is set: the address for the phone is ${address}`,
    serveMissing: 'No Tailscale Serve mapping yet. Run: session-pager serve on',
    serveAsk: (command) => `This opens the bridge inside your own tailnet only. Run it?  ${command}`,
    serveNoPort: 'Ports 443, 8443 and 10000 are all used by other mappings. Free one and run this again.',
    serveFailed: 'Could not turn Tailscale Serve on. tailscale said:',
    serveNone: 'There is no Tailscale Serve mapping for Session Pager.',
    serveOffAsk: (command) => `Remove the Serve mapping?  ${command}`,
    serveOffDone: 'Serve mapping removed.',
    funnel: (port) => `Danger: Tailscale Funnel is on for port ${port}, which opens it to the whole internet. Turn it off first: tailscale funnel --https=${port} off`,
    phones: (n, online) => (n ? `Phones in your tailnet: ${n}, connected now: ${online}` : 'No phone in your tailnet. Install Tailscale on the phone and sign in with the same account.'),
    pairHead: 'Enter these on the Session Pager page in the Even app (phone).',
    pairAddress: (a) => `  PC address  ${a}`,
    pairCode: (c) => `  Code        ${c}`,
    pairNote: '  The code works once, for 5 minutes. Only a phone on the same Tailscale account as this PC can connect.',
    pairLocal: '  (--local: only for trying things on this PC)',
    noDevices: 'No paired phones.',
    device: (d, seen) => `  ${d.id}  ${d.name}  last used ${seen}`,
    never: 'never',
    revoked: (n) => `Removed ${n} paired phone(s).`,
    revokeWhich: 'Give the id of the phone to remove (see session-pager devices), or "all".',
    revokeNone: 'No phone with that id.',
    phonesFull: (n) => `This PC already has ${n} paired phones, the most it takes. See the ids with session-pager devices, remove one with session-pager revoke <id|all>, then pair again.`,
    autoOn: (file) => `Autostart is on: ${file}`,
    autoOff: 'Autostart is off.',
    autoOther: (file) => `Another file of that name is there and is left alone: ${file}`,
    autoAnother: (file) => `The autostart file starts another Session Pager install (another port or data folder), so it is left as it is: ${file}. To start this one instead, delete that file and run autostart on again.`,
    autoAnotherKept: (file) => `The autostart file starts another Session Pager install (another port or data folder), so it stays: ${file}`,
    autoAnotherAway: (dir, cmd, named) => `${named ? 'The autostart file' : 'That file'} starts the data folder ${dir} on this port, and that folder cannot be reached now. If it is gone for good, turn the file off with: ${cmd}`,
    autoAnotherHere: (dir, cmd, named) => `${named ? 'The autostart file' : 'That file'} starts the data folder ${dir} on this port. If that install is no longer used, turn the file off with: ${cmd}`,
    autoAnotherShort: 'starts another install',
    autoUnreadShort: 'file could not be read',
    autoUnreadable: (file, why) => `The autostart file is there but could not be read (${why}). If it is Session Pager's, delete it by hand: ${file}`,
    autoAsk: (file) => `Create this file so the bridge starts when you sign in?  ${file}`,
    autoMoveAsk: (file, port) => `The autostart file starts this data folder on port ${port}. Change it to this port?  ${file}`,
    autoMoveAskHooks: (file, port) => `The autostart file starts this data folder on port ${port}, where its hooks are; this port has none of them. Change it to this port anyway?  ${file}`,
    autoMoveKept: (file, port, there) => `The autostart file starts this data folder on port ${port}${there ? ', where its hooks are' : ''}, so it is left as it is: ${file}. To set this folder up on that port, run setup with --port ${port}; to move it to this port, install the hooks on this port first.`,
    autoWarnTheirs: (port, dirs) => `Note: the Session Pager hooks of port ${port} keep their data in ${dirs.join(', ')}. A bridge of this data folder started on that port at sign-in would take it from them.`,
    autoWarnAway: (ports) => `Note: this data folder's hooks are on port ${ports.join(', ')}, and none on this one. A bridge started on this port at sign-in gets nothing from them.`,
    autoAskAnyway: (file) => `Create this file anyway?  ${file}`,
    autoMoveAskAnyway: (file, port) => `The autostart file starts this data folder on port ${port}. Change it to this port anyway?  ${file}`,
    autoAway: (ports) => `Autostart was not set up: this data folder's hooks are on port ${ports.join(', ')}, and none on this one, so a bridge started on this port at sign-in would get nothing from them.`,
    autoSkipped: 'Autostart was not set up, as the hooks are not in. Fix that, then run setup again.',
    autoTaken: (port) => `Autostart was not set up: the Session Pager running on port ${port} keeps its data in another folder.`,
    autoElsewhere: (port, dirs) => `Autostart was not set up: the Session Pager hooks of port ${port} keep their data in ${dirs.join(', ')}, and a bridge of this data folder on that port would take it from them.`,
    autoWrote: (file) => `Created ${file} (delete it to turn autostart off)`,
    autoMoved: (file, from, to) => `Changed ${file}: it now starts this data folder on port ${to} instead of ${from} (delete it to turn autostart off)`,
    autoRun: 'Run this once to apply it now:',
    autoRemoved: 'Autostart file removed.',
    autoRemoveFailed: (file, why) => `The autostart file could not be removed (${why}). Delete it by hand: ${file}`,
    autoUntried: '(autostart on macOS and Linux has not been tried on a real machine yet)',
    autoFirstMayFail: '(the first command may say there was no such job: that is fine)',
    stBridge: (v, port) => `PC program     running, version ${v}, 127.0.0.1:${port}`,
    stBridgeOff: 'PC program     not running',
    stState: (dir) => `Data folder    ${dir}`,
    stHooks: (n, of, extra) => `Claude hooks   ${n}/${of}${extra}`,
    stHooksNone: (file) => `Claude hooks   not installed (${file})`,
    stApproval: 'glasses approval',
    stAnswer: 'turn-end answers',
    stStatusLine: 'status line',
    stGlasses: (s) => `Glasses        ${s}`,
    glassesSeen: (sec) => `checked ${sec} s ago`,
    glassesNever: 'never connected yet',
    stDevices: (n) => `Paired phones  ${n}`,
    stAuto: (s) => `Autostart      ${s}`,
    stUsage: (s) => `Usage check    ${s}`,
    usageOff: (why) => `off (${why})`,
    usageWhy: { model: 'the command reached the model', user: 'turned off with session-pager usage off', env: (name) => `${name} is set`, none: 'not used by this run', unknown: 'off record present' },
    usageModel: 'Claude Code sent the usage command to the model. To turn it on again: session-pager usage on (it turns off again if that happens again)',
    usageOnDone: 'Usage check on. While the glasses watch, claude -p /usage runs every 5 minutes.',
    usageOnEnv: (name) => `It does not run where ${name} is set, though (no plan usage on such an account).`,
    usageOffDone: 'Usage check off. The glasses\' usage page shows "no data". To turn it on again: session-pager usage on',
    on: 'on',
    off: 'off',
    hookBroken: (path) => `A hook points to a file that is gone: ${path}  (run session-pager setup again)`,
    reopenMissing: 'A session that Claude opens again after a restart does not wait for the glasses (run session-pager setup again)',
    guardMissing: 'The turn-end answer hooks have no guard, or one from an earlier build that does not look at every tool, so risky tool calls are not all held back after an answer from the glasses (run session-pager setup again)',
    allGood: 'Nothing to fix.',
    toFix: 'To fix:',
    step: (n, of, name) => `\n${n}/${of} ${name}`,
    sFolder: 'Program folder',
    sHooks: 'Claude Code hooks',
    sTailscale: 'Tailscale',
    sAuto: 'Autostart',
    sPair: 'Start and pair',
    copyAsk: (dir) => `Copy the program to ${dir}? (the hooks will point there; the downloaded folder can then be deleted)`,
    copied: (dir) => `Copied to ${dir}`,
    copyKept: 'Using this folder as it is. Moving or deleting it stops the hooks.',
    carried: (dir, names) => `Carried the settings of the earlier name (Agent Pager) from ${dir}: ${names.join(', ')}. The phone pairs again with the new app.`,
    inPlace: (dir) => `Folder: ${dir}`,
    hooksFile: (file) => `Settings file: ${file} (backed up before any change)`,
    hooksBase: '  (1) See sessions: nine hooks and a status-line wrapper. Read-only: they never approve or block anything.',
    hooksAnswer: '  (2) Approve and answer on the glasses: a permission hook and turn-end answer hooks. They answer only when you pick on the glasses. Requests that match the risky-command list stay on the PC; the list cannot recognise every command, so read the full request before you approve. A session that took an answer or a phrase from the glasses cannot run such commands until you type in it on the PC.',
    hooksRisk: [
      '  Note: a request approved on the glasses runs at once, exactly as if approved on the PC, and some cannot be undone.',
      '  (2) also adds a short note to every session saying that a "Session Pager:" line is the answer picked on the glasses.',
    ],
    hooksAskBase: 'Install (1)?',
    hooksAskAnswer: 'Install (2) as well?',
    hooksSkipped: 'Hooks were not installed. The glasses will show no sessions.',
    hooksFailed: 'Hooks were not installed (see above). The glasses will show no sessions. Fix that, then run setup again.',
    startAsk: 'Start the PC program now, without a window?',
    done: '\nSetup finished.',
    doneExceptHooks: '\nSetup finished, except the hooks.',
    doneExceptPort: '\nSetup finished, except autostart and starting the bridge.',
    doneExceptAll: '\nSetup finished, except the hooks, autostart and starting the bridge.',
    doneExceptStart: '\nSetup finished, except starting the bridge.',
    doneExceptHooksStart: '\nSetup finished, except the hooks and starting the bridge.',
    portElsewhere: (port, dirs) => `The bridge was not started: the Session Pager hooks of port ${port} keep their data in ${dirs.join(', ')}. To move that port to this data folder, run setup again and install the hooks (it works while that bridge is off). To run both, give this one a port of its own (--port).`,
    portAway: (ports) => `The bridge was not started: this data folder's hooks are on port ${ports.join(', ')}, and none on this one, so a bridge on this port would get nothing from them. To set this folder up on ${ports.length > 1 ? 'one of those ports, run setup with its --port' : `that port, run setup with --port ${ports[0]}`}; to move it to this port, run setup again and install the hooks.`,
    doneNext: 'Next: open Session Pager in the Even app on your phone and enter the address and code above.',
    command: (c) => `Run this command as: ${c}`,
    unAsk: 'Remove Session Pager hooks, autostart and the Serve mapping? (Claude Code settings are backed up, then restored)',
    unPurgeAsk: (dir) => `Also delete the stored data (paired phones, settings, logs)?  ${dir}`,
    unPurged: (dir) => `Deleted ${dir}`,
    unPurgeFailed: (dir, why) => `Not everything could be deleted (${why}). Delete what is left by hand: ${dir}`,
    unPurgeKept: (dir, names) => `Nothing was deleted: this folder also holds files Session Pager did not make (${names}). Delete what you want by hand: ${dir}`,
    unDone: 'Removed. Tap "Disconnect" on the phone\'s Session Pager page to clear the phone side too.',
    unNoFolder: (dir) => `The Claude Code folder was not found, so its hooks were not checked: ${dir}. Run uninstall again when that folder is back.`,
    unPurgeHooksLeft: (dir, file, ports, cmds) => `Nothing was deleted from ${dir}: Session Pager hooks for port ${ports.join(', ')} are still in ${file}, and they run the program in this folder or keep their data in it. Remove them first (${cmds.join(', then ')}), then run uninstall --purge again.`,
    unPurgeUnchecked: (dir, folders) => folders.length > 1
      ? `Nothing was deleted from ${dir}: ${folders.join(', ')} were not found, so the hooks in them could not be checked. Run uninstall --purge again when those folders are back. If every one of them is gone for good, delete ${dir} yourself.`
      : `Nothing was deleted from ${dir}: ${folders[0]} was not found, so the hooks in it could not be checked. Run uninstall --purge again when that folder is back. If it is gone for good, delete ${dir} yourself.`,
    unPurgeUnread: (dir, file) => `Nothing was deleted from ${dir}: ${file} could not be read as settings, so the Session Pager hooks that may be in it were not removed. Fix that file, then run uninstall --purge again.`,
    unPurgeUnreadable: (dir, file, code) => `Nothing was deleted from ${dir}: ${file} is there but could not be read (${code}), so the hooks in it could not be checked. Make it readable, then run uninstall --purge again.`,
    unPurgeUnparsed: (dir, file) => `Nothing was deleted from ${dir}: ${file} is not valid settings (a JSON object), so the Session Pager hooks that may still be in it could not be checked. Fix that file, then run uninstall --purge again.`,
    unPurgeRecord: (dir, record, cmd) => `Nothing was deleted from ${dir}: ${record}, the list of the settings files Session Pager put hooks in, could not be read, so those files could not be checked. Fix that list; or take Session Pager out of every settings file you set it up in (${cmd}; with its own --port and --state for one set up with others), delete the list, then run uninstall --purge again.`,
    unPurgeAutostart: (dir, file, cmd) => `Nothing was deleted from ${dir}: the autostart file ${file} still starts a bridge that runs the program in this folder or keeps its data in it. Turn it off first (${cmd}), then run uninstall --purge again.`,
    unCodexLeft: (count, dir, cmds) => `${count === 1 ? 'A phrase' : `${count} phrases`} sent from the glasses to the Codex app could not be taken back yet, and the Codex app may still run ${count === 1 ? 'it' : 'them'} later. Start the bridge again with ${cmds.start} and leave it on for about a minute: that takes ${count === 1 ? 'it' : 'them'} back. Then run ${cmds.again} again. If the Codex app is already gone, ${count === 1 ? 'it stays' : 'they stay'} in Codex's own queue and may run once the app is installed again: start the bridge before you open the app then. If that will not happen, delete the folder ${dir} yourself.`,
    unPurgeAutostartLeft: (dir, file) => `Nothing was deleted from ${dir}: the autostart file ${file} is still there and may start a bridge that runs the program in this folder or keeps its data in it. Delete that file by hand, then run uninstall --purge again.`,
    unPurgeLink: (dir, real, cmd) => `Nothing was deleted: ${dir} is a link to ${real}. To delete the stored data, run ${cmd}, then delete the link ${dir}.`,
    unPurgeNothing: (dir) => `There was nothing to delete: ${dir} is not there.`,
    unPurgeMadeGone: 'This run made that folder only for the backup above, and took it out again.',
    unPurgeTheirs: (port, dir, cmd) => `The hooks of port ${port} kept their data in ${dir}. To delete that: ${cmd}`,
    unPurgeNotOurs: (dir, gone) => `Nothing was deleted from ${dir}: it was there before this run and holds none of the files only Session Pager makes (paired phones, keys, records, logs), and the hooks of this port kept their data in ${gone.length > 1 ? `other folders, ${gone.join(', ')}, which are not there now` : gone.length ? `another folder, ${gone[0]}, which is not there now` : 'another folder (below)'}.`,
    unPurgeBackupGone: 'What this run made in it for the backup above was taken out again.',
    unNowhere: (dir, target) => `Nothing changed: ${dir} is a link to ${target ?? 'another folder'}, which is not there now. If it is on a drive that is not attached, attach it and run this again. If it is gone for good, delete the link ${dir} and run this again.`,
    unPurgeElsewhere: (dir, file, cmds) => `Nothing was deleted from ${dir}: ${file} still has hooks or a status line that run the program in this folder or keep their data in it. ${cmds.length ? `Remove them first (${cmds.join(', then ')}), then` : 'Session Pager did not write them: take them out of that file by hand, then'} run uninstall --purge again.`,
    unUnread: (file) => `The Session Pager hooks in ${file} were not removed: the file could not be read as settings. Fix that file, then run uninstall again.`,
    unHooksFailed: (file) => `The Session Pager hooks in ${file} were not removed (the reason is above). Fix that, then run uninstall again.`,
    unPurgeHooksFailed: (dir, file) => `Nothing was deleted from ${dir}: the Session Pager hooks in ${file} were not removed (the reason is above). Fix that, then run uninstall --purge again.`,
    unNowhereAbove: (dir, link, target) => `Nothing changed: the data folder ${dir} is inside ${link}, a link to ${target ?? 'another folder'}, which is not there now. If it is on a drive that is not attached, attach it and run this again. If it is gone for good, delete the link ${link} and run this again.`,
    unNoDrive: (dir, root) => `Nothing changed: the data folder ${dir} is on ${root}, which is not there now (a drive that is not attached?). Attach it and run this again. If it is gone for good, run uninstall without --purge, with the same --port and --state set to a new empty folder: that takes out the Session Pager hooks of this port, whatever data folder they name, and keeps their backup in that folder.`,
    unInTheWay: (dir, path) => `Nothing changed: the data folder ${dir} cannot be reached, as ${path} is a file. Move or rename that file, then run this again.`,
    unNoAccess: (dir, path, code) => `Nothing changed: ${path} could not be checked (${code}), so the data folder ${dir} could not be read. Give yourself access to it, then run this again.`,
    unAway: (dir, path, code) => `Nothing changed: ${path} could not be reached (${code}), so the data folder ${dir} could not be read. If it is a network share or drive that is not connected now, connect it and run this again. If it is gone for good, run uninstall without --purge, with the same --port and --state set to a new empty folder: that takes out the Session Pager hooks of this port, whatever data folder they name, and keeps their backup in that folder.`,
    unPurgeLinkRoot: (dir, real) => `Nothing was deleted: ${dir} is a link to ${real}, the top folder of a drive, which is never deleted. If you no longer need the link, delete the link ${dir} yourself.`,
    unDoneExcept: 'Removed, except what is named above. Tap "Disconnect" on the phone\'s Session Pager page to clear the phone side too.',
    cancelled: 'Stopped. Nothing was changed.',
  },
}

// --- Plumbing ------------------------------------------------------------------------------
export function parseArgs(argv) {
  const flags = new Set()
  const values = {}
  const rest = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (['--port', '--lang', '--state', '--file', '--from'].includes(arg)) values[arg.slice(2)] = argv[(i += 1)]
    else if (arg.startsWith('--')) flags.add(arg.slice(2))
    else rest.push(arg)
  }
  return { flags, values, rest }
}

function terminal() {
  return {
    out: (line = '') => console.log(line),
    tty: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    ask(question) {
      const reader = createInterface({ input: process.stdin, output: process.stdout })
      return new Promise((ok) => reader.question(question, (answer) => {
        reader.close()
        ok(answer)
      }))
    },
    // Enter while setup waits for something done elsewhere. Ctrl+C ends the program, as it does
    // when nothing reads the keys.
    enter() {
      const reader = createInterface({ input: process.stdin, output: process.stdout })
      reader.on('SIGINT', () => {
        reader.close()
        process.exit(130)
      })
      return { pressed: new Promise((ok) => reader.once('line', () => ok(true))), close: () => reader.close() }
    },
  }
}

const YES = ['y', 'yes', 'ㅛ', '예', '네', '응']

async function confirm(ctx, question, fallback = true) {
  if (ctx.flags.has('yes')) {
    ctx.out(`${question} ${ctx.t.yes}`)
    return true
  }
  if (!ctx.io.tty) {
    ctx.out(`${question} ${ctx.t.noTty}`)
    return false
  }
  const answer = String(await ctx.io.ask(`${question} ${fallback ? '[Y/n]' : '[y/N]'} `)).trim().toLowerCase()
  return answer ? YES.includes(answer) : fallback
}

// One call to this PC's bridge, with the local token from the data folder (the bridge answers
// /local/* to nobody else). The token goes only to a program that has first proved it knows it
// (bridge/config.mjs, provenByBridge): another program that opened the port gets nothing.
// null = nothing there, another program, or a refusal; ctx.denied then tells whether it looked
// like a Session Pager bridge that keeps its data in another folder.
async function local(ctx, path, body = {}) {
  ctx.denied = false
  const token = readLocalToken(ctx.dir)
  try {
    const nonce = newNonce()
    const health = await fetch(`http://127.0.0.1:${ctx.port}/health`, { headers: { [NONCE_HEADER]: nonce }, redirect: 'error', signal: AbortSignal.timeout(8000) })
    const text = await health.text()
    if (!health.ok || !provenByBridge(token, nonce, text, health.headers.get(PROOF_HEADER))) {
      try {
        ctx.denied = health.ok && JSON.parse(text)?.ok === true
      } catch {}
      return null
    }
    const res = await fetch(`http://127.0.0.1:${ctx.port}${path}`, { method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', [LOCAL_HEADER]: token }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) })
    if (res.ok) return await res.json()
    if (res.status === 403 && (await res.json().catch(() => null))?.error === 'local token') ctx.denied = true
    return null
  } catch {
    return null
  }
}

// The running bridge's own account of itself, or null (nothing there, or another program).
async function bridgeStatus(ctx) {
  const status = await local(ctx, '/local/status')
  return status?.app === 'session-pager' ? status : null
}
const notRunning = (ctx) => (ctx.denied ? ctx.t.otherState(ctx.port) : ctx.t.notRunning)

const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms))

// How to type this command again (bridge/config.mjs, programCommand), for a command that goes on
// with these paths.
const commandName = (ctx, paths = []) => programCommand(HERE, ctx.home, paths)
export { runnable }
// --port and --state as a command of this install needs them: --port unless it is the port a
// command without it uses, --state unless it is the folder a command without it uses.
const portState = (ctx) => `${ctx.port === Number(process.env.SESSION_PAGER_PORT ?? DEFAULT_PORT) ? '' : ` --port ${ctx.port}`}${samePath(ctx.dir, stateDir()) ? '' : ` --state ${quoted(ctx.dir)}`}`

// Tailscale and Serve in one look. `problems` are the lines to show; `address` is what the phone needs.
async function network(ctx) {
  const net = await ctx.deps.tailnet()
  const problems = []
  let plan = null
  if (!net.installed) problems.push(ctx.t.tsMissing)
  else if (!net.running || !net.dns) problems.push(ctx.t.tsOff)
  else {
    if (!net.https) problems.push(ctx.t.tsNoHttps)
    plan = servePlan((await ctx.deps.serveConfig()) ?? {}, ctx.port)
    if (plan.funnel) problems.push(ctx.t.funnel(plan.current))
    else if (plan.current === null) problems.push(ctx.t.serveMissing)
  }
  const address = plan && plan.current !== null && !plan.funnel ? phoneAddress(net.dns, plan.current) : null
  return { net, plan, problems, address }
}

// --- Commands ------------------------------------------------------------------------------
async function start(ctx) {
  const portArgs = ['--port', String(ctx.port), ...(ctx.customState ? ['--state', ctx.dir] : [])]
  if (ctx.flags.has('background')) {
    if (await bridgeStatus(ctx)) {
      ctx.out(ctx.t.alreadyRunning(ctx.port))
      return 0
    }
    if (ctx.denied) {
      ctx.out(ctx.t.otherState(ctx.port))
      return 1
    }
  }
  const elsewhere = await ownElsewhere(ctx)
  if (elsewhere !== null) {
    for (const line of ownElsewhereNote(ctx, elsewhere)) ctx.out(line)
    return 1
  }
  if (ctx.flags.has('background')) {
    // Not tied to this process or to what started it (on Windows, its job: bridge/detach.mjs).
    const started = ctx.deps.detach({ file: process.execPath, args: [join(HERE, 'cli.mjs'), 'start', ...portArgs], cwd: ctx.home, platform: ctx.deps.platform })
    for (let i = 0; i < 40; i += 1) {
      await sleep(250)
      if (await bridgeStatus(ctx)) {
        ctx.out(ctx.t.startedBackground(ctx.port))
        if (started.how === 'tied') ctx.out(ctx.t.startTied(started.why))
        return 0
      }
    }
    ctx.out(ctx.t.startFailed(join(ctx.dir, 'bridge.log')))
    return 1
  }
  const { codexFolder, startBridge } = await import('./server.mjs')
  let bridge = null
  const stop = async () => {
    await bridge?.close()
    process.exit(0)
  }
  try {
    // key: null = no development key; phones pair with a code and get their own key.
    bridge = await startBridge({ port: ctx.port, dir: ctx.dir, key: null, quiet: !ctx.flags.has('verbose'), codexRoot: codexFolder(), onStop: stop })
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error
    const ours = await bridgeStatus(ctx)
    ctx.out(ours ? ctx.t.alreadyRunning(ctx.port) : ctx.denied ? ctx.t.otherState(ctx.port) : ctx.t.portBusy(ctx.port))
    return ours ? 0 : 1
  }
  // Started: the event hook may start it again if it ends on its own (bridge/revive.mjs).
  markStopped(ctx.dir, false)
  // Ctrl+C is the user stopping it: the hook leaves it off.
  process.on('SIGINT', () => {
    markStopped(ctx.dir, true)
    return stop()
  })
  process.on('SIGTERM', stop)
  ctx.out(ctx.t.title(VERSION))
  ctx.out(ctx.t.running(bridge.port))
  ctx.out(ctx.t.nextPair)
  return new Promise(() => {}) // until Ctrl+C or `session-pager stop`
}

// Stopped on purpose: marked before the bridge is asked to stop, so the turn-end hooks it lets go
// as it stops find the mark at once and end (bridge/stop-hook.mjs), and the event hook leaves it
// off (bridge/revive.mjs). restart: setup stops an older copy to start the new one: a try to start
// it counts as made now instead (setup marks it stopped when the new one does not start), so the
// hooks wait for the new one without starting one meanwhile. Not stopped: the mark goes back.
async function stop(ctx, { restart = false } = {}) {
  if (!(await bridgeStatus(ctx))) {
    ctx.out(notRunning(ctx))
    return ctx.denied ? 1 : 0
  }
  const before = readRevive(ctx.dir)
  if (restart) markTried(ctx.dir)
  else markStopped(ctx.dir, true)
  const answer = await local(ctx, '/local/stop')
  for (let i = 0; answer?.ok && i < 20; i += 1) {
    await sleep(250)
    if (!(await bridgeStatus(ctx))) {
      ctx.out(ctx.t.stopped)
      return 0
    }
  }
  if (restart) markTried(ctx.dir, before.at)
  else markStopped(ctx.dir, before.stopped)
  ctx.out(ctx.t.stopNotOurs)
  return 1
}

// This data folder's own bridge running on another port it is known to use: the port the autostart
// file starts it on, and those of its hooks (set up before with another --port). A second bridge of
// one data folder writes a new local token, and the first then no longer answers this folder's
// commands: `status` calls it another folder's, `stop` cannot stop it (review 16). null: none found.
async function ownElsewhere(ctx) {
  const ports = new Set()
  const plan = autoPlan(ctx)
  const target = autostartState(plan) === 'another' ? autostartTarget(plan) : null
  if (target && samePath(target.dir, ctx.dir)) ports.add(target.port)
  const settings = claudeSettings(ctx)
  if (isSettingsObject(settings)) for (const port of hookPorts(settings)) if (hooksName(ctx, settings, port)) ports.add(port)
  ports.delete(ctx.port)
  for (const port of [...ports].sort((a, b) => a - b)) if (await bridgeStatus({ ...ctx, port })) return port
  return null
}
// What to do about it, each as a whole command with this data folder by name: stop on that port
// without --state asks the default data folder, and calls this folder's bridge another folder's
// (review 16). To use that port: the command given (setup with the flags that change what it
// does), on that port. To stop that bridge: stop on that port.
function ownElsewhereNote(ctx, port) {
  const command = ctx.rest[0] === 'setup' ? 'setup' : 'start'
  const file = command === 'setup' && ctx.values.file ? [ctx.file] : []
  const flags = command === 'setup' ? (ctx.flags.has('in-place') ? ' --in-place' : '') : ctx.flags.has('background') ? ' --background' : ''
  const use = `${commandName(ctx, [ctx.dir, ...file])} ${command}${flags} --port ${port}${file.length ? ` --file ${quoted(ctx.file)}` : ''} --state ${quoted(ctx.dir)}`
  return ctx.t.ownElsewhere(port, use, `${commandName(ctx, [ctx.dir])} stop --port ${port} --state ${quoted(ctx.dir)}`)
}

const spaced = (code) => `${code.slice(0, 3)} ${code.slice(3)}`

async function pair(ctx) {
  const running = await bridgeStatus(ctx)
  if (!running) {
    ctx.out(notRunning(ctx))
    return 1
  }
  // A phone more would be refused: say how to make room first.
  if ((running.devices?.length ?? 0) >= MAX_DEVICES) {
    ctx.out(ctx.t.phonesFull(MAX_DEVICES))
    return 1
  }
  if (ctx.flags.has('local')) {
    const issued = await local(ctx, '/local/pair-code')
    ctx.out(ctx.t.pairAddress(`http://127.0.0.1:${ctx.port}`))
    ctx.out(ctx.t.pairCode(spaced(issued.code)))
    ctx.out(ctx.t.pairLocal)
    return 0
  }
  // A code is only worth showing when the phone can actually reach this PC.
  const { net, problems, address } = await network(ctx)
  if (problems.length || !address) {
    for (const line of problems) ctx.out(line)
    return 1
  }
  const issued = await local(ctx, '/local/pair-code')
  if (!issued?.code) {
    ctx.out(notRunning(ctx))
    return 1
  }
  ctx.out(ctx.t.pairHead)
  ctx.out(ctx.t.pairAddress(address))
  ctx.out(ctx.t.pairCode(spaced(issued.code)))
  ctx.out(ctx.t.pairNote)
  if (!net.phonesOnline) ctx.out(`  ${ctx.t.phones(net.phones, net.phonesOnline)}`)
  return 0
}

async function devices(ctx) {
  const answer = await local(ctx, '/local/devices')
  if (!answer) {
    ctx.out(notRunning(ctx))
    return 1
  }
  if (!answer.devices.length) ctx.out(ctx.t.noDevices)
  for (const device of answer.devices) {
    ctx.out(ctx.t.device(device, device.lastSeen ? new Date(device.lastSeen).toLocaleString(ctx.lang === 'ko' ? 'ko-KR' : 'en-US') : ctx.t.never))
  }
  return 0
}

async function revoke(ctx) {
  const which = ctx.rest[1]
  if (!which) {
    ctx.out(ctx.t.revokeWhich)
    return 1
  }
  const answer = await local(ctx, '/local/devices')
  if (!answer) {
    ctx.out(notRunning(ctx))
    return 1
  }
  const ids = which === 'all' ? answer.devices.map((device) => device.id) : answer.devices.filter((device) => device.id === which).map((device) => device.id)
  if (!ids.length) {
    ctx.out(which === 'all' ? ctx.t.noDevices : ctx.t.revokeNone)
    return which === 'all' ? 0 : 1
  }
  let removed = 0
  for (const id of ids) if ((await local(ctx, '/local/revoke', { id }))?.ok) removed += 1
  ctx.out(ctx.t.revoked(removed))
  return 0
}

// Turns the Serve mapping on. Returns the phone address, or null. With `guide` (setup in a
// terminal) whatever is missing on the way is offered and waited for, the phone included.
async function serveOn(ctx, { guide = false } = {}) {
  let net = await ctx.deps.tailnet()
  if (guide) net = await guideTailscale(ctx, net, (question) => confirm(ctx, question))
  if (!net.installed) return void ctx.out(ctx.t.tsMissing) ?? null
  if (!net.running || !net.dns) return void ctx.out(ctx.t.tsOff) ?? null
  ctx.out(ctx.t.tsReady(net.dns))
  if (!net.https && !guide) ctx.out(ctx.t.tsNoHttps)
  let plan = servePlan((await ctx.deps.serveConfig()) ?? {}, ctx.port)
  if (plan.funnel) return void ctx.out(ctx.t.funnel(plan.current)) ?? null
  if (plan.current === null) {
    if (plan.free === null) return void ctx.out(ctx.t.serveNoPort) ?? null
    const args = serveOnArgs(plan.free, ctx.port)
    if (!(await confirm(ctx, ctx.t.serveAsk(`tailscale ${args.join(' ')}`)))) return null
    // The first use of Serve in a tailnet answers with a link to allow it: show what it said.
    const run = guide ? await runServe(ctx, args) : await ctx.deps.runTailscale(args, { timeout: 30_000 })
    plan = servePlan((await ctx.deps.serveConfig()) ?? {}, ctx.port)
    if (plan.current === null) {
      ctx.out(ctx.t.serveFailed)
      for (const line of `${run.stdout}\n${run.stderr}`.split(/\r?\n/).filter((text) => text.trim())) ctx.out(`  ${line}`)
      return null
    }
    if (plan.funnel) return void ctx.out(ctx.t.funnel(plan.current)) ?? null
  }
  if (guide && !net.https) await guideHttps(ctx)
  const address = phoneAddress(net.dns, plan.current)
  ctx.out(ctx.t.serveOn(address))
  if (guide && !net.phones) await guidePhone(ctx)
  return address
}

async function serveOff(ctx) {
  const plan = servePlan((await ctx.deps.serveConfig()) ?? {}, ctx.port)
  if (plan.current === null) {
    ctx.out(ctx.t.serveNone)
    return true
  }
  const args = serveOffArgs(plan.current)
  if (!(await confirm(ctx, ctx.t.serveOffAsk(`tailscale ${args.join(' ')}`)))) return false
  await ctx.deps.runTailscale(args, { timeout: 30_000 })
  ctx.out(ctx.t.serveOffDone)
  return true
}

async function serve(ctx) {
  const what = ctx.rest[1] ?? 'status'
  if (what === 'on') return (await serveOn(ctx)) ? 0 : 1
  if (what === 'off') return (await serveOff(ctx)) ? 0 : 1
  const { problems, address } = await network(ctx)
  for (const line of problems) ctx.out(line)
  if (address) ctx.out(ctx.t.serveOn(address))
  return problems.length ? 1 : 0
}

const autoPlan = (ctx) => autostartPlan({ home: ctx.home, cli: join(HERE, 'cli.mjs'), port: ctx.port, state: ctx.customState ? ctx.dir : null, dir: ctx.dir, ...ctx.deps.autostart })

// Whether the hooks of a port in the settings file keep their data in this data folder.
const hooksName = (ctx, settings, port) => isSettingsObject(settings) && portFolders(settings, port, ctx.home).some((dir) => samePath(dir, ctx.dir))
const isSettingsObject = (settings) => Boolean(settings) && typeof settings === 'object' && !Array.isArray(settings)
// The other data folders the hooks of this port keep their data in: a bridge of this folder on the
// port takes it from them.
const otherFolders = (ctx, settings) => (isSettingsObject(settings) ? portFolders(settings, ctx.port, ctx.home).filter((dir) => !samePath(dir, ctx.dir)) : [])
// With none of this folder's hooks on this port, the other ports that have them (set up before with
// another --port): a bridge of this folder on this port gets nothing from them (review 16).
const awayPorts = (ctx, settings) => (isSettingsObject(settings) && !hooksName(ctx, settings, ctx.port)
  ? hookPorts(settings).filter((port) => port !== ctx.port && hooksName(ctx, settings, port))
  : [])

// setup: asked by setup, which may have left the hooks out.
async function autostartOn(ctx, { setup = false } = {}) {
  const plan = autoPlan(ctx)
  const state = autostartState(plan)
  if (state === 'on') return void ctx.out(ctx.t.autoOn(plan.file)) ?? true
  if (state === 'unreadable') return void ctx.out(ctx.t.autoUnreadable(plan.file, autostartUnreadable(plan))) ?? false
  if (state === 'other') return void ctx.out(ctx.t.autoOther(plan.file)) ?? false
  // This data folder on another port (set up before with another --port): a data folder is one
  // bridge, so the file is this install's, and may move to this port (review 15: setup left it
  // starting the folder on the port it had given up).
  const target = state === 'another' ? autostartTarget(plan) : null
  if (state === 'another' && (!target || !samePath(target.dir, ctx.dir))) {
    ctx.out(ctx.t.autoAnother(plan.file))
    anotherHere(ctx, target)
    return false
  }
  // Only to a port whose hooks keep their data here. With the hooks declined, setup moved the file
  // off the port of this folder's hooks to one with none, or wrote one there (review 16): setup
  // leaves it. Asked by the user (autostart on), the file is written, but the reason against it is
  // said first and a no is the default: the port's hooks keep their data in another folder (a
  // bridge of this one takes the port from them at sign-in), or this folder's are on another port.
  const settings = claudeSettings(ctx)
  const here = hooksName(ctx, settings, ctx.port)
  const theirs = otherFolders(ctx, settings)
  const away = awayPorts(ctx, settings)
  if (setup && target && !here) return void ctx.out(ctx.t.autoMoveKept(plan.file, target.port, hooksName(ctx, settings, target.port))) ?? false
  if (setup && away.length) return void ctx.out(ctx.t.autoAway(away)) ?? false
  const there = target && away.includes(target.port) // the hooks are on the port the file leaves
  if (theirs.length) ctx.out(ctx.t.autoWarnTheirs(ctx.port, theirs))
  if (away.length && !there) ctx.out(ctx.t.autoWarnAway(away))
  const warned = theirs.length > 0 || away.length > 0
  const question = !target ? (warned ? ctx.t.autoAskAnyway(plan.file) : ctx.t.autoAsk(plan.file))
    : there ? ctx.t.autoMoveAskHooks(plan.file, target.port) : warned ? ctx.t.autoMoveAskAnyway(plan.file, target.port) : ctx.t.autoMoveAsk(plan.file, target.port)
  if (!(await confirm(ctx, question, !warned))) return false
  const moved = target?.port ?? null // the port the file started this data folder on, when it moves
  writeAutostart(plan)
  // A file that was there and now starts this port is no new file (review 16).
  ctx.out(moved === null ? ctx.t.autoWrote(plan.file) : ctx.t.autoMoved(plan.file, moved, ctx.port))
  if (plan.enable.length) {
    ctx.out(ctx.t.autoRun)
    for (const [command, args] of plan.enable) ctx.out(`  ${commandLine(command, args, plan.platform)}`)
    if (plan.firstMayFail) ctx.out(ctx.t.autoFirstMayFail)
    ctx.out(ctx.t.autoUntried)
  }
  return true
}

// The autostart file of another install that starts this port (with another data folder): its
// folder, and the command that turns the file off. Only that install's own command takes the file
// out, and that folder may be gone (deleted by hand, on a drive not attached) while the file takes
// the port at every sign-in (review 15 tests, review 16). Said as "if no longer used": a folder not
// there yet is also an install whose bridge has not started yet. The stronger words for a folder
// that cannot be reached at all. listed: in the status list, where no line above names the file.
function anotherHere(ctx, target, listed = false) {
  if (!target || target.port !== ctx.port || samePath(target.dir, ctx.dir)) return
  const command = `${commandName(ctx, [target.dir])} autostart off --port ${target.port} --state ${quoted(target.dir)}`
  ctx.out(`${listed ? '  ' : ''}${reach(target.dir).above ? ctx.t.autoAnotherHere(target.dir, command, listed) : ctx.t.autoAnotherAway(target.dir, command, listed)}`)
}

// One file per system: one another install wrote (another port or data folder) is that one's.
// folders: the data folders of the hooks uninstall has just taken out of this port (it takes out
// every hook of the port, whatever folder it names): a file that starts this port with one of
// them is that install's, which is gone, and goes too. false when a file that may start this
// install stays: it could not be removed, or not be read.
function autostartOff(ctx, { folders = [] } = {}) {
  const plan = autoPlan(ctx)
  const state = autostartState(plan)
  if (state === 'unreadable') return void ctx.out(ctx.t.autoUnreadable(plan.file, autostartUnreadable(plan))) ?? false
  const target = state === 'another' ? autostartTarget(plan) : null
  const also = Boolean(target && target.port === ctx.port && folders.some((dir) => samePath(dir, target.dir)))
  if (state === 'another' && !also) {
    ctx.out(ctx.t.autoAnotherKept(plan.file))
    anotherHere(ctx, target)
    return true
  }
  if (plan.disable.length && (state === 'on' || also)) {
    ctx.out(ctx.t.autoRun)
    for (const [command, args] of plan.disable) ctx.out(`  ${commandLine(command, args, plan.platform)}`)
  }
  let removed
  try {
    removed = removeAutostart(plan, { also })
  } catch (error) {
    return void ctx.out(ctx.t.autoRemoveFailed(plan.file, error?.code ?? String(error?.message ?? error))) ?? false
  }
  ctx.out(removed ? ctx.t.autoRemoved : ctx.t.autoOff)
  return true
}
// A command to show: each argument as a shell reads it back.
const commandLine = (command, args, platform) => [command, ...args.map((arg) => bareOrQuoted(arg, platform))].join(' ')

// The autostart file that stays and still starts a bridge on the data folder, or runs the
// program copy kept in it: --purge keeps the folder while it is there. With the command that
// turns it off (its port and folder); none for this install's own file, which autostart off could
// not remove, or for a file that could not be read (it may be ours).
function autostartUsing(ctx) {
  const plan = autoPlan(ctx)
  const state = autostartState(plan)
  if (state === 'unreadable') return { file: plan.file, command: null }
  if (state !== 'another' && state !== 'on') return null
  const target = autostartTarget(plan)
  if (!target || !(samePath(target.dir, ctx.dir) || namesFolder(target.cli, ctx.dir))) return null
  if (state === 'on') return { file: plan.file, command: null }
  // The port always: a command without it takes SESSION_PAGER_PORT when that is set.
  return { file: plan.file, command: `${commandName(ctx, [target.dir])} autostart off --port ${target.port}${samePath(target.dir, stateDir()) ? '' : ` --state ${quoted(target.dir)}`}` }
}

async function autostart(ctx) {
  const what = ctx.rest[1] ?? 'status'
  if (what === 'on') return (await autostartOn(ctx)) ? 0 : 1
  if (what === 'off') return autostartOff(ctx) ? 0 : 1
  const plan = autoPlan(ctx)
  const state = autostartState(plan)
  ctx.out(state === 'on' ? ctx.t.autoOn(plan.file) : state === 'unreadable' ? ctx.t.autoUnreadable(plan.file, autostartUnreadable(plan)) : state === 'other' ? ctx.t.autoOther(plan.file) : state === 'another' ? ctx.t.autoAnother(plan.file) : ctx.t.autoOff)
  // The folder another install's file starts on this port, and how to turn it off (review 16).
  if (state === 'another') anotherHere(ctx, autostartTarget(plan))
  return state === 'unreadable' ? 1 : 0
}

function claudeSettings(ctx) {
  try {
    return parseSettings(readFileSync(ctx.file, 'utf8'))
  } catch {
    return null
  }
}

// Files our hooks in the settings point to that are no longer there.
function brokenHookPaths(settings) {
  const missing = new Set()
  for (const groups of Object.values(settings?.hooks ?? {})) {
    for (const group of Array.isArray(groups) ? groups : []) {
      for (const hook of group?.hooks ?? []) {
        const script = hook?.args?.[0]
        if (typeof script !== 'string' || !/[\\/](event-hook|permission-hook|stop-hook|session-rule|guard-hook)\.mjs$/.test(script)) continue
        for (const path of [hook.command, script]) if (typeof path === 'string' && !existsSync(path)) missing.add(path)
      }
    }
  }
  return [...missing]
}

// Prints what is installed and running, then what to fix. Returns 1 when something needs fixing.
async function status(ctx) {
  const fix = []
  ctx.out(ctx.t.title(VERSION))
  if (Number(process.versions.node.split('.')[0]) < MIN_NODE) fix.push(ctx.t.oldNode(process.versions.node))
  const bridge = await bridgeStatus(ctx)
  ctx.out(bridge ? ctx.t.stBridge(bridge.version, ctx.port) : ctx.t.stBridgeOff)
  if (!bridge) fix.push(notRunning(ctx))
  ctx.out(ctx.t.stState(bridge?.state ?? ctx.dir))

  const settings = claudeSettings(ctx)
  const now = installed(settings ?? {}, ctx.port)
  if (!settings || now.hooks === 0) {
    ctx.out(ctx.t.stHooksNone(ctx.file))
    fix.push(ctx.t.hooksSkipped)
  } else {
    const extra = [now.statusLine ? ctx.t.stStatusLine : '', now.approval ? ctx.t.stApproval : '', now.answer && now.rule && now.guard ? ctx.t.stAnswer : ''].filter(Boolean)
    ctx.out(ctx.t.stHooks(now.hooks, now.of, extra.length ? ` + ${extra.join(', ')}` : ''))
    if (now.answer && !now.guard) fix.push(ctx.t.guardMissing)
    if (now.answer && !now.reopen) fix.push(ctx.t.reopenMissing)
    for (const path of brokenHookPaths(settings)) fix.push(ctx.t.hookBroken(path))
  }

  const { net, problems, address } = await network(ctx)
  if (net.running && net.dns) ctx.out(ctx.t.tsReady(net.dns))
  if (address) ctx.out(ctx.t.serveOn(address))
  fix.push(...problems)
  if (net.running) {
    ctx.out(ctx.t.phones(net.phones, net.phonesOnline))
    if (!net.phones) fix.push(ctx.t.phones(0, 0))
  }
  if (bridge) {
    ctx.out(ctx.t.stDevices(bridge.devices.length))
    ctx.out(ctx.t.stGlasses(bridge.glassesSeenMsAgo === null ? ctx.t.glassesNever : ctx.t.glassesSeen(Math.round(bridge.glassesSeenMsAgo / 1000))))
  }
  const autoFile = autoPlan(ctx)
  const auto = autostartState(autoFile)
  ctx.out(ctx.t.stAuto(auto === 'on' ? ctx.t.on : auto === 'another' ? ctx.t.autoAnotherShort : auto === 'unreadable' ? ctx.t.autoUnreadShort : ctx.t.off))
  if (auto === 'another') anotherHere(ctx, autostartTarget(autoFile), true)
  // The running bridge knows its own environment; without one, what the data folder holds.
  const usage = bridge?.usage ?? usageState(ctx.dir)
  ctx.out(ctx.t.stUsage(usage.on ? ctx.t.on : ctx.t.usageOff(usageWhy(ctx, usage))))
  if (usage.reason === 'model') ctx.out(`  ${ctx.t.usageModel}`)

  ctx.out('')
  if (!fix.length) ctx.out(ctx.t.allGood)
  else {
    ctx.out(ctx.t.toFix)
    for (const line of fix) ctx.out(`  - ${line}`)
  }
  return fix.length ? 1 : 0
}

// Why the usage check is off, in words.
function usageWhy(ctx, usage) {
  const why = ctx.t.usageWhy[usage.reason] ?? ctx.t.usageWhy.unknown
  return typeof why === 'function' ? why(usage.detail ?? '') : why
}

// The plan usage check (bridge/usage.mjs). The bridge reads the data folder before every run,
// so a change here counts at once, without a restart.
async function usage(ctx) {
  const what = ctx.rest[1] ?? 'status'
  if (what === 'on') {
    clearUsageOff(ctx.dir)
    ctx.out(ctx.t.usageOnDone)
    const name = usageSkipReason()
    if (name) ctx.out(ctx.t.usageOnEnv(name))
    return 0
  }
  if (what === 'off') {
    writeUsageOff(ctx.dir, { reason: 'user' })
    ctx.out(ctx.t.usageOffDone)
    return 0
  }
  const state = (await bridgeStatus(ctx))?.usage ?? usageState(ctx.dir)
  ctx.out(ctx.t.stUsage(state.on ? ctx.t.on : ctx.t.usageOff(usageWhy(ctx, state))))
  if (state.reason === 'model') ctx.out(ctx.t.usageModel)
  return 0
}

// Settings a copy installed under the earlier name (Agent Pager, until 2026-12-07) kept in its home
// folder: language and quick phrases, glasses approval turned off, the usage check turned off.
// setup carries them into this data folder once, before the bridge first starts. The pairing
// (key, local token, devices) stays behind: the phone pairs again with the new app.
export const EARLIER_HOME = '.agent-pager'
export const CARRIED = ['settings.json', 'approval.json', 'usage-off.json']
export function carryEarlier(dir, home = homedir()) {
  const from = join(home, EARLIER_HOME)
  if (resolve(from) === resolve(dir)) return []
  const carried = []
  for (const name of CARRIED) {
    if (existsSync(join(dir, name)) || !existsSync(join(from, name))) continue
    mkdirSync(dir, { recursive: true })
    copyFileSync(join(from, name), join(dir, name))
    carried.push(name)
  }
  return carried
}

// Copies the runtime files into <home>/.session-pager/app and writes the starter of this system:
// session-pager.cmd on Windows, the sh starter elsewhere. On Windows a file with no extension
// beside the .cmd may be what PowerShell picks for `session-pager`, and it then runs nothing; an
// sh starter an earlier version left there is removed when it is still ours.
export function installCopy(home, from = HERE, platform = process.platform) {
  const root = join(home, '.session-pager')
  const target = join(root, 'app', 'bridge')
  mkdirSync(target, { recursive: true })
  for (const name of RUNTIME) copyFileSync(join(from, name), join(target, name))
  writeFileSync(join(root, 'app', 'package.json'), `${JSON.stringify(packageJson(VERSION), null, 2)}\n`)
  const sh = join(root, 'session-pager')
  if (platform === 'win32') {
    writeFileSync(join(root, 'session-pager.cmd'), LAUNCHER_CMD)
    try {
      if (readFileSync(sh, 'utf8') === LAUNCHER_SH) removeFile(sh)
    } catch {}
  } else {
    writeFileSync(sh, LAUNCHER_SH)
    try {
      chmodSync(sh, 0o755)
    } catch {}
  }
  try {
    chmodSync(join(target, 'cli.mjs'), 0o755)
  } catch {}
  return join(root, 'app')
}

const hookArgs = (ctx, ...args) => [...args, '--port', String(ctx.port), '--file', ctx.file, '--state', ctx.dir]
const indent = (ctx) => (line = '') => ctx.out(`  ${line}`)

async function setup(ctx) {
  const STEPS = 5
  ctx.out(ctx.t.title(VERSION))
  if (Number(process.versions.node.split('.')[0]) < MIN_NODE) ctx.out(ctx.t.oldNode(process.versions.node))

  // 1. Where the program lives. The hooks hold absolute paths, so it must stay put.
  ctx.out(ctx.t.step(1, STEPS, ctx.t.sFolder))
  const app = join(ctx.home, '.session-pager', 'app')
  const here = resolve(HERE)
  if (here !== resolve(join(app, 'bridge')) && workspaceRoot() === null && !ctx.flags.has('in-place')) {
    if (await confirm(ctx, ctx.t.copyAsk(app))) {
      installCopy(ctx.home)
      ctx.out(ctx.t.copied(app))
      // Go on from the copy, so every path that gets written points there.
      return ctx.deps.handOver(join(app, 'bridge', 'cli.mjs'), ctx.argv)
    }
    if (NPX.test(HERE)) {
      ctx.out(ctx.t.copyNpx)
      return 1
    }
    ctx.out(ctx.t.copyKept)
  } else ctx.out(ctx.t.inPlace(dirname(here)))

  const carried = carryEarlier(ctx.dir, ctx.home)
  if (carried.length) ctx.out(ctx.t.carried(join(ctx.home, EARLIER_HOME), carried))

  // 2. Claude Code hooks.
  let hooksFailed = false
  let hooksIn = false // this folder's hooks went in (not declined, not failed)
  let taken = false // the port is the running bridge of another data folder whose hooks are there
  ctx.out(ctx.t.step(2, STEPS, ctx.t.sHooks))
  ctx.out(ctx.t.hooksFile(ctx.file))
  ctx.out(ctx.t.hooksBase)
  ctx.out(ctx.t.hooksAnswer)
  if (await confirm(ctx, ctx.t.hooksAskBase)) {
    // ② lets the glasses run things on this PC: what that means comes first, and only a "y" says yes.
    for (const line of ctx.t.hooksRisk) ctx.out(line)
    const more = await confirm(ctx, ctx.t.hooksAskAnswer, false)
    // An install that stops (a record or the settings file that cannot be written) says why above;
    // setup goes on with the rest, and says at the end that the hooks are not in.
    let code = 1
    try {
      code = await hooks(hookArgs(ctx, 'install', ...(more ? ['--approval', '--answer'] : [])), indent(ctx), { home: ctx.home })
    } catch (error) {
      ctx.out(`  ${error?.message ?? error}`)
    }
    if (code !== 0) {
      hooksFailed = true
      taken = code === PORT_TAKEN
      ctx.out(ctx.t.hooksFailed)
    } else hooksIn = true
  } else ctx.out(ctx.t.hooksSkipped)

  // 3. Tailscale Serve: the only way in from the phone.
  ctx.out(ctx.t.step(3, STEPS, ctx.t.sTailscale))
  const address = await serveOn(ctx, { guide: ctx.io.tty })

  // 4. Start with the PC. Not when the hooks did not go in: a file that starts this folder on a
  // port whose hooks name another one takes the port from that one at the next sign-in (review 15).
  // Nor when the port is another data folder's running bridge, the hooks declined or not (review 15
  // tests: declined hooks still wrote the file). Nor, with this folder's hooks not in, on a port
  // whose hooks keep their data in another folder, whether that bridge runs now or not (review 16:
  // declined hooks wrote the file while that bridge was off, or after it stopped during setup).
  // Nor, with none of this folder's hooks on this port, while they are on another (autostartOn).
  ctx.out(ctx.t.step(4, STEPS, ctx.t.sAuto))
  const settings = hooksIn ? null : claudeSettings(ctx)
  const theirs = otherFolders(ctx, settings)
  const away = awayPorts(ctx, settings)
  if (!taken && !(await bridgeStatus(ctx)) && ctx.denied) taken = true
  let autoSet = false // the autostart file starts this folder on this port
  if (taken) ctx.out(ctx.t.autoTaken(ctx.port))
  else if (theirs.length) ctx.out(ctx.t.autoElsewhere(ctx.port, theirs))
  else if (hooksFailed) ctx.out(ctx.t.autoSkipped)
  else autoSet = await autostartOn(ctx, { setup: true })

  // 5. Run it and show the first code. Not on a port that is another data folder's running bridge,
  // nor (this folder's hooks not in) on one whose hooks keep their data in another folder: started
  // now, it would take the port from them at once. Nor (review 16), with none of this folder's hooks
  // on this port, while they are on another: they would reach nothing here, and a second bridge of
  // the folder writes a new local token, so its own bridge on that port is no longer known as its
  // own. Nor while this folder's bridge runs on another port (ownElsewhere). The last line names
  // every step left out.
  ctx.out(ctx.t.step(5, STEPS, ctx.t.sPair))
  const left = () => (hooksIn ? (autoSet ? ctx.t.doneExceptStart : ctx.t.doneExceptPort) : autoSet ? ctx.t.doneExceptHooksStart : ctx.t.doneExceptAll)
  if (taken || theirs.length || away.length) {
    ctx.out(taken ? ctx.t.otherState(ctx.port) : theirs.length ? ctx.t.portElsewhere(ctx.port, theirs) : ctx.t.portAway(away))
    ctx.out(left())
    return 1
  }
  let running = await bridgeStatus(ctx)
  let restarting = false // an older copy was stopped for the new one
  if (running && running.version !== VERSION) {
    await stop(ctx, { restart: true }) // an older copy is running: the new files take over
    running = null
    restarting = true
  }
  // Not started again after all: stopped as `session-pager stop` leaves it (bridge/revive.mjs).
  const leftOff = async () => {
    if (restarting && !(await bridgeStatus(ctx))) markStopped(ctx.dir, true)
  }
  const elsewhere = running ? null : await ownElsewhere(ctx)
  if (elsewhere !== null) {
    await leftOff()
    for (const line of ownElsewhereNote(ctx, elsewhere)) ctx.out(line)
    ctx.out(left())
    return 1
  }
  if (!running && (await confirm(ctx, ctx.t.startAsk))) await start({ ...ctx, flags: new Set([...ctx.flags, 'background']) })
  await leftOff()
  if (address && (await bridgeStatus(ctx))) await pair(ctx)
  ctx.out(hooksFailed ? ctx.t.doneExceptHooks : ctx.t.done)
  ctx.out(address ? ctx.t.doneNext : ctx.t.guideLater)
  ctx.out(ctx.t.command(`${commandName(ctx, [ctx.dir])} pair${portState(ctx)}`))
  return hooksFailed ? 1 : 0
}

// What a data folder holds that Session Pager did not put there. --purge deletes the folder only
// when this is empty: --state (or SESSION_PAGER_STATE) may name a folder with other things in it,
// a home folder included. The program copy and its starters belong to the default folder only.
// --purge of a data folder that is a link deletes the link only: the folder it leads to is named
// with the command that deletes it. A link to the top folder of a drive: that is never deleted
// (notOurs), so no command for it.
export function purgeLinkNote(ctx, link) {
  if (dirname(resolve(link)) === resolve(link)) return ctx.t.unPurgeLinkRoot(ctx.dir, link)
  return ctx.t.unPurgeLink(ctx.dir, link, `${commandName(ctx, [link])} uninstall --purge --port ${ctx.port} --state ${quoted(link)}`)
}

// Inside the backup folder, only the copies of the Claude Code settings the hooks step makes
// (install.mjs, backup) are ours: a folder of that name another program keeps holds more (review
// 16: its files went with a purge).
const BACKUP_NAME = /^settings-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/
export function notOurs(dir, home = homedir()) {
  const ours = new Set([...STATE_FILES, ...STATE_FILES.map((name) => `${name}.tmp`), ...STATE_FOLDERS, 'trial-settings.json'])
  if (sameFolder(dir, join(home, '.session-pager'))) for (const name of ['app', 'session-pager', 'session-pager.cmd']) ours.add(name)
  if (sameFolder(dir, home) || resolve(dir) === dirname(resolve(dir))) return ['*']
  try {
    const names = readdirSync(dir)
    const backups = names.includes('backup') ? listing(join(dir, 'backup')).filter((name) => !BACKUP_NAME.test(name)).map((name) => join('backup', name)) : []
    const voice = names.includes('voice') ? strangersInVoice(listing(join(dir, 'voice'))).map((name) => join('voice', name)) : []
    return [...names.filter((name) => !ours.has(name)), ...backups, ...voice]
  } catch {
    return []
  }
}
// The names in a folder; none when it cannot be read.
function listing(dir) {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}
// What only Session Pager writes into a data folder: the pairing, the paired phones, its records
// and logs. settings.json, state.json and a backup folder are names other programs use too.
const SESSION_PAGER_ONLY = ['key', 'local-token', 'devices.json', 'claude-dir.json', 'statusline-original.json', 'approval.json', 'usage-off.json',
  'codex-sends.json', 'bridge.log', 'bridge.log.1', 'audit.log', 'audit.log.1', 'usage-cwd']

// A data folder this run made (it was not there) goes again, with the empty folders above it that
// the run made with it, up to the part that was there (reach). What cannot go stays.
function takeOutMade(ctx, above) {
  try {
    removeTree(ctx.dir)
    for (let path = dirname(resolve(ctx.dir)); !samePath(path, above) && dirname(path) !== path; path = dirname(path)) rmdirSync(path)
  } catch {}
}

// The data folders the port's hooks kept their data in, each with the command that deletes it;
// only those there now.
function nameTheirs(ctx, dirs) {
  const named = []
  for (const dir of dirs) {
    if (named.some((d) => samePath(d, dir)) || !existsSync(dir)) continue
    named.push(dir)
    ctx.out(ctx.t.unPurgeTheirs(ctx.port, dir, `${commandName(ctx, [dir])} uninstall --purge --port ${ctx.port} --state ${quoted(dir)}`))
  }
}

// One folder, however it is written: the same path, or (both there) the same folder on disk. Not
// by letter case alone: on a disk that tells case apart, ~/.SESSION-PAGER is another folder.
function sameFolder(a, b) {
  if (resolve(a) === resolve(b)) return true
  try {
    const [x, y] = [statSync(a, { bigint: true }), statSync(b, { bigint: true })]
    return x.isDirectory() && y.isDirectory() && x.ino !== 0n && x.dev === y.dev && x.ino === y.ino
  } catch {
    return false
  }
}

// Settings files other than ctx.file that this program may have written to: every one on record
// (each Claude folder and project file install put hooks in), CLAUDE_CONFIG_DIR's and ~/.claude's.
function otherSettings(ctx) {
  const files = []
  const add = (file, recorded) => {
    if (!samePath(file, ctx.file) && !files.some((f) => samePath(f.file, file))) files.push({ file, recorded })
  }
  for (const file of recordedSettings(ctx.dir)) add(file, true)
  for (const folder of [claudeSettingsDir(ctx.dir, process.env, ctx.home), join(ctx.home, '.claude')]) add(join(folder, 'settings.json'), false)
  return files
}

// Whether a settings file still has something that uses the data folder (install.mjs, usesFolder).
// null: nothing there uses it. missing: the folder of a file on record is not there (a drive not
// attached). unreadable: the file is there but could not be read. unparsed: it is not valid JSON
// or not a settings object, and it is on record or has text of ours in it.
const OUR_TEXT = /127\.0\.0\.1:\d+\/(?:hook|permission|stop-wait|guard)\b|(?:session-pager|agent-pager|agent-watch)-session-rule|bridge[\\/]+statusline\.mjs/i
function runsFrom({ file, recorded }, ctx) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') return { unreadable: error?.code ?? String(error) }
    return !recorded || existsSync(dirname(file)) ? null : { missing: true } // no file, no hooks
  }
  let settings
  try {
    settings = parseSettings(text)
  } catch {}
  // Not valid JSON, or not a settings object (Claude Code reads neither): what is in it cannot be
  // checked.
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    return recorded || OUR_TEXT.test(text) || namesFolder(text, ctx.dir) ? { unparsed: true } : null
  }
  const use = usesFolder(settings, ctx.dir, ctx.home)
  return use.any ? use : null
}
// The commands that take out what of ours uses the data folder in a settings file, each with the
// port and the data folder of the install that wrote it (--state unless it is the folder this
// window uses without it); none when what is left is not ours.
const undoCommands = (ctx, file, { undo = [] }) => {
  const runs = []
  for (const { port, data } of undo) {
    const run = { port: port ?? ctx.port, data: data ?? ctx.dir }
    if (!runs.some((r) => r.port === run.port && samePath(r.data, run.data))) runs.push(run)
  }
  return runs.map(({ port, data }) => `${commandName(ctx, [file, data])} uninstall --file ${quoted(file)} --port ${port}${samePath(data, stateDir()) ? '' : ` --state ${quoted(data)}`}`)
}

// For the advice when the record could not be read: the files it listed are not known, so the
// command names this install's port and data folder (an install set up with others takes its own).
// The <file> the user puts in may have a sign cmd reads: the placeholder has < and >, so the line
// starts with node on Windows (review 15).
const recordCommand = (ctx) => `${commandName(ctx, [ctx.dir, '<file>'])} uninstall --file <file> --port ${ctx.port}${samePath(ctx.dir, stateDir()) ? '' : ` --state ${quoted(ctx.dir)}`}`

// How far a data folder can be reached: walks up its path to the first part that is there. above:
// that part, a folder (the data folder is there, or can be made in it). Else why not: a link there
// that leads nowhere, a file in the way, a drive that is not attached (no part is there), a part
// that may not be read (code), or one that cannot be reached now (away) (review 15: uninstall
// went on, and blamed the settings file).
export function reach(dir) {
  for (let path = resolve(dir); ; path = dirname(path)) {
    try {
      lstatSync(path)
    } catch (error) {
      const code = error?.code ?? String(error)
      if (!GONE.includes(code)) return unreached(path, code)
      // A junction written as a volume path that leads nowhere: lstat finds nothing there, and its
      // folder lists it as a link (review 15 tests).
      if (isLink(path)) return { path, nowhere: true }
      if (dirname(path) === path) return { path, drive: true }
      continue
    }
    // A link: what it leads to is not there, or is there and may not be read (named as itself:
    // review 16, a junction to a folder access was denied to was called "not there").
    if (isLink(path)) {
      const code = statCode(path)
      if (GONE.includes(code)) return { path, nowhere: true }
      if (code !== null) return unreached(linkTarget(path) ?? path, code)
    }
    try {
      return statSync(path).isDirectory() ? { above: path } : { path, file: true }
    } catch (error) {
      return unreached(path, error?.code ?? String(error))
    }
  }
}
// A part that is there but could not be looked at. Access denied (EPERM, EACCES) on this PC: that
// cause. Any other code (a share name that is not there gives UNKNOWN), or anything on a network
// share: a share or drive that cannot be reached now, named by its top when that cannot be reached
// either (review 16: "give yourself access" was the only advice for a share gone for good).
export function unreached(path, code, look = statCode) {
  const root = parse(path).root
  const share = /^[\\/]{2}[^\\/?.]/.test(root)
  if (!share && DENIED.includes(code)) return { path, code }
  return { path: root && root !== path && look(root) !== null ? root : path, away: true, code }
}

async function uninstall(ctx) {
  if (!(await confirm(ctx, ctx.t.unAsk, false))) {
    ctx.out(ctx.t.cancelled)
    return 0
  }
  // A data folder given as a link that leads nowhere (its drive is not attached, or what it led to
  // was deleted): nothing of it can be read or kept, so nothing changes (review 14: the advice
  // named the link itself, and a second run said the same).
  if (leadsNowhere(ctx.dir)) {
    ctx.out(ctx.t.unNowhere(ctx.dir, linkTarget(ctx.dir)))
    return 1
  }
  // Nor when it or what is above it cannot be reached: its backup and records could not be made.
  // (A link to a folder that is there but may not be read is named with that cause here.)
  const where = reach(ctx.dir)
  if (!where.above) {
    ctx.out(where.nowhere ? ctx.t.unNowhereAbove(ctx.dir, where.path, linkTarget(where.path)) : where.drive ? ctx.t.unNoDrive(ctx.dir, where.path) : where.file ? ctx.t.unInTheWay(ctx.dir, where.path) : where.away ? ctx.t.unAway(ctx.dir, where.path, where.code) : ctx.t.unNoAccess(ctx.dir, where.path, where.code))
    return 1
  }
  // A data folder that was not there: the hooks step makes it only for the backup of a change.
  const wasThere = existsSync(ctx.dir) || isLink(ctx.dir)
  // What a folder that was there held before this run (its backup folder too): what this run adds
  // can be told from it.
  const held = wasThere && !isLink(ctx.dir) ? { top: listing(ctx.dir), backup: listing(join(ctx.dir, 'backup')) } : null
  const others = otherSettings(ctx) // before the record of the folder may go
  // The data folders of this port's hooks, before uninstall takes them out (autostartOff).
  const before = existsSync(ctx.file) ? claudeSettings(ctx) : null
  const folders = [ctx.dir, ...(isSettingsObject(before) ? portFolders(before, ctx.port, ctx.home) : [])]
  let unchecked = false
  let unread = false // the settings file is there, but could not be read as settings: its hooks stay
  let failed = false // it was read, but its hooks could not be taken out (the hooks step says why)
  if (existsSync(ctx.file)) {
    let code = 1
    try {
      code = await hooks(hookArgs(ctx, 'uninstall'), indent(ctx), { home: ctx.home })
    } catch (error) {
      // A write that failed (a settings file that is read-only or held by another program, a data
      // folder that refuses its backup folder) is a failure like the others: said, and the rest of
      // uninstall goes on (review 16: the run ended on the bare error, before autostart and the
      // bridge, and left the folder it had made for the backup).
      ctx.out(`  ${error?.message ?? error}`)
    }
    const now = claudeSettings(ctx)
    unread = !isSettingsObject(now)
    failed = code !== 0 && !unread
    // A data folder that was not there holds only the backup of a change that did not happen: it
    // goes again, so that the next run still finds it not there.
    if (failed && !wasThere && existsSync(ctx.dir) && !notOurs(ctx.dir, ctx.home).length) takeOutMade(ctx, where.above)
  }
  else if (existsSync(dirname(ctx.file))) {
    // A folder without settings: no hooks in it. Off this folder's record, and off the record of
    // the folder that holds the program copy (install.mjs puts it there too).
    forgetClaudeDir(ctx.dir, ctx.file)
    const programHome = join(ctx.home, '.session-pager')
    if (!samePath(programHome, ctx.dir)) forgetSettingsFile(programHome, ctx.file)
  }
  else {
    // A file on record whose folder is not there now (a drive not attached): the record stays.
    unchecked = recordedSettings(ctx.dir).some((file) => samePath(file, ctx.file))
    if (unchecked) ctx.out(ctx.t.unNoFolder(dirname(ctx.file)))
  }
  // Hooks still there that use the data folder (another port of this copy) run the program copy
  // or read its data, and need the record: --purge keeps both until they are gone. (Hooks that could
  // not be taken out stop the purge before this is looked at.)
  const left = existsSync(ctx.file) && !unread ? usesFolder(claudeSettings(ctx), ctx.dir, ctx.home) : { any: false, ports: [], undo: [] }
  // The list of the settings files to check, when it could not be read (it is left as it is).
  const record = unreadableRecord(ctx.dir)
  // Another settings file that still uses the data folder, or that could not be checked (--file
  // or CLAUDE_CONFIG_DIR named a different one this time, or setup went into several).
  // A file that still uses it is named first (with the commands that take it out); one that
  // could not be checked next; a folder that is not there last, since only that answer says to
  // delete the data folder by hand.
  const found = ctx.flags.has('purge') ? others.map((other) => [other.file, runsFrom(other, ctx)]).filter(([, use]) => use) : []
  const elsewhere = found.find(([, use]) => use.any) ?? found.find(([, use]) => use.unreadable || use.unparsed) ?? null
  // Every folder not there now (this file's, and each one on record): deleting by hand is the
  // answer only when every one of them is gone for good.
  const away = []
  for (const folder of [...(ctx.flags.has('purge') && unchecked ? [dirname(ctx.file)] : []), ...found.filter(([, use]) => use.missing).map(([file]) => dirname(file))]) {
    if (!away.some((f) => samePath(f, folder))) away.push(folder)
  }
  if (unread && !ctx.flags.has('purge')) ctx.out(ctx.t.unUnread(ctx.file))
  if (failed && !ctx.flags.has('purge')) ctx.out(ctx.t.unHooksFailed(ctx.file))
  const autoFailed = !autostartOff(ctx, { folders })
  const kept = ctx.flags.has('purge') ? autostartUsing(ctx) : null
  // A data folder given as a link: deleting would take out the link only.
  const link = ctx.flags.has('purge') && isLink(ctx.dir) ? realFolder(ctx.dir) : null
  let purgeFailed = false
  const net = await ctx.deps.tailnet()
  if (net.installed && net.running) await serveOff(ctx)
  if (await bridgeStatus(ctx)) await stop(ctx)
  // A phrase the bridge could not take back out of the Codex app's queue: what is written down about
  // it is all that can still take it back, so the data folder stays.
  const waiting = codexLeft(ctx.dir)
  if (waiting) ctx.out(ctx.t.unCodexLeft(waiting, ctx.dir, { start: `${commandName(ctx, [ctx.dir])} start${portState(ctx)}`, again: `${commandName(ctx, ctx.values.file ? [ctx.dir, ctx.file] : [ctx.dir])} uninstall${ctx.flags.has('purge') ? ' --purge' : ''}${ctx.values.file ? ` --file ${quoted(ctx.file)}` : ''}${portState(ctx)}` }))
  if (ctx.flags.has('purge') && unread) ctx.out(ctx.t.unPurgeUnread(ctx.dir, ctx.file))
  else if (ctx.flags.has('purge') && failed) ctx.out(ctx.t.unPurgeHooksFailed(ctx.dir, ctx.file))
  else if (ctx.flags.has('purge') && left.ports.length) ctx.out(ctx.t.unPurgeHooksLeft(ctx.dir, ctx.file, left.ports, undoCommands(ctx, ctx.file, left)))
  else if (ctx.flags.has('purge') && left.any) ctx.out(ctx.t.unPurgeElsewhere(ctx.dir, ctx.file, undoCommands(ctx, ctx.file, left)))
  else if (kept) ctx.out(kept.command ? ctx.t.unPurgeAutostart(ctx.dir, kept.file, kept.command) : ctx.t.unPurgeAutostartLeft(ctx.dir, kept.file))
  else if (ctx.flags.has('purge') && record) ctx.out(ctx.t.unPurgeRecord(ctx.dir, record, recordCommand(ctx)))
  else if (elsewhere?.[1].unreadable) ctx.out(ctx.t.unPurgeUnreadable(ctx.dir, elsewhere[0], elsewhere[1].unreadable))
  else if (elsewhere?.[1].unparsed) ctx.out(ctx.t.unPurgeUnparsed(ctx.dir, elsewhere[0]))
  else if (elsewhere) ctx.out(ctx.t.unPurgeElsewhere(ctx.dir, elsewhere[0], undoCommands(ctx, elsewhere[0], elsewhere[1])))
  else if (away.length) ctx.out(ctx.t.unPurgeUnchecked(ctx.dir, away))
  else if (link) ctx.out(purgeLinkNote(ctx, link))
  // Nothing there to delete: said so, not "Deleted". A data folder that was not there before this
  // run holds nothing of the user's: what the hooks step made in it for its backup goes again, with
  // the empty folders above it, and the folders the port's hooks did use are named (review 15
  // tests: a mistyped --state was asked about as the stored data and reported as deleted, while
  // the real folder kept the paired phones).
  else if (ctx.flags.has('purge') && !wasThere) {
    const made = existsSync(ctx.dir)
    const strangers = made ? notOurs(ctx.dir, ctx.home) : []
    if (strangers.length) ctx.out(ctx.t.unPurgeKept(ctx.dir, `${strangers.slice(0, 5).join(', ')}${strangers.length > 5 ? ', …' : ''}`))
    else {
      if (made) takeOutMade(ctx, where.above)
      purgeFailed = existsSync(ctx.dir)
      ctx.out(purgeFailed ? ctx.t.unPurgeFailed(ctx.dir, 'still there') : ctx.t.unPurgeNothing(ctx.dir))
      if (made && !purgeFailed) ctx.out(ctx.t.unPurgeMadeGone)
    }
    // This run's folder is among them only when the hooks named it and it could not be deleted
    // just now: it is there now, so the command named for it deletes it.
    nameTheirs(ctx, folders.slice(1))
  }
  // A folder that was there, held none of the files only Session Pager makes, and is not the folder
  // the port's hooks kept their data in: --state named another folder (a typo that hit a folder
  // of something else). Only what this run put in it for its backup goes; the folders the hooks did
  // use are named (review 16: such a folder was deleted as the stored data, another program's files
  // with it, and the real data folder went unnamed).
  else if (ctx.flags.has('purge') && held && folders.length > 1 && !folders.slice(1).some((dir) => samePath(dir, ctx.dir)) && !held.top.some((name) => SESSION_PAGER_ONLY.includes(name))) {
    // The hooks' folders are named below only when they are there: when none is, the line names
    // them itself (review 16: "(below)" with no folder below).
    const theirs = folders.slice(1).filter((dir, i, all) => all.findIndex((other) => samePath(other, dir)) === i)
    ctx.out(ctx.t.unPurgeNotOurs(ctx.dir, theirs.some((dir) => existsSync(dir)) ? [] : theirs))
    // Only the copy the hooks step wrote goes (a new name of its pattern in the backup folder), and
    // that folder when this run made it and nothing else is in it then. Anything else new is the
    // other program's: it may write into its own folder while this run goes on (review 16: its
    // half-written save and its new files went with the backup).
    const backups = join(ctx.dir, 'backup')
    const added = listing(backups).filter((name) => BACKUP_NAME.test(name) && !held.backup.includes(name)).map((name) => join(backups, name))
    for (const path of added) {
      try {
        removeFile(path)
      } catch {}
    }
    const madeFolder = added.length > 0 && !held.top.includes('backup') && !listing(backups).length
    if (madeFolder) {
      try {
        rmdirSync(backups)
      } catch {}
    }
    const left = [...added, ...(madeFolder ? [backups] : [])].filter((path) => existsSync(path))
    if (left.length) {
      purgeFailed = true
      ctx.out(ctx.t.unPurgeFailed(left.join(', '), 'still there'))
    } else if (added.length) ctx.out(ctx.t.unPurgeBackupGone)
    nameTheirs(ctx, theirs)
  }
  else if (ctx.flags.has('purge') && !waiting) {
    // The folders the port's hooks kept their data in, when that was another one: named before the
    // question, so that a yes is given knowing where the paired phones are (review 16).
    nameTheirs(ctx, folders.slice(1).filter((dir) => !samePath(dir, ctx.dir)))
    if (await confirm(ctx, ctx.t.unPurgeAsk(ctx.dir), false)) {
      const strangers = notOurs(ctx.dir, ctx.home)
      if (strangers.length) ctx.out(ctx.t.unPurgeKept(ctx.dir, `${strangers.slice(0, 5).join(', ')}${strangers.length > 5 ? ', …' : ''}`))
      else {
        let why = null
        try {
          removeTree(ctx.dir)
        } catch (error) {
          why = error?.code ?? String(error?.message ?? error)
        }
        // Said only once it is gone (a delete that did nothing must not read as done).
        if (why === null && (existsSync(ctx.dir) || isLink(ctx.dir))) why = 'still there'
        ctx.out(why === null ? ctx.t.unPurged(ctx.dir) : ctx.t.unPurgeFailed(ctx.dir, why))
        purgeFailed = why !== null
      }
    }
  }
  ctx.out(unread || failed || unchecked || autoFailed || purgeFailed || waiting ? ctx.t.unDoneExcept : ctx.t.unDone)
  // A removal that failed is an error (hooks that could not be taken out too, review 14); a purge
  // declined for what still uses the folder is not.
  return unread || failed || autoFailed || purgeFailed ? 1 : 0
}

// The folder a link leads to, written as the disk has it; the link itself when that is not found.
function realFolder(path) {
  try {
    return realpathSync.native(path)
  } catch {
    return resolve(path)
  }
}

// Runs the copy that setup has just installed, in this same window.
function handOver(cli, argv) {
  return new Promise((ok) => {
    const child = spawn(process.execPath, [cli, ...argv], { stdio: 'inherit' })
    child.on('error', () => ok(1))
    child.on('exit', (code) => ok(code ?? 1))
  })
}

export async function main(argv, { io = terminal(), deps = {}, home = homedir() } = {}) {
  const { flags, values, rest } = parseArgs(argv)
  const dir = values.state ? resolve(values.state) : stateDir()
  const lang = isLang(values.lang) ? values.lang : existsSync(join(dir, 'settings.json')) ? createSettings(dir).get().lang : osLang()
  const ctx = {
    argv, flags, values, rest, io, home, dir, lang,
    customState: !samePath(dir, defaultStateDir()), // then the folder is written into what gets started later
    t: WORDS[lang],
    out: io.out,
    port: Number(values.port ?? process.env.SESSION_PAGER_PORT ?? DEFAULT_PORT),
    // CLAUDE_CONFIG_DIR (for the real home folder only: a test's home never reaches it), else the
    // folder setup used last time, else ~/.claude (bridge/title.mjs).
    file: resolve(values.file ?? join(claudeSettingsDir(dir, process.env, home), 'settings.json')),
    deps: {
      tailnet, serveConfig, runTailscale, handOver, autostart: {}, detach: startDetached,
      platform: process.platform, installPlan, runInstaller, openPage, openMacApp, pollMs: 2000, // setup's guide
      ...deps,
    },
  }
  // --help goes first: `setup --help` shows the help, it does not set anything up.
  const command = flags.has('help') || rest.includes('-h') ? 'help' : rest[0] ?? 'help'
  if (command === 'setup') return setup(ctx)
  if (command === 'start') return start(ctx)
  if (command === 'stop') return stop(ctx)
  if (command === 'pair') return pair(ctx)
  if (command === 'status') return (await status(ctx)) && 0
  if (command === 'doctor') return status(ctx)
  if (command === 'devices') return devices(ctx)
  if (command === 'revoke') return revoke(ctx)
  if (command === 'serve') return serve(ctx)
  if (command === 'autostart') return autostart(ctx)
  if (command === 'usage') return usage(ctx)
  if (command === 'voice') return voiceCommand({ what: rest[1], dir, lang, from: values.from ?? null, out: io.out, confirm: (question) => confirm(ctx, question), ...ctx.deps.voice })
  if (command === 'uninstall') return uninstall(ctx)
  if (command === 'hooks') return hooks(hookArgs(ctx, ...argv.slice(argv.indexOf('hooks') + 1).filter((arg, i, all) => !['--port', '--file', '--state'].includes(arg) && !['--port', '--file', '--state'].includes(all[i - 1]))), undefined, { home })
  if (command === 'version' || flags.has('version')) return void io.out(VERSION) ?? 0
  if (command !== 'help') io.out(ctx.t.unknown(command))
  io.out(ctx.t.title(VERSION))
  for (const line of ctx.t.usage) io.out(line)
  return command === 'help' ? 0 : 1
}

// Run as a program, not imported. npm puts a link to this file in its bin folder (macOS, Linux),
// and Node gives the real file here but the link in argv: both are compared by the real file.
function isProgram(path) {
  if (!path) return false
  try {
    return import.meta.url === pathToFileURL(realpathSync(path)).href
  } catch {
    return false
  }
}

if (isProgram(process.argv[1]) || import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  }, (error) => {
    console.error(error?.message ?? error)
    process.exitCode = 1
  })
}
