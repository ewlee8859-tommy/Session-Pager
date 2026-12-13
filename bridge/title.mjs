// Session title from the session's own transcript. The desktop app writes the title it shows
// (or a /rename) as `{"type":"custom-title","customTitle":...}` lines and repeats them every
// few dozen entries, so the last ones sit near the end of the file. Hooks carry the title only
// on SessionStart and UserPromptSubmit; a session opened before the hooks were installed would
// otherwise stay nameless until its next prompt.
import { existsSync, readFileSync } from 'node:fs'
import { open } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { removeFile, writePrivate } from './config.mjs'

const TAIL_BYTES = 2 * 1024 * 1024 // transcripts reach hundreds of MB; titles repeat well within this
const TITLE_LINE = /"type":"(custom-title|agent-name)"/

// One folder however its letters are cased: Windows and macOS file systems ignore case
// (D:\Claude and d:\claude are one folder).
const FOLDS_CASE = process.platform === 'win32' || process.platform === 'darwin'
export function samePath(a, b) {
  const x = resolve(a)
  const y = resolve(b)
  return FOLDS_CASE ? x.toLowerCase() === y.toLowerCase() : x === y
}
const realHome = (home) => samePath(home, homedir())

// Claude Code's own folder: CLAUDE_CONFIG_DIR when it is set, else ~/.claude.
export const claudeDir = (env = process.env, home = homedir()) => resolve(env.CLAUDE_CONFIG_DIR || join(home, '.claude'))

// Only transcripts inside Claude's own folder are read (the hook input names the file).
export function claudeRoots(env = process.env) {
  return [env.CLAUDE_CONFIG_DIR, join(homedir(), '.claude')].filter(Boolean).map((p) => resolve(p))
}

// The folder whose settings.json the hooks went into, kept in the data folder when it is not
// ~/.claude: a bridge started at sign-in may not have CLAUDE_CONFIG_DIR, and still has to
// read that folder's transcripts. Only Claude Code's own folder is kept: a project's settings
// file given with --file is no place for the usage check to run in, nor for a later
// `uninstall` without --file to edit.
export const CLAUDE_DIR_FILE = 'claude-dir.json'

// Claude Code's own folder: the CLAUDE_CONFIG_DIR of this window (for the real home folder
// only), or a folder Claude Code has run in (it keeps its sessions in projects/, and its state
// in .claude.json there when the folder was moved).
export function isClaudeHome(dir, env = process.env, home = homedir()) {
  const folder = resolve(dir)
  if (realHome(home) && env.CLAUDE_CONFIG_DIR && samePath(folder, env.CLAUDE_CONFIG_DIR)) return true
  return existsSync(join(folder, 'projects')) || existsSync(join(folder, '.claude.json'))
}

// The record: { dir, files }. dir is the Claude folder setup used last (absent after a setup
// into ~/.claude). files lists every settings file other than ~/.claude's that install has put
// hooks in and no full uninstall has taken them out of yet (a second Claude folder, a project's
// file), so that `uninstall --purge` checks each one before it deletes the program. The record
// of the default data folder, which holds the program copy, also lists the files whose hooks run
// that copy with another data folder (install.mjs). broken: the record is there but could not be
// read, or is not one this program writes; it is then left as it is, and --purge refuses.
function readRecord(stateDir) {
  let text
  try {
    text = readFileSync(join(stateDir, CLAUDE_DIR_FILE), 'utf8')
  } catch (error) {
    return { dir: null, files: [], broken: error?.code !== 'ENOENT' }
  }
  const valid = (p) => typeof p === 'string' && isAbsolute(p)
  try {
    const record = JSON.parse(text)
    const { dir, files } = record
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw new Error('not a record')
    if ((dir != null && !valid(dir)) || (files !== undefined && !(Array.isArray(files) && files.every(valid)))) throw new Error('not a record')
    const all = [...(valid(dir) ? [join(dir, 'settings.json')] : []), ...(files ?? [])].map((p) => resolve(p))
    return { dir: valid(dir) ? resolve(dir) : null, files: all.filter((p, i) => all.findIndex((q) => samePath(q, p)) === i), broken: false }
  } catch {
    return { dir: null, files: [], broken: true }
  }
}
function writeRecord(stateDir, { dir, files }) {
  const record = join(stateDir, CLAUDE_DIR_FILE)
  if (!dir && !files.length) return removeFile(record)
  writePrivate(record, `${JSON.stringify({ ...(dir ? { dir } : {}), files }, null, 2)}\n`)
}

