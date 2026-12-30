// Speech from the glasses, written down on this PC (owner 2026-12-28 00:35: "말하기만 쓸모있다").
//
// The plugin opens the glasses' microphone while its listening page is on screen and passes the
// sound on in pieces of about a second. Nothing leaves this PC: a speech program (whisper.cpp) that
// `session-pager voice on` put into the data folder writes it down. The wearer reads the text, and
// only a tap on '이대로 보내기' sends it to the session, by its id: the phone never sends a text.
//
//  - A run of the program is started with the talking, so that it has read its model (about a second)
//    when the sound ends. No server, no port, nothing kept in memory after.
//  - A long talk is cut where the wearer paused, and the first part is written down while they talk on.
//    The program looks at 30 seconds at a time: given more at once it left out what was said around
//    the 30th second, a whole sentence of it, in both languages (synthetic speech, 2026-12-30).
//  - The sound is held in memory and handed over on the program's standard input. It is never written
//    to a file, and neither the sound nor the text goes to a log: only lengths and times do.
//  - Silence is not handed over. The program writes words nobody said for it ("네" once, 2026-12-28).
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { availableParallelism, constants, setPriority } from 'node:os'
import { join } from 'node:path'

export const RATE = 16_000 // samples a second, 16 bits each, one channel: what the glasses give
const BYTES_A_SECOND = RATE * 2
// How long one may talk is set on the phone (config.mjs, TALK_SECONDS); the glasses are told with the
// start and stop by themselves. A little more is taken here: the last piece may go over.
const OVER_S = 2
// How long the text may be, in UTF-16 units: what the line to a session has room for next to its fixed
// words (i18n.mjs, MAX_LINE; the English ones take 320). English at a brisk pace is 15 a second, 600 in
// the longest talk; the owner spoke 108 Korean letters in 22 seconds.
export const MAX_SPOKEN = 660
const IDLE_MS = 15_000 // no piece for this long: the phone went away
const PROGRAM_MS = 60_000
const KEEP_MS = 10 * 60_000 // how long a text waits for the wearer's tap

// --- Which part of the sound is speech -----------------------------------------------------------
// By loudness, in pieces of 0.1 s. In the owner's takes (2026-12-28, a quiet room) speech reached 0.2
// to 0.48 and the room stayed near 0.01. Fitted to those eight takes: noise and other rooms are open.
export const LOUD = 0.04
const PIECE = (RATE / 10) * 2 // bytes
const MIN_LOUD = 2 // fewer loud pieces than this are a click, not a word
const ROOM = 3 // pieces kept before the first loud one and after the last

export function loudness(pcm, piece = PIECE) {
  const out = []
  for (let at = 0; at + piece <= pcm.length; at += piece) {
    let sum = 0
    for (let i = at; i < at + piece; i += 2) sum += pcm.readInt16LE(i) ** 2
    out.push(Math.sqrt(sum / (piece / 2)) / 32768)
  }
  return out
}

// The sound from the first word to the last, or null when nobody spoke.
export function speechPart(pcm) {
  const levels = loudness(pcm)
  const loud = levels.flatMap((level, i) => (level >= LOUD ? [i] : []))
  if (loud.length < MIN_LOUD) return null
  const end = loud.at(-1) + 1 + ROOM
  return pcm.subarray(Math.max(0, loud[0] - ROOM) * PIECE, end < levels.length ? end * PIECE : pcm.length) // (the last bit, too short for a piece, stays)
}

export function wavOf(pcm) {
  const head = Buffer.alloc(44)
  head.write('RIFF', 0)
  head.writeUInt32LE(36 + pcm.length, 4)
  head.write('WAVEfmt ', 8)
  head.writeUInt32LE(16, 16)
  head.writeUInt16LE(1, 20)
  head.writeUInt16LE(1, 22)
  head.writeUInt32LE(RATE, 24)
  head.writeUInt32LE(BYTES_A_SECOND, 28)
  head.writeUInt16LE(2, 32)
  head.writeUInt16LE(16, 34)
  head.write('data', 36)
  head.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([head, pcm])
}

