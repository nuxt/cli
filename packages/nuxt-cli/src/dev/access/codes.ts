import { randomInt } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import process from 'node:process'

import { dirname, join } from 'pathe'

import { debug } from '../../utils/logger'
import { hashSecret, randomSecret, safeEqual } from './store'

/** How long an access code is valid. */
const CODE_TTL_MS = 5 * 60_000
/** Wrong codes that end a request. */
export const MAX_TRIES = 5
/** Wrong codes, across all requests and clients, that pause access codes for an hour. */
export const MAX_FAILURES = 30
const FAILURE_WINDOW_MS = 60 * 60_000

/** Letters and digits that cannot be mistaken for one another (no 0/O, 1/I/L). */
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const CODE_LENGTH = 4

const MAX_PENDING = 20
const MAX_PENDING_PER_IP = 3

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
    | { status: 'unknown' | 'paused' }

/**
 * Access requests from browsers. Each gets a 4-character code, shown in the
 * dev server's terminal only, and a secret the browser keeps: a code is only
 * accepted along with its secret. A request has 5 tries, and 30 wrong codes
 * an hour, whatever the request or client, pause codes altogether.
 *
 * Wrong codes are counted in `failuresFile`, so that restarting the dev server
 * does not start the count again.
 */
export class AccessCodes {
  #requests = new Map<string, CodeRequest>()
  #failures: number[]
  #failuresFile?: string

  constructor(options: { failuresFile?: string } = {}) {
    this.#failuresFile = options.failuresFile
    this.#failures = this.#loadFailures()
  }

  /** Until when wrong codes paused access codes, if they did. */
  pausedUntil(): number | undefined {
    const now = Date.now()
    this.#failures = this.#failures.filter(time => time + FAILURE_WINDOW_MS > now)
    if (this.#failures.length >= MAX_FAILURES) {
      return this.#failures[0]! + FAILURE_WINDOW_MS
    }
    return undefined
  }

  /** A new request, or `undefined` when codes are paused or too many requests are pending. */
  create(ip: string, label: string): { secret: string, request: CodeRequest } | undefined {
    this.#prune()
    let fromIP = 0
    for (const request of this.#requests.values()) {
      if (request.ip === ip) {
        fromIP++
      }
    }
    if (this.pausedUntil() || this.#requests.size >= MAX_PENDING || fromIP >= MAX_PENDING_PER_IP) {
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
    const hash = hashSecret(secret)
    const request = this.#requests.get(hash)
    if (!request) {
      return { status: 'unknown' }
    }
    if (this.pausedUntil()) {
      return { status: 'paused' }
    }
    request.tries++
    if (safeEqual(normalizeCode(code), request.code)) {
      this.#requests.delete(hash)
      return { status: 'approved', request }
    }
    this.#failures.push(Date.now())
    this.#saveFailures()
    if (request.tries >= MAX_TRIES) {
      this.#requests.delete(hash)
    }
    return {
      status: 'wrong',
      remaining: MAX_TRIES - request.tries,
      paused: this.#failures.length === MAX_FAILURES,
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

  #loadFailures(): number[] {
    if (!this.#failuresFile) {
      return []
    }
    try {
      const times = JSON.parse(readFileSync(this.#failuresFile, 'utf8'))
      const now = Date.now()
      return Array.isArray(times)
        ? times.filter((time): time is number => typeof time === 'number' && time <= now && time + FAILURE_WINDOW_MS > now).sort((a, b) => a - b).slice(-MAX_FAILURES)
        : []
    }
    catch {
      return []
    }
  }

  #saveFailures(): void {
    if (!this.#failuresFile) {
      return
    }
    const tmp = join(dirname(this.#failuresFile), `.tmp-failures-${process.pid}`)
    try {
      mkdirSync(dirname(this.#failuresFile), { recursive: true })
      writeFileSync(tmp, JSON.stringify(this.#failures.slice(-MAX_FAILURES)), { mode: 0o600 })
      renameSync(tmp, this.#failuresFile)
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
