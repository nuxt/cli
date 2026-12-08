import { Buffer } from 'node:buffer'
import process from 'node:process'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { panelStateToProgramStatus } from '../../../src/dev/tui/session'
import { PanelSurface } from '../../../src/dev/tui/surface'
import {
  clearProgramStatus,
  endProgramStatus,
  firstErrorLine,
  formatProgramStatus,
  isProgramStatusSupported,
  pushBlockedStatus,
  reportProgramStatus,
  resetProgramStatus,
} from '../../../src/utils/program-status'
import { blankLineBefore, observeOutput, tapOutput, trackOutputSpacing, writeTerminalControl } from '../../../src/utils/stdout'

function parseSequence(sequence: string): Record<string, string> {
  expect(sequence.startsWith('\u001B]7501;')).toBe(true)
  expect(sequence.endsWith('\u001B\\')).toBe(true)
  const body = sequence.slice('\u001B]7501;'.length, -'\u001B\\'.length)
  const pairs: Record<string, string> = {}
  for (const part of body.split(':')) {
    const eq = part.indexOf('=')
    expect(eq).toBeGreaterThan(0)
    pairs[part.slice(0, eq)] = part.slice(eq + 1)
  }
  return pairs
}

function decodeBase64(value: string | undefined): string {
  expect(value).toBeDefined()
  return Buffer.from(value!, 'base64').toString('utf8')
}

describe('formatProgramStatus', () => {
  it('encodes basic states with default app=nuxt', () => {
    expect(formatProgramStatus({ state: 'idle' })).toBe('\u001B]7501;state=idle:app=nuxt\u001B\\')
    expect(formatProgramStatus({ state: 'working' })).toBe('\u001B]7501;state=working:app=nuxt\u001B\\')
    expect(formatProgramStatus({ state: 'done' })).toBe('\u001B]7501;state=done:app=nuxt\u001B\\')
    expect(formatProgramStatus({ state: 'error' })).toBe('\u001B]7501;state=error:app=nuxt\u001B\\')
  })

  it('encodes clear without app or extra keys', () => {
    expect(formatProgramStatus({ state: 'clear', app: 'nuxt', message: 'ignored' }))
      .toBe('\u001B]7501;state=clear\u001B\\')
    expect(formatProgramStatus({ state: 'clear', id: 'build/client' }))
      .toBe('\u001B]7501;state=clear:id=build/client\u001B\\')
  })

  it('only includes kind on blocked states', () => {
    const blocked = parseSequence(formatProgramStatus({
      state: 'blocked',
      kind: 'permission',
      message: 'Run pnpm install?',
    }))
    expect(blocked.state).toBe('blocked')
    expect(blocked.kind).toBe('permission')
    expect(blocked.app).toBe('nuxt')
    expect(decodeBase64(blocked.msg)).toBe('Run pnpm install?')

    const working = parseSequence(formatProgramStatus({
      state: 'working',
      kind: 'permission',
    }))
    expect(working.kind).toBeUndefined()
  })

  it('clamps and rounds progress on working and blocked states only', () => {
    expect(parseSequence(formatProgramStatus({ state: 'working', progress: 42.6 })).progress).toBe('43')
    expect(parseSequence(formatProgramStatus({ state: 'working', progress: -10 })).progress).toBe('0')
    expect(parseSequence(formatProgramStatus({ state: 'blocked', progress: 150 })).progress).toBe('100')
    expect(parseSequence(formatProgramStatus({ state: 'working', progress: Number.NaN })).progress).toBeUndefined()
    expect(parseSequence(formatProgramStatus({ state: 'done', progress: 100 })).progress).toBeUndefined()
    expect(parseSequence(formatProgramStatus({ state: 'idle', progress: 50 })).progress).toBeUndefined()
  })

  it('validates id grammar and limits', () => {
    expect(parseSequence(formatProgramStatus({ state: 'working', id: 'build/client' })).id).toBe('build/client')
    expect(parseSequence(formatProgramStatus({ state: 'working', id: 'bad id!' })).id).toBeUndefined()
    expect(parseSequence(formatProgramStatus({ state: 'working', id: 'a/b/c/d/e/f/g/h/i' })).id).toBeUndefined()
    expect(parseSequence(formatProgramStatus({
      state: 'working',
      id: 'a'.repeat(33),
    })).id).toBeUndefined()
  })

  it('strips ANSI escapes and control characters from msg and title', () => {
    const parsed = parseSequence(formatProgramStatus({
      state: 'error',
      title: '\u001B[31mBuild\u001B[39m\tfailed\nnow',
      message: '\u001B[36mError:\u001B[39m line 1\r\nline 2\u0007\u001B[0m\u0085end',
    }))
    expect(decodeBase64(parsed.title)).toBe('Build failed now')
    expect(decodeBase64(parsed.msg)).toBe('Error: line 1 line 2 end')
  })

  it('truncates UTF-8 text on codepoint boundaries within protocol limits', () => {
    const emoji = '🚀'.repeat(600)
    const parsed = parseSequence(formatProgramStatus({
      state: 'working',
      title: emoji,
      message: emoji,
    }))
    expect(decodeBase64(parsed.title)).toBe('🚀'.repeat(48))
    expect(decodeBase64(parsed.msg)).toBe('🚀'.repeat(512))

    const unaligned = parseSequence(formatProgramStatus({
      state: 'working',
      title: `x${emoji}`,
      message: `x${emoji}`,
    }))
    expect(decodeBase64(unaligned.title)).toBe(`x${'🚀'.repeat(47)}`)
    expect(decodeBase64(unaligned.msg)).toBe(`x${'🚀'.repeat(511)}`)
  })
})

