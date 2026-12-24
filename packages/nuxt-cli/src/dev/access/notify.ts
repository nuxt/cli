import process from 'node:process'
import { styleText } from 'node:util'

import { logger } from '../../utils/logger'
import { useTerminalHost } from '../../utils/terminal-host'

/**
 * Something about an access request the terminal has to show. A dev fork does
 * not own the terminal, so it sends these to the process that does.
 */
export type AccessNotice
  = | {
    kind: 'code'
    /** Identifies the request, so its notice can be withdrawn. */
    id: string
    ip: string
    label: string
    code: string
    expires: number
    /** Ring the terminal bell and show a desktop notification. */
    ring: boolean
  }
  | { kind: 'dismiss', id: string }

const shown = new Map<string, { dismiss?: () => void, timer: ReturnType<typeof setTimeout>, source: string }>()
const retired = new Set<string>()

/**
 * Show an access code, or withdraw one that has been used or has ended, in
 * the terminal of this process. The interactive dev UI holds the code on its
 * status line until it is withdrawn. `source` names the dev server process
 * the code belongs to: this one unless given.
 */
export function showAccessNotice(notice: AccessNotice, source = 'self'): void {
  if (notice.kind === 'dismiss') {
    dismiss(notice.id)
    return
  }
  if (retired.has(source)) {
    return
  }
  dismiss(notice.id)
  const minutes = Math.max(1, Math.round((notice.expires - Date.now()) / 60_000))
  const client = `${printable(notice.ip, 64)} (${printable(notice.label)})`
  const code = printable(notice.code, 8)
  const host = useTerminalHost()
  let withdraw: (() => void) | undefined
  if (host?.notify) {
    withdraw = host.notify({
      title: `Access code for ${client}: ${code}`,
      message: `Type it on the device within ${minutes} ${minutes === 1
        ? 'minute'
        : 'minutes'} to approve it.`,
    }).dismiss
  }
  else {
    logger.info(`Access code for ${client}, valid for ${minutes} ${minutes === 1
      ? 'minute'
      : 'minutes'}:\n\n${boxed(code)}\n`)
  }
  if (notice.ring) {
    ringTerminal('Development server: a device requests access')
  }
  const timer = setTimeout(dismiss, Math.max(0, notice.expires - Date.now()), notice.id)
  timer.unref?.()
  shown.set(notice.id, { dismiss: withdraw, timer, source })
}

/**
 * Withdraw the codes of a dev server process that no longer serves, or never
 * will, and ignore any it shows from now on: no other process can verify them.
 */
export function retireAccessNotices(source = 'self'): void {
  retired.add(source)
  for (const [id, entry] of [...shown]) {
    if (entry.source === source) {
      dismiss(id)
    }
  }
}

function dismiss(id: string): void {
  const entry = shown.get(id)
  if (!entry) {
    return
  }
  shown.delete(id)
  clearTimeout(entry.timer)
  entry.dismiss?.()
}

/**
 * Ask for attention: a bell (most terminals flag the tab or window) and a
 * desktop notification where `OSC 9` is supported (iTerm2, WezTerm, Ghostty,
 * kitty). Nothing from the request is in the text, and nothing is written
 * unless the stream is an interactive terminal.
 */
export function ringTerminal(message: string, stream: TerminalStream = process.stderr): boolean {
  if (!stream.isTTY || process.env.TERM === 'dumb') {
    return false
  }
  // `consola.wrapStd()` would log the control sequence as a line of its own.
  const write = stream.__write ?? stream.write
  write.call(stream, `\u0007\u001B]9;${printable(message, 80).replace(/;/g, ',')}\u0007`)
  return true
}

interface TerminalStream {
  isTTY?: boolean
  write: (data: string) => unknown
  __write?: (data: string) => unknown
}

/** A value read from a request, safe to print: no control characters, limited length. */
export function printable(value: string | undefined, max = 80): string {
  // eslint-disable-next-line no-control-regex
  const text = (value || '').replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g, '').trim()
  return text.length > max
    ? `${text.slice(0, max - 1)}…`
    : text
}

/** A short text in a box, to stand out in the terminal. */
export function boxed(text: string): string {
  const line = '─'.repeat(text.length + 6)
  return [
    `  ╭${line}╮`,
    `  │   ${styleText('bold', text)}   │`,
    `  ╰${line}╯`,
  ].join('\n')
}

// Most user agents also name the engines they are compatible with, so order matters.
const BROWSERS: Array<[RegExp, string]> = [
  [/\bEdg(?:A|iOS)?\//, 'Edge'],
  [/\bOPR\//, 'Opera'],
  [/\bSamsungBrowser\//, 'Samsung Internet'],
  [/\b(?:Firefox|FxiOS)\//, 'Firefox'],
  [/(?:Chrome|Chromium|\bCriOS)\//, 'Chrome'],
  [/\bSafari\//, 'Safari'],
]

const PLATFORMS: Array<[RegExp, string]> = [
  [/\biPhone\b/, 'iPhone'],
  [/\biPad\b/, 'iPad'],
  [/\bAndroid\b/, 'Android'],
  [/\bWindows\b/, 'Windows'],
  [/\bCrOS\b/, 'ChromeOS'],
  [/\bMacintosh\b/, 'macOS'],
  [/\bLinux\b/, 'Linux'],
]

/** Short description of a client from its user agent: `Safari, iPhone`, `curl/8.7.1`. */
export function describeClient(userAgent: string | undefined): string {
  const ua = userAgent || ''
  const browser = firstMatch(ua, BROWSERS)
  const platform = firstMatch(ua, PLATFORMS)
  if (browser && ua.startsWith('Mozilla/')) {
    return [browser, platform].filter(Boolean).join(', ')
  }
  return printable(ua.split(' ')[0], 40) || 'unknown client'
}

function firstMatch(ua: string, list: Array<[RegExp, string]>): string | undefined {
  return list.find(([re]) => re.test(ua))?.[1]
}

/**
 * Terminal notices about clients, throttled so a flood of requests cannot
 * flood the log: once per key per interval, and 10 per minute per channel.
 * Access codes have a channel of their own, which blocked requests cannot use up.
 */
export class AccessNotices {
  #log: (message: string) => void
  #last = new Map<string, number>()
  #windows = new Map<string, { start: number, count: number }>()

  constructor(log: (message: string) => void) {
    this.#log = log
  }

  /** Whether there is room on `channel` for another notice, which is then counted. */
  take(key: string, options: { interval?: number, channel?: string } = {}): boolean {
    const now = Date.now()
    if ((this.#last.get(key) ?? -Infinity) + (options.interval ?? 30_000) > now) {
      return false
    }
    const channel = options.channel || 'default'
    let window = this.#windows.get(channel)
    if (!window || now - window.start > 60_000) {
      window = { start: now, count: 0 }
      this.#windows.set(channel, window)
    }
    if (++window.count > 10) {
      return false
    }
    if (this.#last.size > 1000) {
      this.#last.clear()
    }
    this.#last.set(key, now)
    return true
  }

  /** Log `message` if {@link take} allows it. */
  notify(key: string, message: string, options: { interval?: number, channel?: string } = {}): boolean {
    if (!this.take(key, options)) {
      return false
    }
    this.#log(message)
    return true
  }
}