// What the program wrote, as it will be shown and sent: one line, the same changes sayText would make,
// so that the wearer reads exactly what the session gets. { text } or { why }: 'quiet' (nothing, or only
// a remark like "[음악]"), 'long' (over what a sent line holds: cutting it could turn its meaning round).
export function spokenText(raw) {
  const text = String(raw ?? '').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\ufeff]/g, ' ').replace(/\s+/g, ' ').replace(/"/g, "'").trim()
  if (!/[\p{L}\p{N}]/u.test(text) || /^[[(（【][^\])）】]*[\])）】]\.?$/u.test(text)) return { why: 'quiet' }
  return text.length > MAX_SPOKEN ? { why: 'long' } : { text }
}

// --- The program ---------------------------------------------------------------------------------
export const VOICE_FOLDER = 'voice'
export const PROGRAM = process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli'
export const MODEL = 'ggml-large-v3-turbo-q5_0.bin'
export const READY_FILE = 'ready.json' // written last by `voice on`, once every file was checked
export const voicePlaces = (dir) => {
  const folder = join(dir, VOICE_FOLDER)
  return { folder, program: join(folder, PROGRAM), model: join(folder, MODEL), ready: join(folder, READY_FILE) }
}
export function voiceInstalled(dir) {
  const places = voicePlaces(dir)
  try {
    const { ok } = JSON.parse(readFileSync(places.ready, 'utf8'))
    return ok === true && existsSync(places.program) && existsSync(places.model)
  } catch {
    return false
  }
}

// How much sound the program looks at (its audio_ctx, 50 to a second). A run costs as much as it looks
// at, however short the words are: all of its 30 seconds take about 10 s on a laptop, these 3 to 7.
// Below 512 it said things twice, and it wants about 2 s of room after the words (tried 2026-12-27).
const LOOKS = [{ ctx: 512, ms: 8000 }, { ctx: 768, ms: 13_000 }, { ctx: 1152, ms: 21_000 }]
const bytesOf = (ms) => (ms / 1000) * BYTES_A_SECOND
const MOST = bytesOf(LOOKS.at(-1).ms)
export const contextFor = (bytes) => (LOOKS.find((look) => bytes <= bytesOf(look.ms)) ?? LOOKS.at(-1)).ctx

// Where a talk is cut (bytes), or null while it need not be: once there are 12 seconds of it, in the middle
// of the longest pause after the 8th (the later one of two alike), so that the first part is written down
// while the wearer talks on. Somebody who does not pause is cut only when the talk is longer than a run
// looks at: in the longest gap between two words, or where it is quietest. Looked at in steps of 0.02 s:
// a voice that reads on without a pause leaves gaps of 0.14 s between phrases.
const STEP = PIECE / 5 // bytes
const PAUSE = 25 // steps
const GAP = 5
export function cutAt(pcm) {
  if (pcm.length < bytesOf(12_000)) return null
  const over = pcm.length > MOST
  const levels = loudness(pcm.subarray(0, MOST - bytesOf(500)), STEP)
  const from = bytesOf(8000) / STEP
  let best = { long: over ? GAP : PAUSE, at: null }
  for (let i = from, start = from; i <= levels.length; i += 1) {
    if (i < levels.length && levels[i] < LOUD) continue
    if (i - start >= best.long) best = { long: i - start, at: start + Math.floor((i - start) / 2) }
    start = i + 1
  }
  if (best.at !== null || !over) return best.at === null ? null : best.at * STEP
  const around = (i) => levels.slice(i - 2, i + 3).reduce((sum, level) => sum + level)
  let at = from
  for (let i = from; i < levels.length - 2; i += 1) if (around(i) <= around(at)) at = i
  return at * STEP
}

