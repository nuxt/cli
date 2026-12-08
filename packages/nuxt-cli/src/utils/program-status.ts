import { Buffer } from 'node:buffer'
import process from 'node:process'
import { stripVTControlCharacters } from 'node:util'

import { isCI, isTest } from 'std-env'

import { writeTerminalControl } from './stdout'

type ProgramState = 'idle' | 'working' | 'done' | 'blocked' | 'error' | 'clear'

export type BlockedKind = 'permission' | 'question' | 'auth'

export interface ProgramStatus {
  state: ProgramState
  id?: string
  kind?: BlockedKind
  /** Completion percentage, 0 to 100. Omitted means indeterminate. */
  progress?: number
  /** Stable program identifier, defaulting to `nuxt`. */
  app?: string
  title?: string
  message?: string
}

export interface ProgramStatusSupportOptions {
  stdout?: { isTTY?: boolean }
  env?: NodeJS.ProcessEnv
  ci?: boolean
  test?: boolean
}

export interface ProgramStatusWriteOptions extends ProgramStatusSupportOptions {
  stream?: NodeJS.WriteStream
  write?: (chunk: string) => void
}

const DEFAULT_APP = 'nuxt'
const VALID_KINDS = new Set<BlockedKind>(['permission', 'question', 'auth'])
const APP_RE = /^[\w.+-]{1,32}$/
const ID_SEGMENT_RE = /^[\w.+-]{1,32}$/
const MAX_ID_BYTES = 128
const MAX_ID_SEGMENTS = 8
const MAX_TITLE_BYTES = 192
const MAX_MESSAGE_BYTES = 2048

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F-\u009F]+/g

interface BlockedEntry {
  token: symbol
  kind?: BlockedKind
  message?: string
}

interface ProgramStatusStore {
  lastSequence?: string
  baseStatus?: ProgramStatus
  blocked: BlockedEntry[]
  ended?: boolean
}

const STORE_KEY = Symbol.for('nuxt:program-status')

type StoreCarrier = typeof globalThis & { [STORE_KEY]?: ProgramStatusStore }

function getStore(): ProgramStatusStore {
  const carrier = globalThis as StoreCarrier
  return carrier[STORE_KEY] ??= { blocked: [] }
}

function isValidId(id: string): boolean {
  if (!id || Buffer.byteLength(id, 'utf8') > MAX_ID_BYTES) {
    return false
  }
  const segments = id.split('/')
  if (segments.length > MAX_ID_SEGMENTS) {
    return false
  }
  return segments.every(segment => ID_SEGMENT_RE.test(segment))
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text
  }
  let bytes = 0
  let end = 0
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8')
    if (bytes + size > maxBytes) {
      break
    }
    bytes += size
    end += char.length
  }
  return text.slice(0, end)
}

