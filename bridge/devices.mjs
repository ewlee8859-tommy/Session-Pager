// Paired phones (the installed plugin). Each phone makes its own Ed25519 key pair at pairing and
// keeps the private key; this PC keeps only the public key (bridge/phone-auth.mjs). So reading
// devices.json lets nobody sign for a phone, and nothing secret ever goes from this PC to the phone.
//
// Pairing: the owner asks this PC for a code (`session-pager pair`, a local-only call), reads the
// six digits from the PC screen and types them into the plugin's settings page on the phone.
// The code works once, for five minutes, and is thrown away after five wrong tries. Behind
// Tailscale Serve the bridge also requires the request to carry the owner's own Tailscale
// login (bridge/server.mjs), so a code overheard by someone else is not enough.
//
// Phones paired by 0.1 have only the SHA-256 of a key this PC made (`hash`). Such a phone cannot
// sign: the entry is dropped when the file is read, and the phone pairs again.
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writePrivate } from './config.mjs'
import { keyId, provesKey, publicKey } from './phone-auth.mjs'

export const CODE_MS = 5 * 60_000
export const CODE_TRIES = 5
export const MAX_DEVICES = 8
const MAX_NAME = 30

const sha = (text) => createHash('sha256').update(String(text)).digest()

export function cleanName(value) {
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim()
  return [...text].slice(0, MAX_NAME).join('') || 'phone'
}

export function createDevices({ dir, now = Date.now } = {}) {
  const file = join(dir, 'devices.json')
  let devices = []
  let dropped = 0 // entries from 0.1 (or broken) left out when the file was read
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    if (Array.isArray(saved)) {
      devices = saved.filter((d) => d && typeof d.id === 'string' && publicKey(d.pub ?? '') !== null)
      dropped = saved.length - devices.length
    }
  } catch {}
  // What a call is checked with: the key object, and the key id that names it in the header.
  const keys = new Map() // device id -> { id: key id, key }
  const keyOf = (d) => {
    let entry = keys.get(d.id)
    if (!entry) keys.set(d.id, (entry = { id: keyId(d.pub), key: publicKey(d.pub) }))
    return entry
  }
  let code = null // { digits, expiresAt, tries }
  let dirty = false

  function save() {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      writePrivate(file, `${JSON.stringify(devices, null, 2)}\n`)
      dirty = false
    } catch {}
  }
  if (dropped) save()

  // A new code replaces the old one: only the newest code shown on the PC works.
  function startPairing() {
    code = { digits: String(randomInt(0, 1_000_000)).padStart(6, '0'), expiresAt: now() + CODE_MS, tries: 0 }
    return { code: code.digits, expiresAt: code.expiresAt }
  }

  function pairingActive() {
    if (code && now() > code.expiresAt) code = null
    return code !== null
  }

  // { ok: true, device } or { ok: false, error }: 'no-code' (none asked for, expired, or used
  // up), 'wrong', 'full', 'key' (no public key, or the phone did not prove it holds its private
  // key: no try is counted, the code stays).
  function pair({ code: given, name, key, proof } = {}) {
    if (!pairingActive()) return { ok: false, error: 'no-code' }
    const digits = String(given ?? '').replace(/\D/g, '')
    if (!timingSafeEqual(sha(digits), sha(code.digits))) {
      code.tries += 1
      if (code.tries >= CODE_TRIES) code = null
      return { ok: false, error: 'wrong' }
    }
    const pub = typeof key === 'string' ? key : ''
    if (!provesKey(publicKey(pub), digits, proof)) return { ok: false, error: 'key' }
    if (devices.some((d) => d.pub === pub)) return { ok: false, error: 'key' } // that phone is here already
    code = null // one phone per code
    if (devices.length >= MAX_DEVICES) return { ok: false, error: 'full' }
    const device = { id: randomBytes(6).toString('hex'), name: cleanName(name), pub, createdAt: now(), lastSeen: now() }
    devices.push(device)
    save()
    return { ok: true, device: view(device) }
  }

  const view = ({ id, name, createdAt, lastSeen }) => ({ id, name, createdAt, lastSeen })

  // The device with this key id, and its key: { device, key } or null.
  function byKeyId(id) {
    for (const d of devices) {
      const entry = keyOf(d)
      if (entry.id === id) return { device: d, key: entry.key }
    }
    return null
  }

  // Remembers when a phone was last seen; written to disk at most once a minute (flush).
  function touch(device) {
    if (now() - device.lastSeen < 60_000) return
    device.lastSeen = now()
    dirty = true
  }

  function revoke(id) {
    const before = devices.length
    devices = devices.filter((d) => d.id !== id)
    keys.delete(id)
    if (devices.length === before) return false
    save()
    return true
  }

  return {
    startPairing, pairingActive, pair, byKeyId, touch, revoke,
    byId: (id) => devices.find((d) => d.id === id) ?? null, // a phone still paired, or null
    dropped: () => dropped,
    list: () => devices.map(view),
    flush: () => {
      if (dirty) save()
    },
  }
}