describe('isProgramStatusSupported', () => {
  it('requires a TTY outside CI, tests, dumb terminals, and dev forks', () => {
    const base = {
      stdout: { isTTY: true },
      env: { TERM: 'xterm-256color' },
      ci: false,
      test: false,
    }
    expect(isProgramStatusSupported(base)).toBe(true)
    expect(isProgramStatusSupported({
      ...base,
      stdout: { isTTY: false },
    })).toBe(false)
    expect(isProgramStatusSupported({ ...base, ci: true })).toBe(false)
    expect(isProgramStatusSupported({ ...base, test: true })).toBe(false)
    expect(isProgramStatusSupported({
      ...base,
      env: { TERM: 'dumb' },
    })).toBe(false)
    expect(isProgramStatusSupported({
      ...base,
      env: { TERM: 'xterm-256color', __NUXT__FORK: '1' },
    })).toBe(false)
  })
})

describe('program status lifecycle', () => {
  beforeEach(() => {
    resetProgramStatus()
  })

  afterEach(() => {
    resetProgramStatus()
  })

  function createSink() {
    const written: string[] = []
    const options = {
      stdout: { isTTY: true },
      env: { TERM: 'xterm-256color' },
      ci: false,
      test: false,
      write: (chunk: string) => written.push(chunk),
    }
    return { written, options }
  }

  it('deduplicates consecutive identical reports', () => {
    const { written, options } = createSink()
    reportProgramStatus({ state: 'working', progress: 50, message: 'Bundling' }, options)
    reportProgramStatus({ state: 'working', progress: 50, message: 'Bundling' }, options)
    reportProgramStatus({ state: 'working', progress: 75, message: 'Bundling' }, options)
    expect(written).toHaveLength(2)
    expect(parseSequence(written[0]!).progress).toBe('50')
    expect(parseSequence(written[1]!).progress).toBe('75')
  })

  it('does not emit clear if nothing was ever reported', () => {
    const { written, options } = createSink()
    clearProgramStatus(options)
    expect(written).toEqual([])
  })

  it('ignores reports once status has ended', () => {
    const { written, options } = createSink()
    reportProgramStatus({ state: 'working', message: 'Rendering GET /' }, options)

    endProgramStatus(options)
    reportProgramStatus({ state: 'idle', message: 'http://localhost:3000/' }, options)
    pushBlockedStatus({ kind: 'question', message: 'Choose option' }, options)()

    expect(written).toEqual([
      formatProgramStatus({ state: 'working', message: 'Rendering GET /' }),
      formatProgramStatus({ state: 'clear' }),
    ])
  })

  it('layers blocked prompts over base status and restores on release', () => {
    const { written, options } = createSink()
    reportProgramStatus({ state: 'working', message: 'Starting Nuxt' }, options)

    const releaseFirst = pushBlockedStatus({ kind: 'permission', message: 'Install module?' }, options)
    const releaseSecond = pushBlockedStatus({ kind: 'question', message: 'Choose option' }, options)

    reportProgramStatus({ state: 'idle', message: 'http://localhost:3000/' }, options)

    releaseSecond()
    releaseFirst()
    releaseFirst()

    expect(written.map(seq => parseSequence(seq).state)).toEqual([
      'working',
      'blocked',
      'blocked',
      'blocked',
      'idle',
    ])
    expect(decodeBase64(parseSequence(written.at(-1)!).msg)).toBe('http://localhost:3000/')
  })

  it('clears status when a standalone prompt finishes with no base status', () => {
    const { written, options } = createSink()
    const release = pushBlockedStatus({ kind: 'question', message: 'Run in parent directory?' }, options)
    release()
    expect(written.map(seq => parseSequence(seq).state)).toEqual(['blocked', 'clear'])
  })
})

