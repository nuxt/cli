import { Buffer } from 'node:buffer'
import process from 'node:process'

import { registerTerminalWriter } from '../../utils/stdout'

type WriteFn = typeof process.stdout.write

interface PatchableStream extends NodeJS.WriteStream {
  __write?: WriteFn
}

/** How long after the last resize event a drag is taken to be over. */
const RESIZE_SETTLE_MS = 120

const PENDING_CHUNK_LIMIT = 2000

/**
 * Who owns the terminal. While a full-screen view owns it the panel paints
 * nothing and output waits for the panel to have the screen back.
 */
export type ScreenMode = 'split-footer' | 'alternate-screen'

/** What happens to output the panel did not write itself. */
export type ExternalOutput = 'passthrough' | 'capture'

/** Output waiting for the panel to own the screen again. */
interface PendingOutput {
  text: string
  /** Belongs in scrollback rather than with whatever is capturing output. */
  scrollback: boolean
}

/**
 * Keeps a block of lines pinned below normal terminal output.
 *
 * Scrollback stays native: whatever is allowed through is genuinely written to
 * the main buffer. Before each chunk the panel is erased, and a coalesced
 * repaint puts it back once the burst of writes settles.
 *
 * The two axes are independent, which is the shape OpenTUI (MIT) arrived at for
 * the same problem in its `CliRenderer`: {@link screenMode} says who owns the
 * terminal, {@link externalOutput} says where everyone else's output goes.
 * https://github.com/anomalyco/opentui
 */