function cleanSingleLine(text: string | undefined, maxBytes: number): string {
  if (!text) {
    return ''
  }
  const cleaned = stripVTControlCharacters(text)
    .replace(CONTROL_CHAR_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned
    ? truncateUtf8(cleaned, maxBytes)
    : ''
}

/**
 * Encode a Program Status Protocol (OSC 7501) report.
 *
 * https://www.superlogical.com/rex/docs/build/program-status
 */
export function formatProgramStatus(status: ProgramStatus): string {
  const pairs = [`state=${status.state}`]

  if (status.id !== undefined && isValidId(status.id)) {
    pairs.push(`id=${status.id}`)
  }

  if (status.state === 'clear') {
    return `\u001B]7501;${pairs.join(':')}\u001B\\`
  }

  const app = status.app ?? DEFAULT_APP
  if (APP_RE.test(app)) {
    pairs.push(`app=${app}`)
  }

  if (status.state === 'blocked' && status.kind && VALID_KINDS.has(status.kind)) {
    pairs.push(`kind=${status.kind}`)
  }

  if ((status.state === 'working' || status.state === 'blocked') && typeof status.progress === 'number' && Number.isFinite(status.progress)) {
    const clamped = Math.min(100, Math.max(0, Math.round(status.progress)))
    pairs.push(`progress=${clamped}`)
  }

  const title = cleanSingleLine(status.title, MAX_TITLE_BYTES)
  if (title) {
    pairs.push(`title=${Buffer.from(title, 'utf8').toString('base64')}`)
  }

  const message = cleanSingleLine(status.message, MAX_MESSAGE_BYTES)
  if (message) {
    pairs.push(`msg=${Buffer.from(message, 'utf8').toString('base64')}`)
  }

  return `\u001B]7501;${pairs.join(':')}\u001B\\`
}

/** Whether emitting OSC 7501 status sequences to this terminal is safe. */
export function isProgramStatusSupported(options: ProgramStatusSupportOptions = {}): boolean {
  const env = options.env ?? process.env
  const stdout = options.stdout ?? process.stdout
  if (!stdout.isTTY) {
    return false
  }
  if (options.ci ?? isCI) {
    return false
  }
  if (options.test ?? isTest) {
    return false
  }
  if (env.TERM === 'dumb' || env.__NUXT__FORK) {
    return false
  }
  return true
}

function emit(status: ProgramStatus, options: ProgramStatusWriteOptions = {}): void {
  if (!isProgramStatusSupported(options)) {
    return
  }
  const store = getStore()
  const sequence = formatProgramStatus(status)
  if (store.ended || sequence === store.lastSequence) {
    return
  }
  store.lastSequence = status.state === 'clear'
    ? undefined
    : sequence
  if (options.write) {
    options.write(sequence)
  }
  else {
    writeTerminalControl(sequence, options.stream)
  }
}

/** Report the command's current state to the terminal. */
export function reportProgramStatus(status: ProgramStatus, options: ProgramStatusWriteOptions = {}): void {
  if (!isProgramStatusSupported(options)) {
    return
  }
  const store = getStore()
  if (status.state === 'clear') {
    store.baseStatus = undefined
    if (store.blocked.length === 0 && store.lastSequence !== undefined) {
      emit(status, options)
    }
    return
  }
  store.baseStatus = status
  if (store.blocked.length === 0) {
    emit(status, options)
  }
}

/** Clear the terminal's program status record if one has been emitted. */
export function clearProgramStatus(options: ProgramStatusWriteOptions = {}): void {
  const store = getStore()
  store.baseStatus = undefined
  store.blocked.length = 0
  if (store.lastSequence === undefined) {
    return
  }
  emit({ state: 'clear' }, options)
}

/** Clear the terminal's program status record and ignore any later reports. */
export function endProgramStatus(options: ProgramStatusWriteOptions = {}): void {
  clearProgramStatus(options)
  getStore().ended = true
}

/**
 * Mark the terminal as blocked waiting for user input, restoring the previous
 * status when the returned release function is called.
 */
export function pushBlockedStatus(
  status: { kind?: BlockedKind, message?: string },
  options: ProgramStatusWriteOptions = {},
): () => void {
  if (!isProgramStatusSupported(options)) {
    return () => {}
  }
  const store = getStore()
  const entry: BlockedEntry = {
    token: Symbol('blocked'),
    kind: status.kind,
    message: status.message,
  }
  store.blocked.push(entry)
  emit({
    state: 'blocked',
    kind: entry.kind,
    message: entry.message,
  }, options)

  let released = false
  return () => {
    if (released) {
      return
    }
    released = true
    const index = store.blocked.indexOf(entry)
    if (index !== -1) {
      store.blocked.splice(index, 1)
    }
    const top = store.blocked.at(-1)
    if (top) {
      emit({
        state: 'blocked',
        kind: top.kind,
        message: top.message,
      }, options)
      return
    }
    if (store.baseStatus) {
      emit(store.baseStatus, options)
      return
    }
    if (store.lastSequence !== undefined) {
      emit({ state: 'clear' }, options)
    }
  }
}

/** Extract the first printable line from an unknown error value. */
export function firstErrorLine(error: unknown, fallback = 'Error'): string {
  const raw = error instanceof Error
    ? error.message
    : typeof error === 'string'
      ? error
      : ''
  const first = stripVTControlCharacters(raw).split(/\r?\n/, 1)[0]?.trim()
  return first || fallback
}

/** Forget remembered program status state (for tests). */
export function resetProgramStatus(): void {
  const carrier = globalThis as StoreCarrier
  delete carrier[STORE_KEY]
}
