import { randomInt } from 'node:crypto'
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'

import { join } from 'pathe'

import { debug } from '../../utils/logger'
import { clientKey } from './ip'
import { hashSecret, randomSecret, safeEqual } from './store'

/** How long an access code is valid. */
const CODE_TTL_MS = 5 * 60_000
/** Wrong codes that end a request. */
export const MAX_TRIES = 5
/** Wrong codes in an hour that pause the access codes of the client that typed them. */
export const MAX_CLIENT_FAILURES = 10
/** Wrong codes in an hour, across all clients, that pause every access code. */
export const MAX_FAILURES = 60
const FAILURE_WINDOW_MS = 60 * 60_000

/** Letters and digits that cannot be mistaken for one another (no 0/O, 1/I/L). */
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const CODE_LENGTH = 4

const MAX_PENDING = 20
const MAX_PENDING_PER_IP = 3

/** Wrong codes kept in memory: enough to tell how many each recent client typed. */
const MAX_STORED_FAILURES = 1000

const FAILURE_FILE_RE = /^(\d+)\.jsonl$/

export interface CodeRequest {
  /** Identifies the request in terminal notices, without revealing its secret. */
  id: string
  code: string
  ip: string
  /** Short description of the device: browser and platform. */
  label: string
  expires: number
  tries: number
}

export type VerifyResult
  = | { status: 'approved', request: CodeRequest }
    | { status: 'wrong', remaining: number, paused: boolean, request: CodeRequest }
    | { status: 'unknown' }
    | { status: 'paused', request: CodeRequest }

interface Failure {
  /** Tells failures apart when several processes record them in one file. */
  id: string
  time: number
  /** {@link clientKey} of the address the request was made from. */
  client: string
}

/**
 * Access requests from browsers. Each gets a 4-character code, shown in the
 * dev server's terminal only, and a secret the browser keeps: a code is only
 * accepted along with its secret. A request has 5 tries. 10 wrong codes an
 * hour pause the codes of the client that typed them, and 60 wrong codes an
 * hour, across all clients, pause every code.
 *
 * Wrong codes are appended to a file per hour in `failuresDir`, so that
 * restarting the dev server does not start the count again, and processes
 * serving at the same time during a handover count each other's.
 */
export class AccessCodes {
  #requests = new Map<string, CodeRequest>()
  #failures: Failure[]
  #failuresDir?: string

  constructor(options: { failuresDir?: string } = {}) {
    this.#failuresDir = options.failuresDir
    this.#failures = this.#loadFailures()
  }