export class PanelSurface {
  #lines: string[] = []
  #painted = 0
  /**
   * Whether the cursor sits at the start of a line, so the panel can attach
   * itself without a separator. An erase leaves it there; output that stops
   * mid-line does not.
   */
  #atLineStart = true
  #restore: Array<() => void> = []
  #raw: WriteFn
  #closed = false
  #screen: ScreenMode = 'split-footer'
  #suspended = false
  #externalOutput: ExternalOutput = 'passthrough'
  #sink?: (chunk: string) => void
  #pending: PendingOutput[] = []
  /** Output kept off the screen during the current turn of the event loop. */
  #unseen = ''
  #unseenTimer?: NodeJS.Immediate
  #rowsWritten = 0
  #rows = process.stdout.rows || 24
  #columns = process.stdout.columns || 80
  #onResize = () => {
    const rows = process.stdout.rows || 24
    const columns = process.stdout.columns || 80
    const grew = rows > this.#rows
    const rewrapped = columns !== this.#columns
    this.#rows = rows
    this.#columns = columns
    if (this.#screen === 'alternate-screen') {
      this.#resizedWhileHidden = true
      this.#rewrappedWhileHidden ||= rewrapped
      this.#resized?.()
      return
    }
    // The owner re-renders; the cached lines were laid out for the old width.
    this.#erase()
    this.#resized?.()
    // A taller window leaves the panel stranded mid-screen, so it is re-seated
    // while the screen still has room. Shrinking is left alone: the panel is
    // already at the bottom and padding would push scrollback away.
    if (grew) {
      this.padToBottom()
    }
    if (rewrapped) {
      this.#scheduleRecovery()
    }
  }

  #resizedWhileHidden = false
  #rewrappedWhileHidden = false
  #recoverTimer?: NodeJS.Timeout
  /** Paint against the last row rather than wherever the cursor is. */
  #reseat = false
  #resized?: () => void

  constructor(options: { onResize?: () => void } = {}) {
    this.#resized = options.onResize
    const stdout = process.stdout as PatchableStream
    this.#raw = (stdout.__write ?? stdout.write).bind(stdout)

    for (const stream of [process.stdout, process.stderr] as PatchableStream[]) {
      this.#guard(stream)
    }
    process.stdout.on('resize', this.#onResize)
    this.#restore.push(() => process.stdout.off('resize', this.#onResize))
  }

  /** Repaint through this callback whenever the terminal is resized. */
  onResize(listener: () => void): void {
    this.#resized = listener
  }

  /** Hand the terminal to a full-screen view, or take it back. */
  get screenMode(): ScreenMode {
    return this.#screen
  }

  set screenMode(mode: ScreenMode) {
    if (mode === this.#screen || this.#closed) {
      return
    }
    this.#screen = mode
    if (mode === 'alternate-screen') {
      this.#erase()
      return
    }
    this.#flush()
    const resized = this.#resizedWhileHidden
    const rewrapped = this.#rewrappedWhileHidden
    this.#resizedWhileHidden = false
    this.#rewrappedWhileHidden = false
    if (rewrapped) {
      this.#recover()
    }
    else if (resized) {
      this.padToBottom()
    }
    else {
      this.#paint()
    }
  }

  /**
   * Where output the panel did not write goes: to the terminal above the panel,
   * or to the sink given to {@link onExternalOutput}, which is how the panel can
   * stand alone with the log stream folded away behind it.
   */
  get externalOutput(): ExternalOutput {
    return this.#externalOutput
  }

  set externalOutput(mode: ExternalOutput) {
    this.#externalOutput = mode
  }

  /** Receive output instead of the terminal while capturing. */
  onExternalOutput(sink: (chunk: string) => void): void {
    this.#sink = sink
  }

  /** Take the output diverted during the current turn of the event loop. A second call returns nothing. */
  takeUnseenOutput(): string {
    const unseen = this.#unseen
    this.#unseen = ''
    return unseen
  }

  /**
   * Hand the terminal to something that draws its own frames, such as a
   * prompt, and take it back when the returned function is called.
   *
   * The panel is erased and painted no more until then: it redraws itself from
   * the bottom up, so a repaint between two of the frames a prompt writes would
   * land in the middle of the question. Output still goes to the terminal, in
   * the order it was written.
   */
  suspend(): () => void {
    if (this.#closed || this.#suspended) {
      return () => {}
    }
    this.#suspended = true
    this.#erase()
    let resumed = false
    return () => {
      if (resumed) {
        return
      }
      resumed = true
      this.#suspended = false
      this.#paint()
    }
  }

  /** Replace the panel content and repaint whatever changed. */
  render(lines: string[]): void {
    const unchanged = this.#painted === lines.length && lines.every((line, index) => line === this.#lines[index])
    this.#lines = lines
    if (this.#closed || this.#screen === 'alternate-screen' || unchanged) {
      return
    }
    this.#paint(this.#eraseSequence())
  }

  /** Paint `lines` already resting on the last row, in one write. */
  renderAtBottom(lines: string[]): void {
    this.#lines = lines
    this.padToBottom()
  }

  /**
   * Fill the screen so the panel rests on the last row, otherwise it starts
   * just below the command and walks down the screen as output arrives.
   *
   * Rows already used are subtracted so a session that has printed nothing does
   * not push a whole screen of history out of view.
   */
  padToBottom(): void {
    if (this.#closed || this.#suspended || this.#screen === 'alternate-screen') {
      return
    }
    const erase = this.#eraseSequence()
    const rows = process.stdout.rows || 24
    const padding = rows - this.#lines.length - this.#rowsWritten - 1
    if (padding <= 0) {
      this.#paint(erase)
      return
    }
    this.#rowsWritten += padding
    this.#atLineStart = true
    this.#paint(`${erase}${'\n'.repeat(padding)}`)
  }

  #scheduleRecovery(): void {
    clearTimeout(this.#recoverTimer)
    this.#recoverTimer = setTimeout(() => {
      this.#recoverTimer = undefined
      this.#recover()
    }, RESIZE_SETTLE_MS)
    this.#recoverTimer.unref?.()
  }

  /**
   * Scroll the screen into the scrollback and paint the panel on what is left.
   *
   * A terminal re-wraps the screen when its width changes, so afterwards
   * neither the rows the panel occupies nor the row the cursor is on follow
   * from what was painted, and there is nothing to erase against.
   */
  #recover(): void {
    if (this.#closed || this.#suspended || this.#screen !== 'split-footer' || !this.#lines.length) {
      return
    }
    this.#painted = 0
    this.#raw('\n'.repeat(process.stdout.rows || 24))
    this.#atLineStart = true
    this.#reseat = true
    this.#paint()
  }

  /** Forget the rows counted so far, after the screen has been cleared. */
  resetRows(): void {
    this.#rowsWritten = 0
  }

  /** Write straight to the terminal, bypassing interception and the queue. */
  writeRaw(chunk: string): void {
    this.#raw(chunk)
  }

  /**
   * Put `text` into scrollback above the panel, whatever is capturing output.
   *
   * Written to the stream directly rather than through consola, whose deferred
   * write would be captured like any other output and surfaced twice. It always
   * ends a line, so the panel cannot end up sharing one with it.
   */
  writeAbove(text: string): void {
    const line = text.endsWith('\n')
      ? text
      : `${text}\n`
    if (this.#closed) {
      this.#raw(line)
      return
    }
    if (this.#screen === 'alternate-screen') {
      this.#queue({ text: line, scrollback: true })
      return
    }
    this.#toScrollback(line)
  }

  /** Erase the panel and stop intercepting writes. Scrollback is untouched. */
  close(options: { keep?: boolean } = {}): void {
    if (this.#closed) {
      return
    }
    this.#externalOutput = 'passthrough'
    this.#sink = undefined
    this.#reseat = false
    clearTimeout(this.#recoverTimer)
    clearImmediate(this.#unseenTimer)
    this.#unseen = ''
    this.#erase()
    // Whatever a view was holding is the session's last word on what happened,
    // and there is no longer anywhere to fold it away to.
    this.#screen = 'split-footer'
    this.#flush()
    if (options.keep && this.#lines.length) {
      this.#raw(`${this.#lines.join('\n')}\n`)
    }
    this.#closed = true
    for (const restore of this.#restore) {
      restore()
    }
  }

  /**
   * Intercept the stream's bottom-most write. Where consola has wrapped the
   * stream, `__write` is the sink its reporter and `writeDirect` use, so
   * guarding that catches formatted logs without re-entering consola.
   */
  #guard(stream: PatchableStream): void {
    const target = stream.__write ? '__write' as const : 'write' as const
    const original = stream[target] as WriteFn
    const guarded: WriteFn = (chunk: any, encoding?: any, callback?: any) => {
      if (this.#closed) {
        return original.call(stream, chunk, encoding, callback)
      }
      // Whoever the terminal was handed to owns the screen, including the rows
      // the panel was on, so its output is neither diverted nor worked around.
      if (this.#suspended) {
        this.#track(asText(chunk))
        return original.call(stream, chunk, encoding, callback)
      }
      if (this.#screen === 'alternate-screen' || this.#externalOutput === 'capture') {
        const text = asText(chunk)
        if (text !== undefined) {
          this.#divert(text)
        }
        const done = typeof encoding === 'function'
          ? encoding
          : callback
        if (typeof done === 'function') {
          done()
        }
        return true
      }
      // The panel comes back in the same tick: a frame without it reads as a blink.
      this.#erase()
      this.#track(asText(chunk))
      const result = original.call(stream, chunk, encoding, callback)
      this.#paint()
      return result
    }
    stream[target] = guarded
    const unregisterWriter = stream === process.stdout
      ? registerTerminalWriter(stream, original)
      : undefined
    this.#restore.push(() => {
      unregisterWriter?.()
      if (stream[target] === guarded) {
        stream[target] = original
      }
    })
  }

  /** Output the panel intercepted, held for a view or handed to the sink. */
  #divert(text: string): void {
    this.#unseen += text
    if (!this.#unseenTimer) {
      this.#unseenTimer = setImmediate(() => {
        this.#unseenTimer = undefined
        this.#unseen = ''
      })
      this.#unseenTimer.unref?.()
    }
    if (this.#screen === 'alternate-screen') {
      this.#queue({ text, scrollback: false })
      return
    }
    this.#sink?.(text)
  }

  #queue(output: PendingOutput): void {
    this.#pending.push(output)
    if (this.#pending.length > PENDING_CHUNK_LIMIT) {
      this.#pending.shift()
    }
  }

  /**
   * Deal with everything that arrived while a view owned the screen, as if the
   * view had never been open: intercepted output is folded away like any other,
   * and what was meant for scrollback lands there.
   */
  #flush(): void {
    const pending = this.#pending
    this.#pending = []
    for (const { text, scrollback } of pending) {
      if (scrollback || !this.#sink || this.#externalOutput === 'passthrough') {
        this.#toScrollback(text)
        continue
      }
      this.#sink(text)
    }
  }

  #toScrollback(text: string): void {
    const erase = this.#eraseSequence()
    this.#track(text)
    this.#paint(`${erase}${text}`)
  }

  #track(text: string | undefined): void {
    if (!text) {
      return
    }
    this.#rowsWritten += text.split('\n').length - 1
    this.#atLineStart = text.endsWith('\n')
  }

  /** `before` is written in the same call, for callers making room first. */
  #paint(before = ''): void {
    if (!this.#lines.length || this.#closed || this.#suspended || this.#screen === 'alternate-screen') {
      if (before) {
        this.#raw(before)
      }
      return
    }
    let prefix = before
    if (this.#reseat) {
      this.#reseat = false
      const rows = process.stdout.rows || 24
      this.#rowsWritten = Math.max(0, rows - this.#lines.length)
      // Seating at an absolute row supersedes whatever room the caller made.
      prefix = `\u001B[${Math.max(1, rows - this.#lines.length + 1)};1H\u001B[J`
      this.#atLineStart = true
    }
    const leading = this.#atLineStart ? '' : '\n'
    this.#raw(`${prefix}${leading}${this.#lines.join('\n')}`)
    this.#painted = this.#lines.length
  }

  #erase(): void {
    const sequence = this.#eraseSequence()
    if (sequence) {
      this.#raw(sequence)
    }
  }

  /**
   * The sequence that takes the painted rows off the screen, marking them gone.
   *
   * Returned rather than written so a repaint sends it with the rows that
   * replace it: two writes are two frames on a terminal that presents between.
   */
  #eraseSequence(): string {
    if (!this.#painted) {
      return ''
    }
    const up = this.#painted - 1
    this.#painted = 0
    this.#atLineStart = true
    return `\r${up > 0
      ? `\u001B[${up}A`
      : ''}\u001B[J`
  }
}

function asText(chunk: unknown): string | undefined {
  if (typeof chunk === 'string') {
    return chunk
  }
  return chunk instanceof Uint8Array
    ? Buffer.from(chunk).toString()
    : undefined
}
