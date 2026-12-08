import type { ProgressSnapshot } from '../../../src/utils/progress-snapshot'

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createPlainDevStatus } from '../../../src/commands/dev'
import { NOOP_CONTROLLER } from '../../../src/dev/tui/controller'

const { reportProgramStatus } = vi.hoisted(() => ({
  reportProgramStatus: vi.fn(),
}))

vi.mock('../../../src/utils/program-status', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/utils/program-status')>(),
  reportProgramStatus,
}))

function snapshot(overrides: Partial<ProgressSnapshot>): ProgressSnapshot {
  return {
    status: 'ready',
    phase: 'ready',
    message: 'Ready',
    index: 0,
    total: 0,
    progress: 1,
    elapsed: 0,
    phaseElapsed: 0,
    reload: false,
    serving: true,
    timings: [],
    ...overrides,
  } as ProgressSnapshot
}

const report = { id: 'r1', message: 'Cannot read properties of undefined\n    at setup (app.vue:3:1)' } as Parameters<typeof NOOP_CONTROLLER.pushReport>[0]

describe('plain dev status', () => {
  beforeEach(() => {
    reportProgramStatus.mockClear()
  })

  it('should keep an app error once a slow render finishes', () => {
    const plain = createPlainDevStatus()
    const ui = plain.wrap(NOOP_CONTROLLER)
    plain.reportListening({
      urls: [
        { url: 'http://localhost:3000/' },
      ],
    })
    ui.setStatus('ready')
    ui.pushReport(report)

    ui.setRendering({ label: 'GET /', startedAt: 0 })
    ui.setRendering(undefined)

    expect(reportProgramStatus).toHaveBeenLastCalledWith({ state: 'error', message: 'Cannot read properties of undefined' })

    ui.clearReport('r1')
    expect(reportProgramStatus).toHaveBeenLastCalledWith({ state: 'idle', message: 'http://localhost:3000/' })
  })

  it('should report the address the server settles on', () => {
    const plain = createPlainDevStatus()
    plain.reportListening({
      urls: [
        { url: 'http://localhost:3000/' },
      ],
    })
    plain.reportProgress(snapshot({}))

    plain.reportListening({
      urls: [
        { url: 'https://localhost:4000/' },
      ],
    })

    expect(reportProgramStatus).toHaveBeenLastCalledWith({ state: 'idle', message: 'https://localhost:4000/' })
  })

  it('should keep a failed load after a failed restart', () => {
    const plain = createPlainDevStatus()
    const ui = plain.wrap(NOOP_CONTROLLER)
    plain.reportProgress(snapshot({
      status: 'error',
      error: { message: 'Failed to load nuxt.config' } as ProgressSnapshot['error'],
    }))

    ui.setStatus('restarting', 'nuxt.config.ts changed')
    expect(reportProgramStatus).toHaveBeenLastCalledWith({ state: 'working', message: 'nuxt.config.ts changed' })

    ui.settleRestart()
    expect(reportProgramStatus).toHaveBeenLastCalledWith({ state: 'error', message: 'Failed to load nuxt.config' })
  })
})
