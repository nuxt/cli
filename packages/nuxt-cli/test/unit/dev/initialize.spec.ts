import { EventEmitter } from 'node:events'
import process from 'node:process'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { closeListener, closeNuxt, devServers, releaseLock, shutdown, startCpuProfile, startup, stopCpuProfile } = vi.hoisted(() => ({
  startup: { error: undefined as Error | undefined, unbound: false },
  closeListener: vi.fn(() => Promise.resolve()),
  closeNuxt: vi.fn(() => Promise.resolve()),
  shutdown: vi.fn(),
  devServers: [] as any[],
  releaseLock: vi.fn(),
  startCpuProfile: vi.fn(() => Promise.resolve()),
  stopCpuProfile: vi.fn(),
}))

vi.mock('../../../src/utils/profile.ts', () => ({ startCpuProfile, stopCpuProfile }))
vi.mock('../../../src/utils/env.ts', () => ({
  overrideEnv: vi.fn(),
}))

vi.mock('../../../src/dev/utils', () => ({
  NuxtDevServer: class extends EventEmitter {
    listener = startup.unbound
      ? undefined
      : { url: 'http://127.0.0.1:3000', close: closeListener }

    shutdown = shutdown
    close = closeNuxt
    releaseLock = releaseLock
    load = vi.fn(() => Promise.resolve())
    progress = {
      onUpdate: vi.fn(() => () => {}),
      close: vi.fn(),
    }

    options: Record<string, any>

    constructor(options: Record<string, any>) {
      super()
      this.options = options
      devServers.push(this)
    }

    init = vi.fn(async () => {
      if (startup.error) {
        throw startup.error
      }
      this.emit('ready', 'http://127.0.0.1:3000')
    })
  },
}))

const { initialize } = await import('../../../src/dev/index')

function context(args: Record<string, unknown> = {}) {
  return {
    cwd: process.cwd(),
    args: { ...args },
  } as never
}

