// The files an installed PC copy needs: what `session-pager setup` copies into the user's home
// folder and what the release package holds. Tests, the simulator run, trials and the
// development runner stay in the workspace, whose tests check that every local import
// of these files is in the list.
export const RUNTIME = [
  'app-sessions.mjs',
  'approvals.mjs',
  'autostart.mjs',
  'cli.mjs',
  'config.mjs',
  'devices.mjs',
  'event-hook.mjs',
  'files.mjs',
  'guard-hook.mjs',
  'history.mjs',
  'i18n.mjs',
  'install.mjs',
  'permission-hook.mjs',
  'phone-auth.mjs',
  'rules.mjs',
  'server.mjs',
  'session-rule.mjs',
  'state.mjs',
  'statusline.mjs',
  'stop-hook.mjs',
  'tailscale.mjs',
  'title.mjs',
  'turn-ask.mjs',
  'usage.mjs',
]

// The package.json of an installed copy and of the release package: no dependencies at all.
export function packageJson(version) {
  return {
    name: 'session-pager-pc',
    version,
    private: true,
    license: 'MIT',
    description: 'Session Pager PC program: shows your Claude Code sessions on Even G2 glasses (unofficial).',
    type: 'module',
    bin: { 'session-pager': 'bridge/cli.mjs' },
    engines: { node: '>=24.0.0' },
  }
}

// Small starters next to the installed copy, so the command can be typed without `node <path>`.
// Windows looks for `node` in the folder the user is in before PATH; the variable below turns
// that off, so a program named node in some downloaded folder is never what runs.
export const LAUNCHER_CMD = '@echo off\r\nsetlocal\r\nset "NoDefaultCurrentDirectoryInExePath=1"\r\nnode "%~dp0app\\bridge\\cli.mjs" %*\r\n'
export const LAUNCHER_SH = '#!/bin/sh\nexec node "$(dirname "$0")/app/bridge/cli.mjs" "$@"\n'
