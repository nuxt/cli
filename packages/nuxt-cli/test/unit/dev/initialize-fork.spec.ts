import type { ProgressSnapshot } from '../../../src/utils/progress-snapshot'

import { EventEmitter } from 'node:events'
import process from 'node:process'

import { afterAll, expect, it, vi } from 'vitest'

const { progressListeners } = vi.hoisted(() => ({
  progressListeners: [] as Array<(snapshot: Partial<ProgressSnapshot>) => void>,
}))

vi.mock('../../../src/dev/utils', () => ({
  NuxtDevServer: class extends EventEmitter {
    listener = {
      url: 'http://127.0.0.1:3000',
      close: () => Promise.resolve(),
    }

    shutdown = vi.fn()
    close = vi.fn(() => Promise.resolve())
    releaseLock = vi.fn()
    load = vi.fn(() => Promise.resolve())
    progress = {
      onUpdate: (listener: (snapshot: Partial<ProgressSnapshot>) => void) => {
        progressListeners.push(listener)
        return () => {}
      },
      close: vi.fn(),
      snapshot: undefined,
    }

    init = vi.fn(() => Promise.resolve())
  },
}))

const events = [
  'SIGINT',
  'SIGTERM',
  'disconnect',
  'unhandledRejection',
  'message',
] as const
const emitter: EventEmitter = process
const listeners = new Map(events.map(event => [
  event,
  new Set(emitter.listeners(event)),
]))
const send = vi.fn(() => true)
const saved = { send: process.send, title: process.title }
process.send = send
process.title = 'node'
vi.stubEnv('__NUXT__FORK', '1')
vi.stubEnv('__NUXT_DEV_PIPED_TTY__', '')

const { initialize } = await import('../../../src/dev/index')

afterAll(() => {
  process.send = saved.send
  process.title = saved.title
  vi.unstubAllEnvs()
  for (const event of events) {
    for (const listener of emitter.listeners(event)) {
      if (!listeners.get(event)!.has(listener)) {
        emitter.off(event, listener as (...args: any[]) => void)
      }
    }
  }
})

it('should tell the parent about a render in flight without the panel', async () => {
  await initialize({
    cwd: process.cwd(),
    args: {},
  } as never)
  send.mockClear()

  for (const listener of progressListeners) {
    listener({
      status: 'ready',
      serving: false,
      pending: { label: 'GET /', startedAt: 0 },
    })
  }

  expect(send).toHaveBeenCalledWith({
    type: 'nuxt:internal:dev:rendering',
    pending: { label: 'GET /', startedAt: 0 },
    awaiting: true,
  })
})