beforeEach(() => {
  devServers.length = 0
  startup.error = undefined
  startup.unbound = false
  vi.clearAllMocks()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('initialize', () => {
  it('should report the address to a callback registered after ready', async () => {
    const { onReady } = await initialize(context())
    const seen: string[] = []

    onReady(address => seen.push(address))

    expect(seen).toEqual(['http://127.0.0.1:3000'])
  })

  it('should stop reloads, then close the listener and nuxt before releasing the lock', async () => {
    const order: string[] = []
    shutdown.mockImplementation(() => order.push('shutdown'))
    closeListener.mockImplementation(async () => void order.push('listener'))
    closeNuxt.mockImplementation(async () => void order.push('nuxt'))
    releaseLock.mockImplementation(() => order.push('lock'))

    const { close } = await initialize(context())
    await close()

    expect(order[0]).toBe('shutdown')
    expect(order.at(-1)).toBe('lock')
    expect(order).toContain('listener')
    expect(order).toContain('nuxt')
  })

  it('should close only once however often it is asked', async () => {
    const { close } = await initialize(context())

    await Promise.all([
      close(),
      close(),
    ])
    await close()

    expect(releaseLock).toHaveBeenCalledTimes(1)
    expect(closeListener).toHaveBeenCalledTimes(1)
  })

  it('should release the lock even when closing fails', async () => {
    closeNuxt.mockRejectedValue(new Error('nitro would not close'))

    const { close } = await initialize(context())

    await expect(close()).rejects.toThrow('nitro would not close')
    expect(releaseLock).toHaveBeenCalledTimes(1)
  })

  it('should close the listener and nuxt and release the lock when startup fails', async () => {
    startup.error = new Error('module setup failed')

    await expect(initialize(context())).rejects.toBe(startup.error)

    expect(shutdown).toHaveBeenCalledTimes(1)
    expect(closeListener).toHaveBeenCalledTimes(1)
    expect(closeNuxt).toHaveBeenCalledTimes(1)
    expect(releaseLock).toHaveBeenCalledTimes(1)
  })

  it('should close nuxt when startup fails before a listener is bound', async () => {
    startup.error = new Error('module setup failed')
    startup.unbound = true

    await expect(initialize(context())).rejects.toBe(startup.error)

    expect(closeNuxt).toHaveBeenCalledTimes(1)
    expect(releaseLock).toHaveBeenCalledTimes(1)
  })

  it('should report the startup failure rather than a failure to close', async () => {
    startup.error = new Error('module setup failed')
    closeNuxt.mockRejectedValue(new Error('nitro would not close'))

    await expect(initialize(context())).rejects.toBe(startup.error)
    expect(releaseLock).toHaveBeenCalledTimes(1)
  })

  it('should reload in place when asked', async () => {
    const { reload } = await initialize(context())

    await reload({ type: 'shortcut' })

    expect(devServers[0].load).toHaveBeenCalledWith(true, { type: 'shortcut' })
  })

  it('should pass `extends` through to the dev server overrides', async () => {
    await initialize(context({
      extends: ['../layer'],
    }))

    expect(devServers[0].options.overrides).toMatchObject({
      extends: ['../layer'],
    })
  })

  it('should leave `extends` from nuxt.config alone when none is passed', async () => {
    await initialize(context({ extends: [] }))

    expect(devServers[0].options.overrides).not.toHaveProperty('extends')
  })

  it('should not profile unless it was asked to', async () => {
    await initialize(context())

    expect(startCpuProfile).not.toHaveBeenCalled()
    expect(devServers[0].options.overrides.debug).toBeUndefined()
  })

  it('should profile quietly for a bare `--profile`', async () => {
    await initialize(context({ profile: '' }))

    expect(startCpuProfile).toHaveBeenCalledTimes(1)
    expect(devServers[0].options.overrides).toMatchObject({
      debug: { perf: 'quiet' },
    })
  })

  it('should profile verbosely for `--profile=verbose`', async () => {
    await initialize(context({ profile: 'verbose' }))

    expect(devServers[0].options.overrides).toMatchObject({
      debug: { perf: true },
    })
  })

  it('should hand the file change and restart hooks to the caller', async () => {
    const { onFileChange, onRestart } = await initialize(context())
    const changed = vi.fn()
    const restarted = vi.fn()

    onFileChange(changed)
    onRestart(restarted)
    devServers[0].emit('change')
    devServers[0].emit('restart', { type: 'hook' })

    expect(changed).toHaveBeenCalledTimes(1)
    expect(restarted).toHaveBeenCalledWith({ type: 'hook' })
  })

  it('should print app error reports and still forward them without the panel', async () => {
    const written: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      written.push(String(chunk))
      return true
    })
    const { onReport, onReportClear } = await initialize(context())
    const reports: unknown[] = []
    const cleared: unknown[] = []
    onReport(report => reports.push(report))
    onReportClear(id => cleared.push(id))

    const report = {
      id: 'r1',
      name: 'TypeError',
      message: 'boom',
      ansi: 'TypeError: boom',
    }
    devServers[0].emit('report', report)
    devServers[0].emit('report:clear', 'r1')

    expect(written.join('')).toContain('TypeError: boom')
    expect(reports).toEqual([report])
    expect(cleared).toEqual(['r1'])
  })

  it('should not replay a report cleared before anything subscribed', async () => {
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const { onReport } = await initialize(context())
    const first = {
      id: 'r1',
      name: 'TypeError',
      message: 'boom',
      ansi: 'TypeError: boom',
    }
    const second = {
      id: 'r2',
      name: 'TypeError',
      message: 'bang',
      ansi: 'TypeError: bang',
    }
    devServers[0].emit('report', first)
    devServers[0].emit('report', second)
    devServers[0].emit('report:clear', 'r1')

    const reports: unknown[] = []
    onReport(report => reports.push(report))

    expect(reports).toEqual([second])
  })

  it('should replay the latest stack and forward later ones', async () => {
    const { onStack } = await initialize(context(), { captureUIEvents: true })
    devServers[0].emit('stack', { builder: 'vite', server: 'nitro' })
    devServers[0].emit('stack', { builder: 'vite', server: 'vite' })

    const seen: unknown[] = []
    onStack(stack => seen.push(stack))
    devServers[0].emit('stack', { builder: 'webpack', server: 'nitro' })

    expect(seen).toEqual([
      { builder: 'vite', server: 'vite' },
      { builder: 'webpack', server: 'nitro' },
    ])
  })
})