// Puts a settings file on record. null when it is there now; else why not, and the record is
// left as it was: { broken: true } when it could not be read (--purge then refuses), { error }
// with the code when it could not be written (install then changes nothing). A record that
// already says all of it is not written again (one that cannot be written then stops nothing).
export function rememberClaudeDir(stateDir, settingsFile, home = homedir(), env = process.env) {
  const dir = resolve(dirname(settingsFile))
  const file = resolve(settingsFile)
  const { dir: last, files, broken } = readRecord(stateDir)
  if (broken) return { broken: true }
  const usual = samePath(file, join(home, '.claude', 'settings.json'))
  // The Claude folder status and uninstall use from now on: none for ~/.claude, this one for
  // another Claude folder; a project's file is only listed, and the folder on record stays.
  const next = samePath(dir, join(home, '.claude')) ? null : isClaudeHome(dir, env, home) ? dir : last
  const sameDir = next === null || last === null ? next === last : samePath(next, last)
  if (sameDir && (usual || files.some((p) => samePath(p, file)))) return null
  try {
    writeRecord(stateDir, { dir: next, files: usual ? files : [file, ...files.filter((p) => !samePath(p, file))] })
    return null
  } catch (error) {
    return { error: error?.code ?? String(error) }
  }
}
// Only lists the file: the Claude folder on record stays (the record of the folder that holds
// the program copy, for a file whose hooks run that copy with another data folder). { added:
// true } when it was put on the list now, null when it was there already.
export function rememberSettingsFile(stateDir, settingsFile, home = homedir()) {
  const file = resolve(settingsFile)
  const { dir, files, broken } = readRecord(stateDir)
  if (broken) return { broken: true }
  if (samePath(file, join(home, '.claude', 'settings.json')) || files.some((p) => samePath(p, file))) return null
  try {
    writeRecord(stateDir, { dir, files: [file, ...files] })
    return { added: true }
  } catch (error) {
    return { error: error?.code ?? String(error) }
  }
}

// After a full uninstall from a file on record, that file leaves the record; when it was the
// settings.json of the folder setup used last, later commands start from ~/.claude (or
// CLAUDE_CONFIG_DIR) again. Only once nothing that uses this data folder is left in it
// (install.mjs checks that). A record that could not be read is left as it is.
export function forgetClaudeDir(stateDir, settingsFile) {
  try {
    const { dir, files, broken } = readRecord(stateDir)
    if (broken || !files.some((p) => samePath(p, settingsFile))) return
    const usual = dir && samePath(join(dir, 'settings.json'), settingsFile)
    writeRecord(stateDir, { dir: usual ? null : dir, files: files.filter((p) => !samePath(p, settingsFile)) })
  } catch {}
}
// Only takes the file off the list (see rememberSettingsFile).
export function forgetSettingsFile(stateDir, settingsFile) {
  try {
    const { dir, files, broken } = readRecord(stateDir)
    if (broken || !files.some((p) => samePath(p, settingsFile))) return
    writeRecord(stateDir, { dir, files: files.filter((p) => !samePath(p, settingsFile)) })
  } catch {}
}
export function savedClaudeDir(stateDir) {
  const { dir } = readRecord(stateDir)
  return dir ? [dir] : []
}
// Every settings file on record (see readRecord).
export const recordedSettings = (stateDir) => readRecord(stateDir).files
// The record, when it is there but could not be read; else null.
export const unreadableRecord = (stateDir) => (readRecord(stateDir).broken ? join(stateDir, CLAUDE_DIR_FILE) : null)

// The Claude folder whose settings.json setup, status and uninstall work on: CLAUDE_CONFIG_DIR
// when it is set (read for the real home folder only: a test's home never reaches it), else the
// folder setup put the hooks in last time (claude-dir.json), else ~/.claude. So `uninstall` from
// a window without the variable still finds the hooks it has to take out.
export function claudeSettingsDir(stateDir, env = process.env, home = homedir()) {
  if (realHome(home) && env.CLAUDE_CONFIG_DIR) return resolve(env.CLAUDE_CONFIG_DIR)
  return savedClaudeDir(stateDir)[0] ?? resolve(join(home, '.claude'))
}

// The environment for a Claude command the bridge runs (the usage check): CLAUDE_CONFIG_DIR as
// setup saw it, when the bridge was started without it (at sign-in, say).
export function claudeEnv(stateDir, env = process.env) {
  if (env.CLAUDE_CONFIG_DIR) return env
  const [saved] = savedClaudeDir(stateDir)
  return saved ? { ...env, CLAUDE_CONFIG_DIR: saved } : env
}

export function allowedTranscript(path, roots = claudeRoots()) {
  if (typeof path !== 'string' || !path.endsWith('.jsonl')) return false
  const full = resolve(path)
  return roots.some((root) => full.toLowerCase().startsWith(`${root}${sep}`.toLowerCase()))
}

// The last title line in the text, or null. The first line of a tail may be cut: it is skipped.
export function lastTitle(text, cut = true) {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= (cut ? 1 : 0); i -= 1) {
    if (!TITLE_LINE.test(lines[i])) continue
    try {
      const entry = JSON.parse(lines[i])
      const title = entry.customTitle ?? entry.agentName
      if (typeof title === 'string' && title.trim()) return title.trim()
    } catch {
      // a line being written right now; look further up
    }
  }
  return null
}

export async function transcriptTitle(path, roots = claudeRoots()) {
  if (!allowedTranscript(path, roots)) return null
  let file
  try {
    file = await open(path, 'r')
    const { size } = await file.stat()
    const length = Math.min(size, TAIL_BYTES)
    const buffer = Buffer.alloc(length)
    await file.read(buffer, 0, length, size - length)
    return lastTitle(buffer.toString('utf8'), size > length)
  } catch {
    return null
  } finally {
    await file?.close()
  }
}
