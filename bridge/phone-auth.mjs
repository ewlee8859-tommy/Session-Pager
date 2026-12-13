// How a paired phone proves itself on every call, without this PC ever holding what it signs with.
//
// At pairing the phone makes its own Ed25519 key pair (src/ed25519.ts) and gives this PC only the
// public key, with a signature over the pairing code that shows it holds the private one. From
// then on it signs every call:
//
//   x-aw-auth: v1 <key id> <challenge> <counter> <signature>
//   signature = Ed25519(the phone's private key,
//               "session-pager v1" \n METHOD \n target \n challenge \n counter \n SHA-256(body))
//   key id    = the first 16 hex digits of SHA-256(public key)
//
// This PC keeps public keys only (bridge/devices.mjs): a copy of devices.json lets nobody sign,
// and a program that took this PC's port while the bridge was off gets signatures it cannot use
// again. The key id tells two refusals apart: a phone this PC does not know gets 401
// { error: 'pairing key' } (it shows "pair again" and keeps its key), a known phone whose
// signature does not match gets 401 { error: 'signature' } (something changed the call on its
// way; the key stays).
//
// Challenges keep nothing in memory until they are used: GET /api/hello hands out a random value
// with the time, sealed with a secret that only this bridge run knows. One is good for 12 hours
// and until the bridge restarts. The counters a phone used with one are remembered only after its
// signature checked out, and each counts once; then the phone asks for a new challenge
// (401 { error: 'challenge' }) and signs again. Calling /api/hello any number of times stores
// nothing and pushes out nobody's challenge.
import { createHash, createHmac, createPrivateKey, createPublicKey, randomBytes, sign, timingSafeEqual, verify } from 'node:crypto'

export const AUTH_HEADER = 'x-aw-auth'
export const AUTH_VERSION = 'v1'
const SIGNED_AS = 'session-pager v1'
const PAIRED_AS = 'session-pager pair'
// A challenge is refused this long after it was given out (the phone then asks for a new one).
export const CHALLENGE_LIFE_MS = 12 * 60 * 60_000
// Challenges whose used counters are remembered at once (only phones with a good signature add
// one). When one has to go, every challenge given out up to its time is refused from then on.
export const CHALLENGE_MAX = 64
// A counter more than this far below the highest one used with a challenge counts as used.
export const COUNTER_WINDOW = 1024
// The highest counter a challenge takes; then the phone asks for a new challenge.
export const CHALLENGE_USES = 20_000

const sha256 = (data) => createHash('sha256').update(data).digest()
const SPKI = Buffer.from('302a300506032b6570032100', 'hex') // Ed25519 public key, DER, before the 32 bytes
const PKCS8 = Buffer.from('302e020100300506032b657004220420', 'hex') // Ed25519 private key, DER

// A phone's public key (32 bytes, or its 64 hex digits) as Node's key object; null when it is none.
export function publicKey(raw) {
  const bytes = typeof raw === 'string' ? (/^[0-9a-f]{64}$/.test(raw) ? Buffer.from(raw, 'hex') : null) : raw
  if (!bytes || bytes.length !== 32) return null
  try {
    return createPublicKey({ key: Buffer.concat([SPKI, bytes]), format: 'der', type: 'spki' })
  } catch {
    return null
  }
}

export const keyId = (raw) => sha256(typeof raw === 'string' ? Buffer.from(raw, 'hex') : raw).toString('hex').slice(0, 16)

// A key pair from a 32-byte private key: what the phone does (src/sign.ts). The bridge uses it
// for the development key; tests and tools use it to play the phone.
export function phoneKeyPair(seed = randomBytes(32)) {
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8, seed]), format: 'der', type: 'pkcs8' })
  const raw = createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(SPKI.length)
  return { seed, privateKey, publicKey: Buffer.from(raw), id: keyId(raw) }
}

// The development key (the QR link of a development build) signs as a phone whose private key is
// made from it, the same way on both sides (src/sign.ts, devSigner).
export const devSeed = (key) => sha256(`session-pager dev\n${key}`)

export function signedText(method, target, challenge, counter, body = '') {
  return `${SIGNED_AS}\n${String(method).toUpperCase()}\n${target}\n${challenge}\n${counter}\n${sha256(body).toString('hex')}`
}

export function authHeader(pair, method, target, challenge, counter, body = '') {
  const signature = sign(null, Buffer.from(signedText(method, target, challenge, counter, body)), pair.privateKey).toString('hex')
  return `${AUTH_VERSION} ${pair.id} ${challenge} ${counter} ${signature}`
}