  /**
   * Until when wrong codes paused the access codes of the client at `ip`, or
   * every access code without one, if they did.
   */
  pausedUntil(ip?: string): number | undefined {
    const now = Date.now()
    this.#failures = this.#failures.filter(failure => failure.time + FAILURE_WINDOW_MS > now)
    const ends: number[] = []
    if (this.#failures.length >= MAX_FAILURES) {
      ends.push(this.#failures.at(-MAX_FAILURES)!.time + FAILURE_WINDOW_MS)
    }
    if (ip !== undefined) {
      const client = clientKey(ip)
      const own = this.#failures.filter(failure => failure.client === client)
      if (own.length >= MAX_CLIENT_FAILURES) {
        ends.push(own.at(-MAX_CLIENT_FAILURES)!.time + FAILURE_WINDOW_MS)
      }
    }
    return ends.length
      ? Math.max(...ends)
      : undefined
  }

  /** A new request, or `undefined` when codes are paused or too many requests are pending. */
  create(ip: string, label: string): { secret: string, request: CodeRequest } | undefined {
    this.#prune()
    this.#mergeFailures()
    const client = clientKey(ip)
    let fromIP = 0
    for (const request of this.#requests.values()) {
      if (clientKey(request.ip) === client) {
        fromIP++
      }
    }
    if (this.pausedUntil(ip) || this.#requests.size >= MAX_PENDING || fromIP >= MAX_PENDING_PER_IP) {
      return undefined
    }
    const secret = randomSecret()
    const code = Array.from({ length: CODE_LENGTH }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('')
    const hash = hashSecret(secret)
    const request: CodeRequest = {
      id: hash.slice(0, 16),
      code,
      ip,
      label,
      expires: Date.now() + CODE_TTL_MS,
      tries: 0,
    }
    this.#requests.set(hash, request)
    return { secret, request }
  }

  /** Check a code typed for the request of `secret`. The try is counted before comparing. */
  verify(secret: string, code: string): VerifyResult {
    this.#prune()
    this.#mergeFailures()
    const hash = hashSecret(secret)
    const request = this.#requests.get(hash)
    if (!request) {
      return { status: 'unknown' }
    }
    if (this.pausedUntil(request.ip)) {
      return { status: 'paused', request }
    }
    request.tries++
    if (safeEqual(normalizeCode(code), request.code)) {
      this.#requests.delete(hash)
      return { status: 'approved', request }
    }
    const failure: Failure = {
      id: randomInt(2 ** 47).toString(36),
      time: Date.now(),
      client: clientKey(request.ip),
    }
    this.#failures.push(failure)
    this.#saveFailure(failure)
    const paused = !!this.pausedUntil(request.ip)
    if (paused || request.tries >= MAX_TRIES) {
      this.#requests.delete(hash)
    }
    return {
      status: 'wrong',
      remaining: paused
        ? 0
        : MAX_TRIES - request.tries,
      paused,
      request,
    }
  }

  delete(secret: string): void {
    this.#requests.delete(hashSecret(secret))
  }

  #prune(): void {
    const now = Date.now()
    for (const [hash, request] of this.#requests) {
      if (request.expires <= now) {
        this.#requests.delete(hash)
      }
    }
  }

  #loadFailures(): Failure[] {
    const dir = this.#failuresDir
    if (!dir) {
      return []
    }
    let names: string[]
    try {
      names = readdirSync(dir)
    }
    catch {
      return []
    }
    const now = Date.now()
    const failures: Failure[] = []
    for (const name of names) {
      const match = FAILURE_FILE_RE.exec(name)
      if (!match) {
        continue
      }
      // Nothing is appended to a file whose hour has passed, so removing it cannot lose a wrong code.
      if (Number(match[1]) < Math.floor(now / FAILURE_WINDOW_MS) - 1) {
        try {
          rmSync(join(dir, name), { force: true })
        }
        catch (error) {
          debug('Could not remove wrong access codes of an hour long past:', error)
        }
        continue
      }
      let text: string
      try {
        text = readFileSync(join(dir, name), 'utf8')
      }
      catch {
        continue
      }
      for (const line of text.split('\n')) {
        let entry: Partial<Failure> | undefined
        try {
          entry = line
            ? JSON.parse(line)
            : undefined
        }
        catch {
          continue
        }
        if (typeof entry?.id === 'string' && typeof entry.time === 'number' && typeof entry.client === 'string' && entry.time <= now && entry.time + FAILURE_WINDOW_MS > now) {
          failures.push({ id: entry.id, time: entry.time, client: entry.client })
        }
      }
    }
    return failures.sort((a, b) => a.time - b.time).slice(-MAX_STORED_FAILURES)
  }

  #mergeFailures(): void {
    if (!this.#failuresDir) {
      return
    }
    const known = new Set(this.#failures.map(failure => failure.id))
    const added = this.#loadFailures().filter(failure => !known.has(failure.id))
    if (added.length) {
      this.#failures = [
        ...this.#failures,
        ...added,
      ].sort((a, b) => a.time - b.time)
    }
  }

  /** Append a wrong code to its hour's file, which no other process rewrites. */
  #saveFailure(failure: Failure): void {
    const dir = this.#failuresDir
    if (!dir) {
      return
    }
    try {
      mkdirSync(dir, { recursive: true })
      appendFileSync(join(dir, `${Math.floor(failure.time / FAILURE_WINDOW_MS)}.jsonl`), `\n${JSON.stringify(failure)}\n`, { mode: 0o600 })
    }
    catch (error) {
      debug('Could not record a wrong access code:', error)
    }
  }
}

/** A typed code: case-insensitive, without spaces and dashes. */
export function normalizeCode(code: string): string {
  return code.replace(/[\s-]/g, '').toUpperCase()
}