// One run. write(wav): the text it wrote down; kill(): not needed after all.
export function runProgram({ dir, ctx, lang }) {
  const places = voicePlaces(dir)
  const threads = Math.max(2, Math.min(8, availableParallelism() - 2))
  // -otxt with '-f -' writes the text to standard output.
  const child = spawn(places.program, ['-m', places.model, '-l', lang, '-t', String(threads), '-ac', String(ctx), '-nt', '-np', '-otxt', '-f', '-'],
    { cwd: places.folder, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  // Somebody waits for it with the glasses on: before the work that runs on by itself. With other sessions'
  // tests on the PC it was 1 to 2 s faster of 10 (2026-12-30).
  try {
    setPriority(child.pid, constants.priority.PRIORITY_ABOVE_NORMAL)
  } catch {}
  let out = ''
  child.stdout.setEncoding('utf8').on('data', (text) => {
    if (out.length < 100_000) out += text
  })
  child.stdin.on('error', () => {}) // it ended first: 'close' says so
  const done = new Promise((ok, fail) => {
    child.on('error', fail)
    child.on('close', (code) => (code === 0 ? ok(out) : fail(new Error(`the speech program ended with ${code}`))))
  })
  done.catch(() => {})
  return {
    write(wav) {
      child.stdin.end(wav)
      return done
    },
    kill: () => void child.kill(),
  }
}

// --- Somebody talks ------------------------------------------------------------------------------
// One at a time: there is one wearer, and a new start takes the place of one the phone lost.
export function createVoice({ dir, installed = () => voiceInstalled(dir), run = runProgram, lang = () => 'ko', log = () => {}, seconds = () => 20, now = Date.now, idleMs = IDLE_MS, programMs = PROGRAM_MS } = {}) {
  let talk = null
  const texts = new Map() // id -> { sessionId, entry, text, timer }: written down, waiting for the tap

  function begin(ctx) {
    try {
      return { ctx, ...run({ dir, ctx, lang: lang() }) }
    } catch (error) {
      log(`voice: the speech program did not start (${error.code ?? error.message})`)
      return null
    }
  }
  function drop(why) {
    if (!talk) return
    clearTimeout(talk.timer)
    stop(talk)
    if (why) log(`voice ${talk.sessionId.slice(0, 8)} ${why}`)
    talk = null
  }
  const stop = (it) => {
    for (const program of [it.program, ...it.parts.map((part) => part.program)]) program?.kill()
  }
  // The program that waits for the sound looks as far as that sound goes, or another takes its place.
  function ready(it, bytes) {
    const ctx = contextFor(bytes)
    if (it.program && it.program.ctx >= ctx) return
    it.program?.kill()
    it.program = begin(ctx)
  }
  // One part of a talk goes to the program that waits, after the parts before it: one works at a time.
  function writeDown(it, sound) {
    ready(it, sound.length)
    const program = it.program
    it.program = null
    const before = it.parts.at(-1)?.done
    const write = () => program.write(wavOf(sound))
    const done = !program ? Promise.reject(new Error('no program')) : before ? before.then(write) : write()
    done.catch(() => {}) // end() says so
    it.parts.push({ program, done })
    it.spoken += sound.length
  }
  const watch = (it) => {
    clearTimeout(it.timer)
    it.timer = setTimeout(() => talk === it && drop('no sound came any more'), idleMs)
    it.timer.unref?.()
  }

  // entry: the ended turn the glasses showed. The text goes to that turn of that session or nowhere.
  function start(sessionId, entry) {
    if (!installed()) return { status: 409, error: 'not ready' }
    drop('started again')
    const id = randomBytes(9).toString('base64url')
    const most = seconds()
    // tail: the sound no part has yet; parts: those given to a program; spoken: bytes of speech in them.
    talk = { id, sessionId, entry, count: 0, tail: [], parts: [], spoken: 0, bytes: 0, max: (most + OVER_S) * BYTES_A_SECOND, program: begin(LOOKS[0].ctx), timer: null, ended: false }
    watch(talk)
    return { status: 200, id, seconds: most }
  }

  // Piece number n (0, 1, ...), as they were heard.
  function add(id, n, pcm) {
    if (talk?.id !== id || talk.ended) return { status: 404, error: 'gone' }
    if (Number.isInteger(n) && n >= 0 && n < talk.count) return { status: 200 } // here already: the phone did not hear the answer
    if (n !== talk.count || !pcm.length || pcm.length % 2) return { status: 400, error: 'piece' }
    if (talk.bytes + pcm.length > talk.max) return { status: 413, error: 'long' }
    talk.count += 1
    talk.tail.push(pcm)
    talk.bytes += pcm.length
    watch(talk)
    const part = speechPart(Buffer.concat(talk.tail))
    if (!part) return { status: 200 }
    const at = cutAt(part)
    if (at === null) ready(talk, part.length) // it gets ready while the talking goes on
    else {
      writeDown(talk, speechPart(part.subarray(0, at)) ?? part.subarray(0, at))
      talk.tail = [part.subarray(at)]
      ready(talk, part.length - at)
    }
    return { status: 200 }
  }

  // The talking is over (count: how many pieces there were). { status, text } or { status, why }:
  // 'quiet', 'long' (spokenText), 'lost' (a piece is missing), 'failed' (the program).
  async function end(id, count) {
    if (talk?.id !== id || talk.ended) return { status: 404, error: 'gone' }
    const it = talk
    it.ended = true
    clearTimeout(it.timer)
    const answer = (why) => {
      if (talk === it) drop()
      else stop(it)
      log(`voice ${it.sessionId.slice(0, 8)} ${why} of ${(it.bytes / BYTES_A_SECOND).toFixed(1)}s`)
      return { status: 200, why }
    }
    if (count !== it.count) return answer('lost')
    const part = speechPart(Buffer.concat(it.tail))
    it.tail = []
    if (part) writeDown(it, part)
    else it.program?.kill() // (nothing was said after the last pause)
    if (!it.parts.length) return answer('quiet')
    const began = now()
    let raw
    let limit = null
    try {
      raw = await Promise.race([
        Promise.all(it.parts.map((one) => one.done)),
        new Promise((_, fail) => (limit = setTimeout(() => fail(new Error('no answer in time')), programMs))),
      ])
    } catch (error) {
      if (talk !== it) return { status: 404, error: 'gone' } // left meanwhile: its program was stopped
      log(`voice: ${error.code ?? error.message}`)
      return answer('failed')
    } finally {
      clearTimeout(limit)
    }
    if (talk !== it) return { status: 404, error: 'gone' }
    talk = null
    // A part in which nothing was heard adds nothing.
    const { text, why } = raw.length === 1 ? spokenText(raw[0]) : spokenText(raw.filter((one) => spokenText(one).why !== 'quiet').join(' '))
    log(`voice ${it.sessionId.slice(0, 8)} speech=${(it.spoken / BYTES_A_SECOND).toFixed(1)}s${it.parts.length > 1 ? ` parts=${it.parts.length}` : ''} took=${now() - began}ms ${why ?? `characters=${[...text].length}`}`)
    if (why) return { status: 200, why }
    const timer = setTimeout(() => texts.delete(id), KEEP_MS)
    timer.unref?.()
    texts.clear() // (only the newest is on the glasses)
    texts.set(id, { sessionId: it.sessionId, entry: it.entry, text, timer })
    return { status: 200, text }
  }

  // The wearer left the page, or says it again.
  function cancel(id) {
    if (talk?.id === id) drop('left')
    texts.delete(id)
    return { status: 200 }
  }

  // The text the wearer tapped to send, once, and only for the turn it was spoken to.
  function take(id, sessionId, entry) {
    const it = texts.get(id)
    if (!it || it.sessionId !== sessionId || it.entry !== entry) return null
    clearTimeout(it.timer)
    texts.delete(id)
    return it.text
  }

  return { installed, start, add, end, cancel, take, busy: () => talk !== null, close: () => (drop(), texts.clear()) }
}