describe('panelStateToProgramStatus', () => {
  it('maps starting, building, ready, rendering, task, notice, and error states', () => {
    expect(panelStateToProgramStatus({ status: 'starting', progress: 0.333, note: 'Setting up modules' }))
      .toEqual({ state: 'working', progress: 33, message: 'Setting up modules' })

    expect(panelStateToProgramStatus({
      status: 'ready',
      urls: [
        { label: 'Local', url: 'http://localhost:3000/' },
      ],
    })).toEqual({ state: 'idle', message: 'http://localhost:3000/' })

    expect(panelStateToProgramStatus({
      status: 'ready',
      rendering: {
        label: 'GET /about',
        startedAt: Date.now(),
      },
    })).toEqual({ state: 'working', message: 'Rendering GET /about' })

    expect(panelStateToProgramStatus({
      status: 'ready',
      task: {
        label: 'Installing @nuxt/ui',
        startedAt: Date.now(),
      },
    })).toEqual({ state: 'working', message: 'Installing @nuxt/ui' })

    expect(panelStateToProgramStatus({
      status: 'ready',
      notice: { label: 'AUTH', text: 'Enter code ABCD-1234', tone: 'info' },
    })).toEqual({ state: 'blocked', kind: 'auth', message: 'Enter code ABCD-1234' })

    expect(panelStateToProgramStatus({
      status: 'ready',
      urls: [
        { label: 'Local', url: 'http://localhost:3000/' },
      ],
      notice: { label: 'WARNING', text: 'An optional integration is unavailable', tone: 'warn' },
    })).toEqual({ state: 'idle', message: 'http://localhost:3000/' })

    expect(panelStateToProgramStatus({
      status: 'error',
      note: 'Cannot find module foo · press l to read it',
    })).toEqual({ state: 'error', message: 'Cannot find module foo' })
  })
})

describe('firstErrorLine', () => {
  it('returns the first stripped line of an error or the fallback', () => {
    expect(firstErrorLine(new Error('\u001B[31mBoom\u001B[39m\nstack line'))).toBe('Boom')
    expect(firstErrorLine('plain failure\nmore')).toBe('plain failure')
    expect(firstErrorLine(null, 'Fallback')).toBe('Fallback')
  })
})

describe('writeTerminalControl', () => {
  it('bypasses tapOutput listeners and PanelSurface capture', () => {
    const original = process.stdout.write
    const rawWrites: string[] = []
    process.stdout.write = ((chunk: string) => {
      rawWrites.push(String(chunk))
      return true
    }) as typeof process.stdout.write

    const tapListener = vi.fn()
    const captured: string[] = []
    let surface: PanelSurface | undefined
    let tap: ReturnType<typeof tapOutput> | undefined

    try {
      trackOutputSpacing()
      observeOutput('previous line\n\n')
      tap = tapOutput(process.stdout, tapListener)
      surface = new PanelSurface()
      surface.onExternalOutput(chunk => captured.push(chunk))
      surface.externalOutput = 'capture'

      const sequence = formatProgramStatus({ state: 'working', message: 'Building' })
      writeTerminalControl(sequence)

      expect(rawWrites).toContain(sequence)
      expect(captured).toEqual([])
      expect(tapListener).not.toHaveBeenCalled()
      expect(blankLineBefore()).toBe('')
    }
    finally {
      surface?.close()
      tap?.dispose()
      process.stdout.write = original
    }
  })
})
