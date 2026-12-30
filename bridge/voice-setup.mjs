// `session-pager voice on|off|status`: puts the speech program and its model into the data folder, or
// takes them away. Nothing is there until the user asks for it: together they are over half a gigabyte.
//
// Two files, each from the address of its makers, pinned by size and SHA-256 (a file that differs in
// one byte is not used). Both are MIT: whisper.cpp of ggml-org, and the Whisper model of OpenAI in the
// form whisper.cpp reads. `--from <folder>` takes the same two files from a folder of this PC instead.
// Windows on x64 only: whisper.cpp publishes no ready-made program for macOS or Linux.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { isLink, removeTree } from './config.mjs'
import { MODEL, RATE, runProgram, voiceInstalled, voicePlaces, wavOf } from './voice.mjs'

export const PARTS = [
  { name: 'whisper-bin-x64.zip', bytes: 9_168_428, sha256: 'ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b',
    from: 'https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-x64.zip' },
  { name: MODEL, bytes: 574_041_195, sha256: '394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2',
    from: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo-q5_0.bin' },
]
// What is taken out of the zip: the program that writes speech down and what it loads. The zip holds
// some thirty more programs, which are not needed here.
const NEEDED = /^(whisper-cli\.exe|whisper\.dll|ggml(-[a-z0-9-]+)?\.dll)$/
const OURS = new Set([...PARTS.map((part) => part.name), 'ready.json', 'unpacked'])
// The names in the folder `voice` that this program did not put there (cli.mjs, notOurs: a folder of
// that name another program keeps is never deleted).
export const strangersInVoice = (names) => names.filter((name) => !NEEDED.test(name) && !OURS.has(name.replace(/\.part$/, '')))

const MB = (bytes) => Math.round(bytes / 1e6)
const TOTAL = PARTS.reduce((sum, part) => sum + part.bytes, 0)
export const VOICE_WORDS = {
  ko: {
    only: '말로 하기는 지금 Windows(x64)에서만 켤 수 있습니다.',
    what: [
      `안경에 대고 한 말을 이 PC에서 글로 받아쓰는 프로그램과 모델을 저장 폴더에 넣습니다(약 ${MB(TOTAL)} MB).`,
      ...PARTS.map((part) => `  ${part.name}  ${MB(part.bytes)} MB  ${part.from}`),
      "둘 다 MIT 라이선스입니다(whisper.cpp: ggml-org, Whisper 모델: OpenAI). 소리는 이 PC 밖으로 나가지 않고, 글은 안경에서 '이대로 보내기'를 고를 때만 그 Claude 세션으로 갑니다.",
    ],
    whatFrom: (folder) => `${folder}에 있는 두 파일을 씁니다.`,
    ask: '켤까요?',
    getting: (name, percent) => `  ${name} ${percent}%`,
    bad: (name) => `멈췄습니다: ${name}이(가) 정해 둔 파일과 다릅니다. 쓰지 않고 지웠습니다.`,
    failed: (why) => `켜지 못했습니다: ${why}`,
    trying: '이 PC에서 돌려 보는 중...',
    done: (seconds) => `켰습니다. 받아쓰는 데 한 번에 약 ${seconds}초 걸립니다. 안경의 할 일에 '말로 하기'가 30초 안에 나옵니다.`,
    slow: '이 PC에서는 많이 느립니다. 불편하면 session-pager voice off로 끄세요.',
    askOff: (folder) => `${folder}을 지웁니다(약 ${MB(TOTAL)} MB). 끌까요?`,
    strangers: (names) => `지우지 않았습니다. Session Pager가 넣지 않은 것이 있습니다: ${names}`,
    offDone: '껐습니다. 다시 켜기: session-pager voice on',
    cancelled: '멈췄습니다. 바꾼 것이 없습니다.',
    on: '말로 하기: 켜짐', off: '말로 하기: 꺼짐 (켜기: session-pager voice on)',
  },
  en: {
    only: 'Speaking can only be turned on on Windows (x64) for now.',
    what: [
      `This puts a program and a model into the data folder that write down on this PC what you say to the glasses (about ${MB(TOTAL)} MB).`,
      ...PARTS.map((part) => `  ${part.name}  ${MB(part.bytes)} MB  ${part.from}`),
      "Both are under the MIT license (whisper.cpp: ggml-org, the Whisper model: OpenAI). The sound never leaves this PC, and the text goes to that Claude session only when you pick 'Send this' on the glasses.",
    ],
    whatFrom: (folder) => `The two files in ${folder} are used.`,
    ask: 'Turn it on?',
    getting: (name, percent) => `  ${name} ${percent}%`,
    bad: (name) => `Stopped: ${name} is not the file it should be. It was not used, and it is deleted.`,
    failed: (why) => `Not turned on: ${why}`,
    trying: 'Trying it on this PC...',
    done: (seconds) => `On. Writing something down takes about ${seconds} s each time. 'Speak' appears in Actions on the glasses within 30 seconds.`,
    slow: 'That is slow on this PC. To turn it off: session-pager voice off',
    askOff: (folder) => `This deletes ${folder} (about ${MB(TOTAL)} MB). Turn it off?`,
    strangers: (names) => `Nothing was deleted. Session Pager did not put these there: ${names}`,
    offDone: 'Off. To turn it on again: session-pager voice on',
    cancelled: 'Stopped. Nothing was changed.',
    on: 'Speaking: on', off: 'Speaking: off (turn it on: session-pager voice on)',
  },
}
const SLOW_S = 10

class Bad extends Error {}
// A file into the folder, looked at on the way: exactly these bytes, or none.
async function fetchPart(part, target, source, tell) {
  const hash = createHash('sha256')
  let size = 0
  let said = 0
  const look = new Transform({
    transform(chunk, _, next) {
      size += chunk.length
      if (size > part.bytes) return next(new Bad(part.name))
      hash.update(chunk)
      const percent = Math.floor((size / part.bytes) * 10) * 10
      if (percent > said && (part.bytes > 50e6 || percent === 100)) tell((said = percent))
      next(null, chunk)
    },
  })
  const temp = `${target}.part`
  removeTree(temp)
  try {
    await pipeline(await source(part), look, createWriteStream(temp))
    if (size !== part.bytes || hash.digest('hex') !== part.sha256) throw new Bad(part.name)
    renameSync(temp, target)
  } catch (error) {
    removeTree(temp)
    throw error
  }
}
const fromWeb = async (part) => {
  const res = await fetch(part.from)
  if (!res.ok || !res.body) throw new Error(`${new URL(part.from).host} ${res.status}`)
  return Readable.fromWeb(res.body)
}
const fromFolder = (folder) => async (part) => createReadStream(join(folder, part.name))

// Windows has had its own tar, which reads zips, since 2018. By its full path: never one of another folder.
const unzip = (zip, into) => new Promise((ok, fail) => {
  const child = spawn(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'), ['-xf', zip, '-C', into], { windowsHide: true, stdio: 'ignore' })
  child.on('error', fail)
  child.on('close', (code) => (code === 0 ? ok() : fail(new Error(`tar ended with ${code}`))))
})
// One second of a low hum: how long a run takes here, or that the program does not run at all.
async function tryOut(dir) {
  const pcm = Buffer.alloc(RATE * 2)
  for (let i = 0; i < RATE; i += 1) pcm.writeInt16LE(Math.round(Math.sin(i / 20) * 1000), i * 2)
  const began = Date.now()
  await runProgram({ dir, ctx: 512, lang: 'ko' }).write(wavOf(pcm))
  return Date.now() - began
}

export async function voiceCommand({ what = 'status', dir, lang, from = null, out, confirm, platform = process.platform, arch = process.arch, parts = PARTS, web = fromWeb, unpack = unzip, trial = tryOut }) {
  const t = VOICE_WORDS[lang] ?? VOICE_WORDS.ko
  const places = voicePlaces(dir)
  if (what === 'on') {
    if (platform !== 'win32' || arch !== 'x64') return out(t.only), 1
    if (voiceInstalled(dir)) return out(t.on), 0
    for (const line of t.what) out(line)
    if (from) out(t.whatFrom(resolve(from)))
    if (!(await confirm(t.ask))) return out(t.cancelled), 0
    try {
      // A link in the folder's place would put half a gigabyte, and later a delete, somewhere else.
      if (isLink(places.folder)) throw new Error(`${places.folder} is a link`)
      mkdirSync(places.folder, { recursive: true, mode: 0o700 })
      removeTree(places.ready)
      for (const part of parts) await fetchPart(part, join(places.folder, part.name), from ? fromFolder(resolve(from)) : web, (percent) => out(t.getting(part.name, percent)))
      const box = join(places.folder, 'unpacked')
      removeTree(box)
      mkdirSync(box)
      const zip = join(places.folder, parts[0].name)
      await unpack(zip, box)
      const inside = join(box, 'Release')
      for (const name of readdirSync(inside)) {
        if (!NEEDED.test(name) || !lstatSync(join(inside, name)).isFile()) continue
        removeTree(join(places.folder, name))
        renameSync(join(inside, name), join(places.folder, name))
      }
      removeTree(box)
      removeTree(zip)
      out(t.trying)
      const ms = await trial(dir)
      writeFileSync(places.ready, `${JSON.stringify({ ok: true, at: new Date().toISOString(), parts: parts.map(({ name, sha256 }) => ({ name, sha256 })) }, null, 2)}\n`, { mode: 0o600 })
      out(t.done((ms / 1000).toFixed(1)))
      if (ms > SLOW_S * 1000) out(t.slow)
      return 0
    } catch (error) {
      out(error instanceof Bad ? t.bad(error.message) : t.failed(error?.cause?.code ?? error?.code ?? error?.message ?? error))
      return 1
    }
  }
  if (what === 'off') {
    if (!existsSync(places.folder)) return out(t.off), 0
    const strangers = isLink(places.folder) ? [places.folder] : strangersInVoice(readdirSync(places.folder))
    if (strangers.length) return out(t.strangers(strangers.slice(0, 5).join(', '))), 1
    if (!(await confirm(t.askOff(places.folder)))) return out(t.cancelled), 0
    try {
      removeTree(places.ready) // first: the bridge stops offering it, whatever cannot be deleted after
      removeTree(places.folder)
    } catch (error) {
      out(t.failed(error?.code ?? error?.message ?? error))
      return 1
    }
    out(t.offDone)
    return 0
  }
  out(voiceInstalled(dir) ? t.on : t.off)
  return 0
}