// { keyId, challenge, counter, signature } or null.
export function parseAuth(value) {
  const m = /^v1 ([0-9a-f]{16}) ([0-9a-f]{64}) ([1-9][0-9]{0,9}) ([0-9a-f]{128})$/.exec(typeof value === 'string' ? value : '')
  if (!m || Number(m[3]) > CHALLENGE_USES) return null
  return { keyId: m[1], challenge: m[2], counter: Number(m[3]), signature: m[4] }
}

export function verifySignature(key, method, target, auth, body = '') {
  try {
    return verify(null, Buffer.from(signedText(method, target, auth.challenge, auth.counter, body)), key, Buffer.from(auth.signature, 'hex'))
  } catch {
    return false
  }
}

// At pairing: the phone signs the code it was given, so the public key it sends is one it holds.
export const pairingText = (code) => `${PAIRED_AS}\n${code}`
export const pairingProof = (pair, code) => sign(null, Buffer.from(pairingText(code)), pair.privateKey).toString('hex')
export function provesKey(key, code, proof) {
  if (!key || typeof proof !== 'string' || !/^[0-9a-f]{128}$/.test(proof)) return false
  try {
    return verify(null, Buffer.from(pairingText(code)), key, Buffer.from(proof, 'hex'))
  } catch {
    return false
  }
}

// The challenges' own clock: the time this program started plus the time since, never the wall
// clock. A clock set back (a time-sync correction) would otherwise refuse new challenges as
// older than the floor below, and one set forward and back again could bring back a challenge
// whose used counters were forgotten.
const STARTED = Date.now() - performance.now()
const steadyNow = () => STARTED + performance.now()

export function createChallenges({ now = steadyNow, secret = randomBytes(32) } = {}) {
  const used = new Map() // challenge -> { issued, top, seen: Set<counter> }, the one used longest ago first
  let floor = -1 // a challenge given out at or before this time is refused

  const seal = (head) => createHmac('sha256', secret).update(head).digest().subarray(0, 16)

  // 32 bytes: 8 random, the time in ms (8), and 16 of the seal.
  function issue() {
    const head = Buffer.alloc(16)
    randomBytes(8).copy(head)
    head.writeBigUInt64BE(BigInt(Math.max(0, Math.floor(now()))), 8)
    return Buffer.concat([head, seal(head)]).toString('hex')
  }

  // When the challenge was given out by this bridge and is still good, else null.
  function issuedAt(challenge) {
    if (typeof challenge !== 'string' || !/^[0-9a-f]{64}$/.test(challenge)) return null
    const bytes = Buffer.from(challenge, 'hex')
    if (!timingSafeEqual(seal(bytes.subarray(0, 16)), bytes.subarray(16))) return null
    const at = Number(bytes.readBigUInt64BE(8))
    const t = now()
    return at <= floor || at > t + 60_000 || t - at > CHALLENGE_LIFE_MS ? null : at
  }

  const spent = (entry, counter) => counter <= entry.top - COUNTER_WINDOW || entry.seen.has(counter)

  // Before the signature is checked (and before the body is read): stores nothing.
  function fresh(challenge, counter) {
    if (!Number.isInteger(counter) || counter < 1 || counter > CHALLENGE_USES || issuedAt(challenge) === null) return false
    const entry = used.get(challenge)
    return !entry || !spent(entry, counter)
  }

  // After the signature checked out: true and the counter spent, or false.
  function take(challenge, counter) {
    if (!fresh(challenge, counter)) return false
    let entry = used.get(challenge)
    if (entry) used.delete(challenge) // back to the end: used last
    else entry = { issued: issuedAt(challenge), top: 0, seen: new Set() }
    used.set(challenge, entry)
    if (counter > entry.top) {
      entry.top = counter
      for (const old of entry.seen) if (old <= counter - COUNTER_WINDOW) entry.seen.delete(old)
    }
    entry.seen.add(counter)
    trim()
    return true
  }

  function trim() {
    const t = now()
    for (const [challenge, entry] of used) {
      if (t - entry.issued <= CHALLENGE_LIFE_MS) continue
      used.delete(challenge)
      floor = Math.max(floor, entry.issued) // (it ran out anyway; whatever the clock does, it stays out)
    }
    while (used.size > CHALLENGE_MAX) {
      const [challenge, entry] = used.entries().next().value
      used.delete(challenge)
      floor = Math.max(floor, entry.issued) // what it remembered is gone: nothing that old counts
    }
  }

  return { issue, fresh, take, size: () => used.size }
}
