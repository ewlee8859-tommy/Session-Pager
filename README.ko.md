# Session Pager PC 프로그램

Session Pager는 Claude Code 세션을 Even Realities G2 안경에 보여 줍니다. 어느 세션이 일하는 중인지, 어느 세션이 나를 기다리는지, 마지막 답변과 요금제 사용량을 봅니다. 안경에서 도구 실행을 승인하고, 질문에 답하고, 턴이 끝난 세션에 짧은 말을 보낼 수 있습니다.

이 폴더는 PC 쪽 절반입니다. Claude Code가 도는 컴퓨터에서 실행되고, 내 Tailscale 망을 거쳐 내 폰하고만 통신합니다. 안경 쪽 절반은 Even 앱의 **Session Pager** 플러그인입니다.

Session Pager는 독립 프로젝트이며 Anthropic이나 Even Realities의 공식 앱이 아닙니다.

English: [README.md](README.md)

## 준비물

| | |
| --- | --- |
| 안경 | Even Realities G2와 Even 앱, Session Pager 플러그인 설치 |
| PC | Claude Code(터미널 또는 데스크톱 앱). Windows 11에서 확인했습니다. macOS와 Linux용 부분도 같은 방식으로 만들었지만 실제 기기에서는 아직 확인하지 못했습니다 |
| Node.js | 24 이상(`node --version`으로 확인). 없으면 Windows에서는 `winget install OpenJS.NodeJS.LTS`를 실행하고 터미널을 새로 여세요. 다른 컴퓨터는 [nodejs.org](https://nodejs.org)에서 받습니다 |
| Tailscale | 폰과 PC를 잇는 무료 앱. 없어도 됩니다. 아래 설정이 PC 설치, 로그인, 폰 설치까지 차례로 안내합니다. PC와 폰이 **같은 계정**이어야 합니다 |

우리에게 가입할 일도, 우리 서버도, 우리에게 낼 돈도 없습니다. 내 Tailscale 계정, 그리고 Claude Code에 쓸 내 Claude 요금제나 Anthropic Console 계정이 필요하고, 각 서비스의 약관과 요금을 따릅니다. Tailscale의 무료 Personal 요금제는 개인적·비상업적 사용용입니다.

## 설정 (5분쯤)

1. 터미널(Windows는 PowerShell)을 열고 한 줄을 실행합니다. 처음이면 `Ok to proceed?`라고 묻습니다. Enter를 누르세요.

   ```text
   Windows      npx.cmd session-pager@latest setup
   macOS/Linux  npx session-pager@latest setup
   ```

2. 묻는 대로 답합니다. 바꿀 것을 하나씩 보여 주고, 바꾸기 전에 묻습니다. Tailscale이 없으면 설치할지 묻고, 로그인할 페이지와 허용할 페이지를 열고, 폰에서 설치할 QR을 보여 줍니다. 하나가 끝나면 저절로 다음으로 넘어갑니다.
3. 폰의 Even 앱에서 **Session Pager**를 열고, 설정이 보여 준 **PC 주소**와 **연결 코드**(6자리 숫자)를 넣습니다. 코드는 5분 동안 한 번만 쓸 수 있습니다. 새 코드는 이렇게 받습니다.

   ```text
   session-pager pair
   ```

설정이 끝나면 프로그램은 홈 폴더의 `.session-pager`에 있고, 명령은 `~\.session-pager\session-pager.cmd`(Windows PowerShell, cmd에서는 `"%USERPROFILE%\.session-pager\session-pager.cmd"`) 또는 `~/.session-pager/session-pager`(macOS, Linux)입니다. 설정도 전체 명령을 보여 줍니다. Windows에서는 `.cmd`까지 씁니다. 아래에서는 줄여서 `session-pager`로 적습니다. 프로그램이 보여 주는 명령은 PowerShell에서 적힌 그대로 실행됩니다. 경로에 `$`, 역따옴표, `%`, 둥근 큰따옴표(“ ” „)가 없으면 cmd에서도 됩니다. `node`로 시작하는 줄은 cmd가 먼저 찾은 `node`를 실행하는데, cmd는 PATH보다 현재 폴더를 먼저 찾습니다. cmd에서는 그런 줄을 홈 폴더에서 실행하세요. 설치된 사본을 가리키는 줄(`node "…\.session-pager\app\bridge\cli.mjs"`)이면 그 자리에 `"%USERPROFILE%\.session-pager\session-pager.cmd"`를 써도 됩니다. 다른 사본의 `cli.mjs`를 가리키는 줄은 그 사본의 명령이니 그대로 두세요.

**업데이트**: 1번의 한 줄을 다시 실행합니다. 설정과 연결한 폰은 그대로 남습니다.

**npx 없이 파일로 설치**: 프로젝트의 Releases 페이지에서 최신 `session-pager-pc-<버전>.zip`을 내려받아 같은 곳의 `SHA256SUMS.txt`와 맞는지 확인하고([알아 둘 점](#알아-둘-점)), 아무 곳에나 풀고, 그 폴더의 터미널에서 `.\session-pager.cmd setup`(Windows) 또는 `./session-pager setup`(macOS, Linux)을 실행합니다. 설정이 끝나면 푼 폴더는 지워도 됩니다.

## 설정이 PC에서 바꾸는 것

"예"라고 답하지 않은 것은 바꾸지 않습니다. 아래는 프로그램 파일과 Tailscale을 빼고 모두 `session-pager uninstall`로 되돌립니다. 프로그램 파일은 `--purge`를 붙이면 함께 지웁니다.

| 바꾸는 것 | 위치 | 이유 |
| --- | --- | --- |
| 프로그램 파일 | `~/.session-pager/app` | 훅이 가리킬, 옮겨지지 않는 자리가 필요합니다 |
| 읽기 전용 훅 9개와 상태 표시줄 덧씌우기 | `~/.claude/settings.json` 또는 `CLAUDE_CONFIG_DIR`이 가리키는 폴더(먼저 `~/.session-pager/backup`에 백업) | 각 세션이 무엇을 하는지 PC 프로그램에 알립니다. 아무것도 승인하거나 막지 않고, 원래 상태 표시줄도 그대로 보입니다. 세션 종료 훅은 Claude Code가 끝날 때 기다립니다(보통 약 0.05초, PC 프로그램이 답하지 않으면 최대 4초). 나머지는 배경에서 돕니다 |
| 선택: 권한 요청 훅과 턴 끝 답 훅 | 같은 파일 | 안경에서 고른 답으로 권한 요청이나 마지막 질문에 답합니다. 설정이 위험 안내와 함께 둘을 한 번에 묻습니다. 안경에서 고르지 않으면 아무 일도 하지 않습니다. 턴 끝 답 훅은 새 세션마다 안경의 답이 어떻게 오는지 알리는 짧은 안내(SessionStart)도 붙이고, 안전장치(PreToolUse와 UserPromptSubmit, PC의 Claude Code가 모두 2.1.332 이상이면 PreSkillShellCommand도. Claude Code가 기다리며, 측정한 Windows PC에서 명령이나 코드 실행·파일 편집·외부 연결 도구 호출·프롬프트마다 약 0.05~0.08초)도 넣습니다. 안전장치는 안경에서 답이나 말을 받은 세션에서, PC에서 그 세션에 입력할 때까지 안경에서 승인할 수 없는 일을 막습니다 |
| 선택: Tailscale | Tailscale이 정한 자리 | 없을 때만 묻습니다. Windows에서는 winget이 Tailscale의 공식 설치 파일을 받습니다. 우리 파일에는 들어 있지 않고, `uninstall`도 지우지 않습니다(Windows의 설치된 앱에서 지웁니다) |
| Tailscale Serve 연결 | 이 PC의 Tailscale | 폰이 내 Tailscale 망을 거쳐 HTTPS로 `127.0.0.1:4177`에 닿게 합니다. 내 망의 기기만 닿습니다 |
| 자동 시작 파일 | Windows: 시작프로그램 폴더. macOS: `~/Library/LaunchAgents`. Linux: `~/.config/systemd/user` | 로그인할 때 PC 프로그램을 시작합니다(Linux는 설정이 보여 주는 `systemctl --user enable` 명령을 한 번 실행한 뒤부터). PC마다 하나이고, 포트와 저장 폴더 하나를 시작합니다. 파일을 지우면 꺼집니다 |

이미 열려 있던 세션은 다음 프롬프트를 보내거나 다시 시작할 때까지 안경에 보이지 않을 수 있습니다.

## 안경에서

- **세션 목록**: 모든 세션. 나를 기다리는 세션이 위에 옵니다. 일하는 중이거나 승인·입력을 기다리는 세션 아래에는 그 세션의 할 일 목록에서 지금 하는 단계가 흐린 줄로 나옵니다. 스크롤하면 막대가 움직이고, 탭하면 막대 옆 세션을 엽니다.
- **세션**: 마지막 답변을 쪽으로 나눠 보여 줍니다. 탭이나 스크롤로 넘깁니다. 두 번 탭하면 목록으로 돌아가고, 목록에서 두 번 탭하면 나갈지 묻습니다.
- **요청**(도구 권한 요청, 선택지가 있는 질문): 읽고, 탭한 뒤, 스크롤해 고르고 탭합니다. 두 번 탭하면 답하지 않고 나갑니다. PC의 창은 그대로 열려 있어 PC에서 답해도 됩니다. 턴을 끝낸 질문이면 선택지 다음에 빠른 대화도 나오고, 고르면 그 말이 답 대신 갑니다.
- **답변 뒤**: 마지막 쪽에서 탭하면 빠른 대화(세션이 말을 받을 때)와 *이전 대화 읽기*가 나옵니다. 턴이 끝난 세션은 그때 안경을 쓰고 있지 않았어도 30분 동안 빠른 대화를 받습니다. 답변에 푸시나 배포 같은 위험 목록의 일이 적혀 있어도 받습니다. 빠른 대화는 그런 일을 승인하지 않습니다. 아직 일하는 세션과 턴이 끝나고 30분이 지난 세션은 받지 않습니다.
- **안경 메뉴**: 사용량, 모두 읽음, 안경 승인 켜기·끄기.

폰 화면의 설정은 묶음으로 나뉩니다. **안경**(승인과 답하기, 말 보내기, 읽은 세션 숨기기), **빠른 대화 선택**, **일반**(언어: 한국어·영어, PC 없이 둘러보는 데모 모드)입니다.

## 안경에서 할 수 있는 일과 없는 일

- 안경 승인은 일상적인 도구 실행용이며, 설정에서 권한 요청 훅에 "예"라고 답했을 때만 동작합니다. 그러면 폰 화면의 *승인과 답하기* 스위치가 켜진 상태로 시작합니다. Session Pager의 위험 목록에 든 명령은 안경 승인을 켜 두어도 PC나 폰에서만 승인합니다. 삭제, 푸시, Git 기록 변경, 배포·게시(앱 스토어, 패키지·저장소 게시 포함), 결제와 계정, PC 설정, 내려받아 실행, 설정·비밀 파일입니다. 그런 일을 묻는 질문도 같습니다. 목록이 모든 명령을 알아보지는 못하므로, 승인하기 전에 요청 전체를 읽으세요.
- 요청은 전체를 먼저 보여 준 뒤에 선택지가 나오고, 모든 목록의 첫 줄은 아무것도 고르지 않는 안내 줄입니다.
- 안경에서는 폰 화면에 저장해 둔 말만 보낼 수 있습니다. 자유로운 글은 보낼 수 없습니다.
- 권한 요청 훅을 거쳐 PC 프로그램에 온 요청과 마지막 질문은 모두 저장 폴더의 `audit.log`에 남습니다. 어떻게 끝났는지와 고른 것도 함께 적습니다.
- 폰 화면(또는 안경 메뉴)에서 *승인과 답하기*를 끄면 그 즉시 모든 요청이 PC로 돌아갑니다.
- 안경에서 보낸 답이나 말은 세션을 다시 일하게 합니다. 프롬프트를 입력할 때처럼 내 Claude 사용량을 쓰고, API 키를 쓰면 토큰만큼 요금이 나옵니다.
- 안경에서 보낸 답이나 말은 그 질문에 대한 답일 뿐입니다. 그때부터 PC에서 그 세션에 입력할 때까지 Session Pager의 안전장치가 안경에서 승인할 수 없는 일을 막습니다. 위험 목록에 든 명령(Bash·PowerShell·Monitor의 명령, REPL·Eval이 실행하는 코드, Claude가 불러오는 스킬 안의 명령), 설정·비밀 파일과 작업 폴더 밖 파일 쓰기, 보내기·게시·병합·푸시·업로드·공유·삭제·결제를 하거나 브라우저나 데스크톱을 조작하는 외부 연결(MCP) 도구입니다. 데스크톱 앱의 도구도 포함합니다(자동 병합, 다른 세션에 보내기, 클라우드로 옮기기, 세션이나 작업 트리 지우기). 다른 이름으로 새 버전을 게시하는 아티팩트 도구(edit_version, copy_file, declare_capabilities)와 페이지 데이터베이스의 기록 삭제(db_write)도 막습니다. PC 밖에서 게시·업로드·보내기·삭제를 하는 Claude Code 자체 도구의 호출도 막습니다. Artifact와 그 댓글·데이터 도구, AppifactRepl, ClaudeDesign, DesignSync, Projects, PublishPlugin, ShareOnboardingGuide, SendToProject, SendFile, 자체 호스팅 러너의 세션 옮기기와 시작입니다. 이 도구로 읽는 일과 게시·업로드·보내기·삭제가 아닌 쓰기는 외부 연결 도구에서처럼 막지 않습니다. 그런 쓰기는 디자인 미리보기 만들기, 기록을 지우지 않는 페이지 데이터 쓰기, 댓글 해결, 댓글에 답하지 않는 페이지 지켜보기, 페이지 고정입니다. 작업 트리 제거(ExitWorktree)와, 따로 세션으로 실행되는 예약 작업도 막습니다. 예약 작업을 바로 실행하거나 만들거나 실행할 내용·시각을 바꾸는 일입니다(데스크톱 앱의 예약 작업, RemoteTrigger로 다루는 Claude Code의 클라우드 예약 작업). Claude에게는 PC에서 답변으로 먼저 확인하라고 알립니다. 안전장치는 그 세션에 직접 입력한 답으로만 풀리고, 질문 창의 답으로는 풀리지 않습니다. 위험 목록처럼 이름과 명령 글을 읽으므로 모든 것을 알아보지는 못하고, 새 세션 시작(데스크톱 앱의 start_session, hand_off_to_session, Claude Code가 클라우드에서 실행하는 에이전트)과 다른 에이전트에 보내는 Claude Code의 SendMessage는 막지 않습니다. 그 세션이나 에이전트에는 안전장치가 걸리지 않습니다. 스킬 안의 명령은 PC의 Claude Code(claude 명령, 데스크톱 앱과 편집기 확장에 든 사본)가 모두 2.1.332 이상일 때만 막습니다. 그보다 오래된 버전은 그 훅을 모르기 때문입니다. 넣지 못하면 설정이 알려 줍니다.

## 자리를 비울 때

### PC가 잠들지 않게 하기

PC가 잠들면 Claude Code 세션도 멈추고, 폰과 안경은 PC에 닿지 못합니다. 일을 맡겨 두고 자리를 비우려면 전원에 연결된 동안 PC가 잠들지 않게 하세요. 화면은 꺼져도 됩니다.

- **Claude 데스크톱 앱.** 설정 → Code(또는 Claude Code)의 *Keep computer awake while Claude works*는 세션이 일하는 동안만 PC를 깨워 둡니다. 턴이 끝나 안경의 답을 기다리는 동안에는 잡아 두지 않고, 덮개를 닫으면 잠듭니다. 그래서 아래 운영체제 설정도 함께 바꾸세요.
- **Windows.** 먼저 지금 값을 적어 둡니다. 되돌릴 때 씁니다. PowerShell에서 실행합니다.

  ```text
  powercfg /query SCHEME_CURRENT SUB_SLEEP STANDBYIDLE
  ```

  `현재 AC 전원 설정 색인`(영어 Windows에서는 `Current AC Power Setting Index`)이 전원에 연결된 동안 잠들기까지의 초를 16진수로 보여 줍니다. `0x00000384`는 900초, 곧 15분입니다. 다음 명령으로 전원에 연결된 동안에는 잠들지 않게 합니다. 배터리로 쓸 때의 설정은 그대로입니다.

  ```text
  powercfg /change standby-timeout-ac 0
  ```

  되돌리려면 `0` 자리에 원래 분을 넣어 실행합니다(예: `powercfg /change standby-timeout-ac 15`). 설정 화면에서 바꾸려면 `Win+R`을 누르고 `ms-settings:powersleep`을 넣습니다.
- **노트북 덮개(Windows).** 덮개를 닫은 채 두려면 덮개를 닫을 때의 동작도 바꿉니다. 제어판 → 시스템 및 보안 → 전원 옵션 → 전원 단추의 기능 선택에서 *덮개를 닫을 때*의 전원 연결 쪽을 *아무 것도 안 함*으로 바꾸고 변경 내용을 저장합니다. 명령으로는 이렇게 합니다. 지금 값은 `powercfg /qh SCHEME_CURRENT SUB_BUTTONS 5ca83367-6e45-459f-a27b-476b1d01c936`로 봅니다.

  ```text
  powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS 5ca83367-6e45-459f-a27b-476b1d01c936 0
  powercfg /setactive SCHEME_CURRENT
  ```

  되돌리려면 첫 줄 끝의 `0`을 원래 값(보통 `1`, 절전)으로 바꿔 두 줄을 다시 실행합니다. 덮개를 닫으면 열이 잘 빠지지 않는 노트북도 있으니 가방에 넣지 말고 바람이 통하는 곳에 두세요.
- **macOS.** 노트북은 시스템 설정 → 배터리 → 옵션에서 *디스플레이가 꺼져 있을 때 전원 어댑터 사용 시 컴퓨터를 자동으로 잠자지 않게 하기*를 켭니다. 데스크톱 Mac은 시스템 설정 → 에너지의 *디스플레이가 꺼져 있을 때 자동으로 잠자지 않게 하기*입니다. 이름은 macOS 버전에 따라 다를 수 있습니다. MacBook은 덮개를 열어 두세요.
- **Linux.** 데스크톱 환경의 전원 설정에서 전원 연결 시 자동 절전을 끕니다.
- PC가 다시 시작되면(업데이트 포함) 로그인할 때까지 PC 프로그램이 켜지지 않고, 하던 세션도 멈춥니다.

### 폰에서 세션에 직접 입력하기 (Claude Remote Control)

안경에서는 저장해 둔 말만 보낼 수 있고, 안전장치가 막은 일은 그 세션에 직접 입력해야 풀립니다. PC 앞에 없어도 Claude Code의 Remote Control을 켜 두면 폰의 Claude 앱에서 PC의 세션에 입력할 수 있습니다. Session Pager의 기능이 아니며, 쓰지 않아도 Session Pager는 동작합니다.

- **쓸 수 있는 경우.** claude.ai 요금제(Pro, Max 등)로 로그인한 Claude Code에서 씁니다. API 키로 로그인했으면 쓸 수 없습니다. Team과 Enterprise는 관리자가 먼저 켜야 합니다.
- **데스크톱 앱(Windows 포함).** 세션 입력창에 `/remote-control`(줄여서 `/rc`)을 입력합니다. 새 세션을 모두 연결하려면 설정 → Code(또는 Claude Code)의 *Connect new sessions to Remote Control*을 켭니다.
- **터미널.** `claude --remote-control`로 시작하거나 세션 안에서 `/remote-control`을 입력합니다. 모든 세션에 켜려면 `/config`에서 *Enable Remote Control for all sessions*를 켭니다.
- **폰.** 같은 계정으로 로그인한 Claude 앱(또는 claude.ai/code)에서 Code를 열면 PC의 세션이 이름으로 보입니다.
- PC가 켜져 있고 그 세션(데스크톱 앱이나 `claude`)이 실행 중이어야 합니다. 위의 잠들지 않게 하기를 함께 하세요.
- Remote Control로 보낸 메시지는 그 세션에 입력한 프롬프트이므로 Session Pager의 안전장치를 풉니다. 안경의 답과 달리 무엇이든 시킬 수 있으니 폰을 잠가 두세요.
- 자세한 조건은 Claude Code 문서의 [Remote Control 안내](https://code.claude.com/docs/en/remote-control)를 보세요.

## 알아 둘 점

- **승인하기 전에 읽기.** 안경에서 고른 것은 내가 고른 것입니다. 위험 목록은 알려진 위험한 종류만 막습니다.
- **폰과 안경도 승인할 수 있습니다.** 잠금이 풀린 내 폰을 든 사람이나 내 안경을 쓴 사람은 승인하고 말을 보낼 수 있습니다. 자리를 비울 때는 폰을 잠그거나 *승인과 답하기*를 끄세요.
- **빠른 대화는 사용량을 씁니다.** 빠른 대화나 답 하나가 세션의 새 턴을 시작합니다.
- **권한 건너뛰기 모드.** Claude Code를 `--dangerously-skip-permissions`(또는 `bypassPermissions` 모드)로 실행하면 아무것도 묻지 않습니다. 안경에도 위험 목록에도 요청이 오지 않고, Session Pager는 명령을 막을 수 없습니다.
- **다른 계정과 함께 쓰는 PC.** Session Pager가 꺼져 있는 동안 같은 PC의 다른 계정에서 도는 프로그램이 그 포트(4177)를 차지할 수 있습니다. 그 프로그램은 세션 내용을 받지 못합니다. 훅은 PC 프로그램이 내 것임을 증명해야 내용을 보냅니다. 폰의 비밀 키는 폰 밖으로 나가지 않으므로 내 폰인 척할 수도 없습니다. 다만 폰이 보내는 것(내 Tailscale 로그인 이름, 폰에서 보낸 설정과 선택)은 받고, 안경에 꾸며 낸 세션과 요청을 보여 줄 수 있습니다. 나만 로그인하는 PC에서 쓰거나 Session Pager를 켜 두세요.
- **다른 드라이브의 `--state`.** 저장 폴더는 놓인 곳의 권한을 따릅니다. 다른 드라이브에서는 다른 계정이 읽을 수 있습니다. 내 사용자 폴더 안에 두세요.
- **Tailscale 요금제.** 무료 Personal 요금제는 개인적·비상업적 사용용입니다. 업무에 쓰려면 Tailscale의 다른 요금제를 보세요.
- **내려받은 파일 확인.** 파일의 SHA-256을 Releases 쪽의 `SHA256SUMS.txt`와 비교합니다. `certutil -hashfile <파일> SHA256`(Windows), `shasum -a 256 <파일>`(macOS), `sha256sum <파일>`(Linux).
- **보안 문제를 찾았다면** [SECURITY.md](SECURITY.md)에 적힌 대로 비공개로 알려 주세요.

## 개인정보와 보안

- 세션 제목, 프롬프트, 답변, 할 일 목록의 단계, 명령은 PC에서 내 폰과 안경으로만 갑니다. 내 Tailscale 망(WireGuard) 안에서 HTTPS로 오갑니다. 개발자에게도, 이 플러그인이 Even Realities 서버로도, 다른 누구에게도 보내지 않습니다.
- 키, 토큰, 비밀번호처럼 보이는 글은 PC를 떠나기 전에 가립니다.
- PC 프로그램은 `127.0.0.1`에서만 듣습니다. Tailscale Funnel(공개 인터넷)로 들어온 요청은 모두 거절하고, 그 포트에 Funnel이 켜져 있으면 `session-pager pair`가 코드를 주지 않습니다.
- 훅과 상태 표시줄은 세션 글을 PC 프로그램에만 보냅니다. PC 프로그램이 저장 폴더의 토큰으로 자기임을 먼저 증명해야 합니다. 꺼져 있는 동안 그 포트를 차지한 다른 프로그램은 아무것도 받지 못합니다.
- 연결 코드를 내주는 일과 연결된 폰을 지우는 일은 이 PC의 내 계정만 할 수 있습니다. PC 프로그램은 저장 폴더에 있는 토큰을 보여 주는 명령만 받습니다. 그래서 저장 폴더는 내 사용자 폴더 안에 둡니다(기본값이 그렇습니다).
- 폰은 PC 화면에 나온 코드로 연결하고, PC와 같은 Tailscale 계정으로 로그인해 있어야 합니다. 폰은 연결할 때 자기 키 쌍을 만들고 PC에는 공개 키만 줍니다. 비밀 키는 폰 밖으로 나가지 않습니다. 폰은 요청마다 비밀 키로 서명하고, PC는 공개 키로 서명을 확인합니다. `session-pager devices`로 연결된 폰을 보고 `session-pager revoke <id>`로 지웁니다.
- PC의 저장 폴더(`~/.session-pager`)에 남는 것: 지금의 세션 목록(세션마다 폴더 경로, 마지막 프롬프트 줄과 도구 줄, 대화 기록 파일의 경로, 6,000자까지의 마지막 답변, 단계마다 200자까지의 할 일 목록. 키처럼 보이는 글이 든 단계는 남기지 않음). 세션이 끝나거나 마지막 이벤트 뒤 12시간이 지날 때까지 둡니다. 그 밖에 세션 글 없이 이벤트 이름과 안경 동작만 적는 기록, 감사 기록, 설정, 원래 상태 표시줄 설정, `CLAUDE_CONFIG_DIR`로 옮긴 Claude Code 폴더와 설정이 훅을 넣은 다른 Claude Code 설정 파일의 경로, 안경에서 답이나 말을 받은 세션마다 세션 ID와 시각만 적은 작은 표시(그 세션에 입력하면 지우고, 12시간이 지나면 쓰지 않음), Claude Code 설정 파일의 백업. `session-pager uninstall --purge`로 지웁니다. Session Pager가 만들지 않은 파일이 섞여 있는 폴더는 지우지 않고 알려 줍니다.
- Tailscale HTTPS 인증서를 켜면 PC의 망 이름(`이름.tailnet.ts.net`)이 공개 인증서 기록에 올라갑니다. Tailscale의 HTTPS가 그렇게 동작합니다. 공개되어도 괜찮은 기기 이름을 쓰세요.
- 사용량: 안경이 보고 있는 동안 PC 프로그램이 5분마다 Claude Code의 `/usage` 명령을 실행합니다(`claude -p /usage`). 도구는 하나도 허락하지 않고 비용 상한은 0.02달러입니다. 모델을 부르지 않게 만든 명령이며, 혹시 모델에 닿으면 Session Pager가 스스로 이 확인을 끕니다. PC 프로그램 자신의 환경 변수에 API 키, Bedrock, Vertex, Foundry 설정이 있으면 실행하지 않습니다. Claude Code 설정에만 넣은 키는 알아보지 못하므로, 그때는 `session-pager usage off`로 끕니다.

## 명령

| 명령 | 하는 일 |
| --- | --- |
| `session-pager setup` | 안내에 따라 설정. 다시 실행해도 됩니다(업데이트 뒤에도) |
| `session-pager pair` | 폰에 넣을 주소와 새 일회용 코드 |
| `session-pager status` | 설치·실행 상태와 고칠 곳 |
| `session-pager start` / `stop` | 이 창에서 실행(`--background`: 창 없이) / 창 없이 실행한 것 끝내기 |
| `session-pager devices` / `revoke <id\|all>` | 연결된 폰 목록 / 연결 지우기 |
| `session-pager serve on\|off` | Tailscale Serve 연결 |
| `session-pager autostart on\|off` | 로그인할 때 자동 시작 |
| `session-pager usage on\|off` | 요금제 사용량 확인(안경이 보는 동안 5분마다 `claude -p /usage`) |
| `session-pager uninstall` | 훅, 자동 시작, Serve 연결 지우기. `--purge`는 저장 폴더까지 |

옵션: `--yes`는 모든 물음에 예, `--lang en|ko`는 도구의 언어.

## 잘 안 될 때

| 보이는 것 | 해 볼 일 |
| --- | --- |
| 폰에 "PC에 닿지 않습니다" | 폰과 PC 양쪽에서 Tailscale이 같은 계정으로 켜져 있나요? PC에서 `session-pager status`를 실행합니다. PC가 잠들지 않았나요?([자리를 비울 때](#자리를-비울-때)) |
| "이 주소에 Session Pager PC 프로그램 없음" | `session-pager pair`가 보여 준 주소를 확인합니다(`:8443`이나 `:10000` 같은 포트가 붙어 있으면 그것까지) |
| "코드가 맞지 않습니다", "쓸 수 있는 코드가 없습니다" | `session-pager pair`를 다시 실행합니다. 코드는 5분 동안 한 번만 쓸 수 있습니다 |
| 안경에 "PC와 연결이 풀렸습니다" | PC에서 이 폰을 지웠거나(`revoke`), 저장 폴더를 지웠거나, 0.1에서 연결한 폰입니다(1.0은 연결 방식이 바뀌었습니다). 다시 연결합니다 |
| 안경에 세션이 없음 | 훅이 설치되어 있나요?(`session-pager status`) 설정 전에 열려 있던 세션은 프롬프트를 새로 보내거나 다시 시작해야 보일 수 있습니다. `CLAUDE_CONFIG_DIR`을 쓰면 그 변수가 설정된 터미널에서 설정을 실행합니다. 그러면 그 폴더를 바꿉니다 |
| 안경의 사용량이 "정보 없음" | PC 프로그램을 실행하는 계정의 PATH에 `claude` 명령이 있어야 합니다(Windows에서는 `claude.exe`나 npm으로 설치한 `claude.cmd`) |
| 요청에 안경 선택지가 나오지 않음 | 위험 목록에 들었거나, 안경 승인이 꺼져 있거나, 권한 요청 훅을 설치하지 않았습니다(`session-pager setup`을 다시 실행). PC나 폰에서 답합니다 |
| Claude Code가 끝날 때 "SessionEnd hook [...] failed" | 훅이 실행하는 프로그램 폴더(또는 node)가 옮겨졌거나 지워졌습니다. `session-pager status`가 없는 파일을 알려 줍니다. [설정](#설정-5분쯤) 1번의 한 줄을 다시 실행하거나(프로그램을 되돌리고 훅을 그쪽으로 고칩니다) 그 줄의 `setup`을 `uninstall`로 바꿔 실행합니다 |

기록은 저장 폴더에 있습니다. `bridge.log`(이벤트 이름과 안경 동작, 세션 글 없음), `audit.log`(권한 요청 훅을 거친 요청과 고른 것).

## 지우기

```text
session-pager uninstall
```

Claude Code 설정에서 Session Pager가 넣은 항목을 지우고 원래 상태 표시줄을 되돌리며, 자동 시작 파일과 Serve 연결을 지우고, 프로그램을 끝냅니다. 자동 시작 파일이 다른 포트나 저장 폴더로 설치한 Session Pager를 시작하면 그 파일은 그 설치의 것이므로 그대로 둡니다. `--purge`를 붙이면 저장 폴더도 지웁니다. 저장 폴더를 아직 쓰는 것이 있으면(다른 포트나 다른 저장 폴더로 그 안의 프로그램을 쓰는 Session Pager 훅, 설정이 들어간 다른 Claude Code 폴더나 프로젝트 설정 파일, 직접 써 넣어 그 폴더를 가리키는 훅, 읽지 못했거나 올바른 설정이 아닌 설정 파일, 읽지 못한 그 목록, 지금 보이지 않는 폴더) 아무것도 지우지 않고 먼저 할 일을 알려 줍니다. 그다음 Even 앱에서 플러그인을 지웁니다.

## 라이선스

MIT입니다. [LICENSE](LICENSE)에 전문이 있습니다. Copyright (c) 2026 Ayn Studio.
