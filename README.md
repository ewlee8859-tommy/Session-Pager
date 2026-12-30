# Session Pager PC program

Session Pager shows your Claude Code sessions on Even Realities G2 glasses: which sessions are
working, which one waits for you, the last answer, and your plan usage. From the glasses you can
approve a tool run, answer a question, or send a short phrase to a session whose turn has ended,
or have that session send a notification to the Claude app on your phone, to type there.

This folder is the PC half. It runs on the computer where Claude Code runs and talks only to your
own phone, over your own Tailscale network. The glasses half is the **Session Pager** plugin in the
Even app.

It can show the conversations of the Codex desktop app too, if you turn that on (Windows; see
[Codex conversations](#codex-conversations-windows)).

Session Pager is an independent project. It is not an official app of Anthropic, OpenAI or Even Realities.

한국어 안내는 [README.ko.md](README.ko.md)에 있습니다.

## What you need

| | |
| --- | --- |
| Glasses | Even Realities G2 and the Even app, with the Session Pager plugin installed |
| PC | Claude Code (terminal or desktop app). Tried on Windows 11. The macOS and Linux parts are written the same way but have not been tried on a real machine yet |
| Node.js | 24 or later (check with `node --version`). Without it, run `winget install OpenJS.NodeJS.LTS` on Windows and open a new terminal; elsewhere get it at [nodejs.org](https://nodejs.org) |
| Tailscale | The free app that connects the phone and the PC. You need not have it yet: the setup below takes you through installing it on the PC, signing in, and getting it on the phone. PC and phone use **the same account** |

There is no sign-up with us, no server of ours, and nothing to pay us. You need your own Tailscale
account and your own Claude plan or Anthropic Console account for Claude Code; their terms and
prices apply. Tailscale's free Personal plan is for personal, non-commercial use.

## Set up (about five minutes)

1. Open a terminal (PowerShell on Windows) and run one line. The first time it asks
   `Ok to proceed?`: press Enter.

   ```text
   Windows      npx.cmd session-pager@latest setup
   macOS/Linux  npx session-pager@latest setup
   ```

2. Answer its questions. It shows each change and asks before making it. Without Tailscale it
   offers to install it, opens the pages to sign in and to allow the connection, and shows a QR code
   for the phone. When one step is done it goes on to the next by itself.
3. On the phone, open **Session Pager** in the Even app and enter the **PC address** and the
   **Pairing code** (6 digits) that the setup printed. The code works once, for five minutes. For a new one:

   ```text
   session-pager pair
   ```

After setup the program lives in `.session-pager` in your home folder, and the command is
`~\.session-pager\session-pager.cmd` (Windows PowerShell; `"%USERPROFILE%\.session-pager\session-pager.cmd"`
in cmd) or `~/.session-pager/session-pager` (macOS, Linux). Setup prints the full command too. On
Windows, keep the `.cmd`. Below it is written `session-pager` for short. A command the program prints runs as printed in PowerShell. It runs in cmd too
unless a path in it has `$`, a backtick, `%` or a typographic double quote (“ ” „). A line that
starts with `node` runs the `node` cmd finds first, and cmd looks in the current folder before the
PATH: in cmd, run such a line from your home folder. When the line names the installed copy
(`node "…\.session-pager\app\bridge\cli.mjs"`), you may put
`"%USERPROFILE%\.session-pager\session-pager.cmd"` in its place. A line that names another copy's
`cli.mjs` is that copy's command: keep it as it is.

**To update**, run the line of step 1 again. Your settings and paired phones stay.

**Without npx**, from a file: download the latest `session-pager-pc-<version>.zip` from the
project's Releases page, check it against `SHA256SUMS.txt` from the same page
([Good to know](#good-to-know)), unpack it anywhere, and in a terminal in that folder run
`.\session-pager.cmd setup` (Windows) or `./session-pager setup` (macOS, Linux). After setup that
folder can be deleted.

## What setup changes on the PC

Nothing is changed without a yes. `session-pager uninstall` undoes everything below except
Tailscale itself and the program files, which `--purge` also removes.

| Change | Where | Why |
| --- | --- | --- |
| Program files | `~/.session-pager/app` | The hooks need a place that does not move |
| Nine read-only hooks and a status-line wrapper | `~/.claude/settings.json`, or the folder `CLAUDE_CONFIG_DIR` names (backed up first to `~/.session-pager/backup`) | They tell the PC program what each session is doing. They never approve or block anything, and your own status line keeps showing. Claude Code waits for the session-end hook as it exits (usually about 0.05 s; at most 4 s if the PC program does not answer); the others run in the background |
| Optional: a permission hook and turn-end answer hooks | same file | They let a pick on the glasses answer a permission request or a closing question. Setup asks about both in one question, with a risk notice. They do nothing unless you pick on the glasses. The turn-end hook also runs for a session Claude opens again after a restart (SessionStart), so that one waits for the glasses too. The turn-end hooks also add a short note to each new session (SessionStart) that tells Claude how an answer from the glasses arrives, and a guard (PreToolUse and UserPromptSubmit, and PreSkillShellCommand where every Claude Code on the PC is 2.1.332 or later; Claude Code waits for it: about 0.05 to 0.08 s for each command or code run, file edit, connector call and prompt on the Windows PC it was measured on): after an answer or a phrase from the glasses it denies the steps the glasses could not approve in that session until you type in it on the PC |
| Optional: Tailscale | Where Tailscale puts itself | Asked only when it is not there. On Windows, winget gets Tailscale's official installer; it is not part of our files, and `uninstall` leaves it (remove it under Installed apps) |
| A Tailscale Serve mapping | Tailscale on this PC | Lets your phone reach `127.0.0.1:4177` through your tailnet, over HTTPS. Reachable only by devices in your own tailnet |
| A start-up file | Windows: the Startup folder. macOS: `~/Library/LaunchAgents`. Linux: `~/.config/systemd/user` | Starts the PC program when you sign in (on Linux, after the one `systemctl --user enable` command that setup prints). One per PC: it starts one port and data folder. Delete the file to stop that. On Windows, while this file is on, a PC program that has stopped by itself is started again the next time Claude Code is used (one stopped with `session-pager stop` or Ctrl+C stays off) |

A session that was already open may not show on the glasses until its next prompt, or until it
is restarted.

## On the glasses

- **Session list**: every session, the ones that need you first. Under a session that is working or
  waiting for an approval or input, a dim line shows the step its task list is on. A session that
  ended its turn while a test or a helper of it still runs reads *Working*, with *1 running in the
  background* under it; its last answer can be read meanwhile. A command counts for an hour, so a
  server you leave on does not hide a finished session for good. Scroll moves the bar; tap opens the
  session beside it.
- **A session**: its last answer in pages. Tap or scroll turns the page. Double tap goes back to
  the list; double tap on the list asks whether to leave. The top right names the model and the effort
  level the session ran with at its last tool call or turn end, on its requests and questions too. It
  stays empty until the PC program has heard of one. Checked with Claude Code 2.1.358; a version
  that does not tell its hooks the model leaves it empty.
- **A request** (a tool wants permission, or a question with choices): read it, tap, then scroll
  to a choice and tap. Double tap leaves without answering; the dialog on the PC stays open, so
  you can answer there too. A question that ended a turn also lists your quick phrases after its
  choices; picking one sends that phrase in place of an answer. For a session with Remote Control
  on, *Type on your phone* comes between the choices and the phrases (see
  [Type into a session from your phone](#type-into-a-session-from-your-phone-claude-remote-control)).
- **After an answer**: tap on its last page for your quick phrases (when the session takes one) and *Read earlier turns*.
  For a session with Remote Control on, *Type on your phone* comes first, right under the guide row.
  A session whose turn has ended takes a phrase for the *Time to send* set on the phone page (1 hour
  at first, or *Any time*), even if you were not wearing the glasses then, also when its answer
  speaks of something on the risky list, such as a push: a phrase does not approve that. A session
  that is still working and one whose time has passed take none. Even with *Any time*, a turn takes
  none once the session closes, seven days have passed, or the PC program is stopped or stays off for
  over five minutes. From this version on, a restart or an update within that time keeps the turn
  and offers *Type on your phone* again at once. It is not kept through the update to this version,
  for a session idle over 12 hours, or for one whose conversation Session Pager cannot read.
- **The glasses menu**: usage, mark all read, and the approval switch.

The phone page has the settings, in groups: **Glasses** (Approve and answer, Send phrases, Time to
send, Speaking time if you turned speaking on, Hide read sessions), **Quick phrases** (drag a phrase by its handle, or press and hold it, to
change the order; the glasses list them in that order), and **General** (language: English or Korean; Demo mode, which
needs no PC).

## What the glasses can and cannot do

- Approving on the glasses is for everyday tool runs. It works only if you said yes to the
  permission hook in setup; the *Approve and answer* switch on the phone page then starts on.
  Commands on Session Pager's risky list are left to the PC or the phone even when approval on the
  glasses is on: delete, push, Git history changes, deploy or publish (app stores and package or
  repository publishing too), payments and accounts, PC settings, download-and-run, and settings
  or secret files. The same goes for questions about such actions. The list cannot recognise
  every command, so read each request in full before you approve it.
- A request is shown in full before the choices appear, and the first row of every list is a
  guide row that chooses nothing.
- The glasses send phrases you stored on the phone page and, once you turn it on, words you say
  ([Speak to a session](#speak-to-a-session-windows)). *Type on your phone* sends no text: it asks
  the session for a notification, and you type in the Claude app.
- Every request and closing question that reaches the PC program through the permission hook
  is written to `audit.log` in the data folder, with how it ended and what was picked.
- Turning *Approve and answer* off on the phone page (or in the glasses menu) hands everything
  back to the PC at once.
- An answer, a phrase or *Type on your phone* sent from the glasses wakes the session. Like a
  prompt you type, it uses your Claude usage; with an API key it is billed per token. With *Any
  time*, one sent long after the turn ended (usually over an hour) can use more, as Claude reads
  the conversation again.
- An answer or a phrase from the glasses approves only what it answers, and *Type on your phone*
  approves nothing. From then until you type in that session on the PC, Session Pager's guard
  denies what the glasses could not approve as a command: commands on the risky list (in Bash, PowerShell or Monitor, in code that REPL or Eval
  runs, or inside a skill Claude loads), writing settings or secret files or files outside the
  project, and connector (MCP) tools that send, publish, merge, push, upload, share, delete or pay,
  or drive a browser or the desktop, the desktop app's own tools included (auto-merge, sending to
  another session, moving to the cloud, deleting sessions or worktrees), artifact tools that
  publish a new version under other names (edit_version, copy_file, declare_capabilities) and
  deleting records of a page's database (db_write). It holds Claude Code's own tools too when
  they publish, upload, send or delete outside the PC: Artifact and its comment and data tools,
  AppifactRepl, ClaudeDesign, DesignSync, Projects, PublishPlugin, ShareOnboardingGuide,
  SendToProject, SendFile, and moving or starting a self-hosted runner. Reading with them goes on,
  and so do writes that neither publish, upload, send nor delete, as with the connector tools:
  rendering a design preview, writing a page's data without deleting records, resolving
  comments, watching a page without answering its comments, and pinning a page. It also holds removing a worktree (ExitWorktree) and
  scheduled tasks, which run as sessions of their own: running one, making one, or changing what
  it runs or when (the desktop app's scheduled tasks, and Claude Code's cloud ones through
  RemoteTrigger). Claude is told to ask you on the PC first, in its reply: only a reply you type
  in that session ends the guard, not an answer in a question dialog. Like the list, the guard
  reads names and command text, so it cannot recognise everything, and it does not hold back
  starting a new session (the desktop app's start_session or hand_off_to_session, or an agent
  Claude Code runs in the cloud) or Claude Code's SendMessage to another agent: no guard holds
  that session or agent.
  The commands inside a skill are held only where every Claude Code on the PC (the claude command,
  and the copies the desktop app and editor extensions carry) is 2.1.332 or later, as older
  versions do not know that hook; setup says when it leaves it out. After spoken words it holds less
  ([Speak to a session](#speak-to-a-session-windows)).

## Codex conversations (Windows)

*Show Codex conversations* on the phone page is off at first. Turn it on, and the conversations you
opened in the Codex desktop app on this PC stand on a side of their own beside Claude Code's, with
how much of your Codex plan is used. It needs plugin 1.3.0 and PC program 1.3.0; answering
questions needs 1.4.0 of both.

- **What you see.** Conversations used in the last 12 hours: the last prompt and answer, and a
  question Codex left with its choices. Conversations of the terminal, an editor or helper agents
  are not shown.
- **What you can send.** To a conversation whose turn has ended: a quick phrase, or the answer to a
  question it left. The choices of a question about something on the risky list cannot be picked on
  the glasses; answer it in the Codex app. A quick phrase can still be sent to that conversation, and
  Codex may take it as a yes. While Codex works, nothing can be sent.
- **Codex runs it with its own permissions.** What you send is a prompt like one you type. Session
  Pager's guard and its approval on the glasses are for Claude Code: they do not reach Codex, and
  nothing asks you on the glasses before Codex runs a command. If Codex is set to ask for no
  approval, a phrase such as "Continue" can lead to anything it is allowed to do. Check the
  permissions in the Codex app before you turn this on.
- **How it gets there.** The PC program puts the text in the queue Codex keeps for that
  conversation, with the Codex program that comes with the desktop app. The app must be running and
  have the conversation loaded. If the text is not taken within about 20 seconds, the PC program takes
  it back and the glasses say so. When it cannot be taken back, the glasses say that it is not known
  whether it got in: check the Codex app, which may still run it later. The queue is an experimental part of Codex: a Codex update may stop this.
- **On your iPhone.** *Open in the ChatGPT app* on the phone page opens the address of that
  conversation at chatgpt.com. What it shows on every phone and account has not been checked.
- It uses your Codex usage, like a prompt you type.

## Speak to a session (Windows)

Off at first. Run `session-pager voice on` on the PC to turn it on. It shows what it will download
and asks first: the whisper.cpp speech program from GitHub and a Whisper model from Hugging Face,
about 583 MB together, both under the MIT licence. It checks the size and SHA-256 of both files. It
needs 64-bit Windows, plugin 1.7.0 and PC program 1.7.0. `session-pager voice off` deletes the files.

- **How.** Where the glasses list your quick phrases for a Claude Code session, *Speak* comes above
  them. Pick it, say what you want (up to 20 seconds, or 30 or 40
  as you set it on the phone page) and tap once. Your PC turns it into text and
  the glasses show it. *Send this* sends it as shown, *Speak again* starts over, and a double tap
  leaves without sending. Nothing goes to the session until you pick a row that sends.
- **The microphone.** The glasses ask before it opens for the first time with a PC. It is open only
  while they say that they are getting ready or listening.
- **Where the sound goes.** From the glasses through the Even Realities app on your phone to your own
  PC, the same way as everything else here. The PC keeps the sound and the text in memory only: no
  file and no log holds them. `audit.log` notes how many characters were sent. The text you send
  becomes a prompt of that session, which Claude Code keeps and sends to Anthropic like any other.
- **Read it before you send it.** Speech recognition makes mistakes, and it writes down a voice
  beside you too. It listens for the language set on the phone page.
- **A merge or a push.** Spoken words are not checked against the risky list as stored phrases are:
  you can say "push it". When the text names a merge or a push, one more row allows what it names,
  such as *Send and allow merge + push*. Sent with that row, a plain `git push` and the merge of a
  GitHub pull request (`gh pr merge`) go on, in that turn only. A force push, a deletion on the
  remote, pushing all tags, a push that skips its checks and an admin merge do not. *Send this* allows
  nothing. "Do not push" shows the row too, so read before you pick. Claude Code's own permission
  settings are separate and may still ask or refuse.
- **The guard after you speak.** The rest, such as a release, a deletion, a payment or an account, is
  held until you type in that session on the PC, as after any answer or phrase from the glasses
  ([What the glasses can and cannot do](#what-the-glasses-can-and-cannot-do)). After spoken words the
  guard lets go on what it would hold after those: writing files outside the project, files such as
  notes under `.claude`, reading a settings file, and commands that only have a word like release or
  login in a name or a text. Settings, hooks, secret files and files that a shell or Windows runs by
  itself stay held.
- **Not for Codex.** The guard does not reach Codex, so its conversations do not list *Speak*.
- Checked so far with one person in a quiet room, on one PC: the text came 3 to 7 seconds after the
  tap. It also worked after the phone had been locked for over five minutes, with the app opened from
  the glasses. Noisy places have not been checked.

## When you are away from the PC

### Keep the PC awake

When the PC sleeps, its Claude Code sessions stop and the phone and glasses cannot reach it. To leave
work running while you are away, keep the PC from sleeping while it is plugged in. The screen may
turn off.

- **Claude desktop app.** *Keep computer awake while Claude works* in Settings → Code (or Claude
  Code) holds the PC awake only while a session is working. It lets go once a turn ends and the
  session waits for your answer on the glasses, and a closed lid still sleeps. Change the system
  setting below as well.
- **Windows.** First note the current value, so you can put it back. In PowerShell:

  ```text
  powercfg /query SCHEME_CURRENT SUB_SLEEP STANDBYIDLE
  ```

  `Current AC Power Setting Index` is the time before sleep while plugged in, in seconds, as a hex
  number: `0x00000384` is 900 seconds, or 15 minutes. This keeps the PC awake while it is plugged
  in; the setting on battery stays as it is:

  ```text
  powercfg /change standby-timeout-ac 0
  ```

  To undo it, run the same command with the old number of minutes in place of `0` (for example
  `powercfg /change standby-timeout-ac 15`). To change it in Settings instead, press `Win+R` and
  enter `ms-settings:powersleep`.
- **Laptop lid (Windows).** To keep the lid closed, change what closing it does as well: Control
  Panel → System and Security → Power Options → Choose what the power buttons do, set *When I close
  the lid* to *Do nothing* for Plugged in, and save the changes. Or with commands (see the current
  value with `powercfg /qh SCHEME_CURRENT SUB_BUTTONS 5ca83367-6e45-459f-a27b-476b1d01c936`):

  ```text
  powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS 5ca83367-6e45-459f-a27b-476b1d01c936 0
  powercfg /setactive SCHEME_CURRENT
  ```

  To undo it, put the old value (usually `1`, Sleep) in place of the `0` and run both lines again.
  Some laptops cannot shed heat well with the lid closed: leave it in the open air, not in a bag.
- **macOS.** On a laptop, turn on *Prevent automatic sleeping on power adapter when the display is
  off* in System Settings → Battery → Options. On a desktop Mac it is *Prevent automatic sleeping
  when the display is off* in System Settings → Energy. The names can differ between macOS
  versions. Keep a MacBook's lid open.
- **Linux.** Turn off automatic sleep on AC power in your desktop's power settings.
- After a restart (updates included), the PC program does not run until you log in, and the
  sessions you had stop.
- **After you restart the PC.** Log in, then open each session you were using again in the Claude
  app (in a terminal, `claude --resume`). Until then a session can be listed on the glasses but
  takes no quick phrase or answer. If a session you opened again still shows no quick phrases on
  the glasses, send it a prompt on the PC.

### Type into a session from your phone (Claude Remote Control)

The glasses send only stored phrases and what you say, and what the guard holds back is released
only by typing in that session (but for a merge or a push you allow as you speak). Away from the PC, Claude Code's Remote Control lets you type into the PC's
sessions from the Claude app on your phone. It is not part of Session Pager, and Session Pager works
without it.

- **Who can use it.** Claude Code signed in with a claude.ai plan (Pro, Max and others). It does not
  work when Claude Code signs in with an API key. On Team and Enterprise an admin has to turn it on
  first.
- **Desktop app (Windows too).** Type `/remote-control` (or `/rc`) in a session. To connect every
  new session, turn on *Connect new sessions to Remote Control* in Settings → Code (or Claude Code).
  That setting is for new sessions. A session you open again after restarting the PC or the app may
  have Remote Control off: if so, type `/remote-control` in it.
- **Terminal.** Start with `claude --remote-control`, or type `/remote-control` in a session. To
  turn it on for every session, turn on *Enable Remote Control for all sessions* in `/config`.
- **Phone.** In the Claude app (or claude.ai/code), signed in to the same account, open Code: the
  PC's sessions are listed by name.
- **Straight from Session Pager.** On iPhone, *Open in the Claude app* under *On your glasses* at
  the top of the Session Pager phone page opens the session the glasses last showed in the Claude
  app. It works only for a session with Remote Control on. The Claude app must be installed on the
  iPhone and signed in to the same account as the PC's Claude Code; what happens without it has not
  been checked. It needs plugin 1.1.0 and PC program 1.2.0. Other phones have not been tested yet,
  so they do not show this card.
- **From the glasses: *Type on your phone*.** For a session with Remote Control on whose ended
  turn takes a quick phrase ([On the glasses](#on-the-glasses)), the glasses list *Type on your
  phone*. Pick it, and the PC program hands that session a fixed request line: its Claude sends one
  notification to the Claude app on your phone and ends its turn. Tap the notification to open the
  session in the Claude app, and type there. The glasses say that a phone notification was
  requested, and what to do if none comes: the PC program knows only that it asked. The session is
  asked to say in its answer whether it sent the notification; without one, open the session
  yourself (on an iPhone, *Open in the Claude app* above). A question the turn ended with stays
  unanswered: answer it in the Claude app. After a pick the row leaves that session until the PC
  program learns how the request went (at most 10 minutes), and a note that a phone notification
  was requested takes its place. If the notification was sent, the row stays away two more
  minutes; if not, it comes back at once. If the woken turn itself fails (an API error or a usage
  limit), the row also comes back at once, and that does not count as a failed request. After two
  failed requests in a row, the row stays out of that session until you type in it, on the PC or
  in the Claude app. A restart of the PC program forgets the two minutes and the failures.
  - It needs plugin 1.2.0 and PC program 1.2.0, *Approve and answer* and *Send phrases* on, and
    the Claude app on the phone signed in to the same account as the PC's Claude Code, with its
    notifications allowed. With no quick phrases stored, a turn that ends without a question is not
    held, so the row then shows only under a closing question. Demo mode has no such row.
  - Cost: each pick wakes the session for a turn in which it reads its whole conversation again
    two or three times, so a long session costs more, and more again when the turn ended long ago
    (usually over an hour).
  - The notification is written by the session's Claude, with a short name of its work, and may
    show on your lock screen.
  - It relies on Claude Code's own notification tool, which is not a documented interface: it may
    stop working after a Claude Code update. The tool may also skip the notification when it
    judges that you are at the PC. Besides the phone, Claude Code may show the same text as a
    notification on the PC itself; Session Pager keeps none of it.
  - Seen so far: a notification asked for in a session of the desktop app reached a locked iPhone,
    and tapping it opened that session. Picking the row on real glasses, Android phones and
    terminal sessions with `/remote-control` have not been tried yet.
  - The request approves nothing. Like an answer from the glasses, it puts the guard on that
    session until you type in it, on the PC or in the Claude app. A prompt you type that quotes
    the request line Session Pager sent is taken for that line, so the guard stays until your
    next prompt.
- The PC must be on and the session (the desktop app or `claude`) running. Keep the PC awake as
  above.
- A message sent through Remote Control is a prompt typed in that session, so it releases Session
  Pager's guard. Unlike an answer from the glasses it can ask for anything: keep your phone locked.
- For the details, see [Remote Control](https://code.claude.com/docs/en/remote-control) in the
  Claude Code docs.

## Good to know

- **Read before you approve.** A pick on the glasses counts as yours. The risky list catches the
  known risky kinds only.
- **Your phone and glasses can approve for you.** Anyone holding your unlocked phone or wearing
  your glasses can approve and send phrases. Lock the phone, or turn *Approve and answer* off,
  when you are away from them.
- **Phrases cost usage.** Each quick phrase, answer or *Type on your phone* starts a new turn of the session.
- **Bypass-permissions mode.** When Claude Code runs with `--dangerously-skip-permissions` (or
  the `bypassPermissions` mode) it asks for nothing: no request reaches the glasses or the risky
  list, and Session Pager cannot stop a command.
- **A PC shared with other accounts.** While Session Pager is not running, a program in another
  account on the same PC could take its port (4177). It gets no session text: the hooks send
  nothing until the PC program proves it is yours. It cannot act as your phone either: the
  phone's private key never leaves the phone. It does get what the phone sends (your Tailscale
  login name, the settings and choices you send), and it could show made-up sessions and
  requests on your glasses. Use Session Pager on a PC that only you sign in to, or keep it
  running.
- **`--state` on another drive.** The data folder takes the permissions of the folder it is in.
  On another drive, other accounts may be able to read it. Keep it inside your user folder.
- **Tailscale plan.** The free Personal plan is for personal, non-commercial use. For work, see
  Tailscale's other plans.
- **Check the download.** Compare the SHA-256 of the file with `SHA256SUMS.txt` on the Releases
  page: `certutil -hashfile <file> SHA256` (Windows), `shasum -a 256 <file>` (macOS),
  `sha256sum <file>` (Linux).
- **A security problem?** Please report it privately, as [SECURITY.md](SECURITY.md) says.

## Privacy and security

- Session titles, prompts, answers, task-list steps and commands go from the PC to your phone and glasses only.
  They travel inside your Tailscale network (WireGuard) and over HTTPS. Nothing is sent to the
  developer, to Even Realities' servers by this plugin, or to any third party. What you send from the glasses goes
  to Claude Code or Codex, which sends it to its own provider like a prompt you type.
- Text that looks like a credential (keys, tokens, passwords) is masked on the PC before it
  leaves.
- For *Type on your phone*, the PC program hands the session a fixed request line with no text
  of yours in it. The notification is written by the session's Claude, travels through Anthropic
  and your phone's push notification service, and may show on your lock screen. The PC program
  keeps none of its text; `bridge.log` notes only whether the session reported it as sent.
- For a session with Remote Control on, its Remote Control session id goes to the phone too (for
  *Open in the Claude app*). The PC program reads it from the session files Claude Code keeps on
  the PC (`<number>.json`), in `~/.claude/sessions` and in the `sessions` folder of
  `CLAUDE_CONFIG_DIR` and of the Claude Code folder recorded at setup. It never opens the key
  files next to them, and the id stays out of the data folder and the logs.
- While *Show Codex conversations* is on, the PC program reads the records the Codex app keeps in
  `~/.codex` (or `CODEX_HOME`) and never changes them: the shown conversations, the first line of
  every other record to tell whose it is, and the plan usage numbers. It does not open Codex's
  sign-in file. In the data folder it keeps the shown conversations in the session list, the ids of
  a phrase on its way in `codex-sends.json`, and what you sent in the audit log. The
  [privacy policy](https://ewlee8859-tommy.github.io/Session-Pager/privacy.html) has the details.
- The PC program listens on `127.0.0.1` only. It refuses anything that arrives through
  Tailscale Funnel (the public internet), and `session-pager pair` gives no code while Funnel is
  on for its port.
- The hooks and the status line send session text only to the PC program itself: it first
  proves that with the token in the data folder. A program that took its port while it was off
  gets nothing.
- Giving out a pairing code and removing a paired phone can only be done from your own account
  on this PC: the PC program takes those commands only with a token it keeps in the data
  folder. Keep the data folder inside your user folder (the default is there).
- A phone is paired with a code shown on the PC and must be signed in to the same Tailscale
  account. At pairing it makes its own key pair and gives the PC only the public key; the
  private key never leaves the phone. The phone signs each call with it, and the PC checks the
  signature with the public key. `session-pager devices` lists paired phones and
  `session-pager revoke <id>` removes one.
- Kept on the PC, in the data folder (`~/.session-pager`): the current session list (for each
  session its folder path, latest prompt and tool lines, transcript path, last answer up to 6,000
  characters, model and effort level, task list up to 200 characters a step, no step with credential-looking text, and
  the ids and kinds of its background tasks, not what they run),
  until the session ends or 12 hours after its last event; a log of event names and glasses
  gestures without session text; the audit log; the settings; your original status line setting;
  the path of your Claude Code folder when `CLAUDE_CONFIG_DIR` moves it, and of the other Claude
  Code settings files setup put hooks in; for each session that took an answer, a phrase or a
  *Type on your phone* request from the glasses, a small mark with its session id and the time
  (gone when you type in that session, no longer used after 12 hours); and backups of the Claude Code settings file.
  `session-pager uninstall --purge` deletes them; a folder that also holds files Session Pager did
  not make is left alone and named instead.
- Turning on Tailscale HTTPS certificates publishes your PC's tailnet name
  (`name.tailnet.ts.net`) in public certificate logs. That is how Tailscale's HTTPS works; pick a
  machine name you do not mind being public.
- Usage: while the glasses are watching, the PC program runs Claude Code's own `/usage` command
  every five minutes (`claude -p /usage`), with no tools allowed and a spending cap of $0.02. It
  is meant to make no model call; if it ever reaches the model, Session Pager turns the check off
  by itself. It is skipped when the PC program's own environment names an API key, Bedrock, Vertex or
  Foundry. A key set only in Claude Code's settings is not detected: then run `session-pager usage
  off`.

## Commands

| Command | What it does |
| --- | --- |
| `session-pager setup` | Guided setup; safe to run again (after an update, too) |
| `session-pager pair` | The address and a new one-time code for a phone |
| `session-pager status` | What is installed and running, and what to fix |
| `session-pager start` / `stop` | Run in this window (`--background`: without a window) / stop the background one |
| `session-pager devices` / `revoke <id\|all>` | Paired phones / forget one |
| `session-pager serve on\|off` | The Tailscale Serve mapping |
| `session-pager autostart on\|off` | Start when you sign in |
| `session-pager usage on\|off` | The plan usage check (`claude -p /usage` every five minutes while the glasses watch) |
| `session-pager voice on\|off` | [Speaking](#speak-to-a-session-windows): download the speech program and its model (about 583 MB) / delete them |
| `session-pager uninstall` | Remove the hooks, autostart and the Serve mapping. `--purge` also deletes the data folder |

Options: `--yes` answers yes to every question, `--lang en|ko` picks the language of the tool.

## If something does not work

| What you see | Try |
| --- | --- |
| "Cannot reach the PC" on the phone | Is Tailscale on, on both the phone and the PC, with the same account? Run `session-pager status` on the PC. Is the PC asleep? (see [When you are away from the PC](#when-you-are-away-from-the-pc)) |
| "No Session Pager PC program here" | Check the address from `session-pager pair` (include the port, such as `:8443` or `:10000`, when it shows one) |
| "Wrong code" or "No code is active" | Run `session-pager pair` again; a code works once, for five minutes |
| "This phone is no longer paired" on the glasses | The phone was removed on the PC (`revoke`), the data folder was deleted, or the phone was paired by version 0.1 (1.0 pairs in a new way). Pair again |
| No sessions on the glasses | Hooks installed? (`session-pager status`.) A session opened before setup may need a new prompt or a restart. If you use `CLAUDE_CONFIG_DIR`, run setup in a terminal where it is set: setup then changes that folder |
| Usage shows "no data" on the glasses | The `claude` command must be on the PATH of the account that runs the PC program (on Windows `claude.exe`, or the `claude.cmd` of an npm install) |
| No *Type on your phone* on the glasses | It shows only for a session with Remote Control on whose ended turn takes a quick phrase (*Approve and answer* and *Send phrases* on, within *Time to send*). It is away while a pick waits for its result (at most 10 minutes) and for two minutes after a notification was sent. After two failed requests in a row, it stays away from that session until you type in it, on the PC or in the Claude app. With no quick phrases stored, only under a closing question. It needs plugin 1.2.0 and PC program 1.2.0 |
| No *Speak* on the glasses | It needs `session-pager voice on` on a Windows PC, plugin 1.7.0 and PC program 1.7.0. It shows where a Claude Code session takes a quick phrase, not for Codex |
| No notification after *Type on your phone* | Read the session's last answer: it is asked to say whether it sent one. Is the Claude app on the phone signed in to the same account, with notifications allowed? Claude Code may skip the notification when it judges that you are at the PC. Open the session yourself (*Open in the Claude app* on an iPhone), or pick the row again when it comes back (another turn; if that one fails too, the row stays away until you type in the session) |
| A request does not offer choices on the glasses | It is on the risky list, approval on the glasses is off, or the permission hook was not installed (run `session-pager setup` again). Answer on the PC or phone |
| "SessionEnd hook [...] failed" when Claude Code exits | The program folder the hooks run (or node) was moved or deleted; `session-pager status` names the missing file. Run the line of step 1 of [Set up](#set-up-about-five-minutes) again (it puts the program back and points the hooks at it), or run it with `uninstall` in place of `setup` |

Logs are in the data folder: `bridge.log` (event names and glasses gestures, no session text) and
`audit.log` (requests that went through the permission hook, and what was picked).

## Remove

```text
session-pager uninstall
```

It removes Session Pager's entries from the Claude Code settings and puts back your original
status line, removes the start-up file (unless it starts Session Pager with another port or data
folder: that one is left to that install) and the Serve mapping, and stops the program. Add `--purge` to delete the data folder. While
something still uses the data folder (Session Pager hooks of another port or of another data
folder that run the program in it, another Claude Code folder or project file setup went into, a
hook you wrote that names the folder, a settings file that could not be read or holds no valid
settings, the list of them if it could not be read,
or a folder that is not there now), it deletes nothing and says what to do first. Then remove the plugin
in the Even app.

## Licence

MIT. See [LICENSE](LICENSE). Copyright (c) 2026 Ayn Studio.
