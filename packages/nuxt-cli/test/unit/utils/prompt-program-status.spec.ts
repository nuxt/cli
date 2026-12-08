import { Buffer } from 'node:buffer'
import process from 'node:process'

import { expect, it, vi } from 'vitest'

import { askQuestion } from '../../../src/utils/console'
import { reportProgramStatus, resetProgramStatus } from '../../../src/utils/program-status'
import { registerTerminalWriter } from '../../../src/utils/stdout'

vi.mock('std-env', async importOriginal => ({
  ...await importOriginal<typeof import('std-env')>(),
  isCI: false,
  isTest: false,
}))

it.each([false, true])('reports blocked status during askQuestion and restores prior state (reject=%s)', async (reject) => {
  const tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true })
  vi.stubEnv('TERM', 'xterm-256color')
  vi.stubEnv('__NUXT__FORK', '')

  const written: string[] = []
  const unregister = registerTerminalWriter(process.stdout, ((chunk: string) => {
    written.push(String(chunk))
    return true
  }) as typeof process.stdout.write)
  const failure = new Error('question failed')
  resetProgramStatus()

  try {
    reportProgramStatus({ state: 'working', message: 'Preparing Nuxt' })
    const base = written[0]

    const answer = askQuestion(async () => {
      const blocked = written.at(-1)!
      expect(blocked).toContain('state=blocked:app=nuxt:kind=permission')
      const encoded = /:msg=([A-Za-z0-9+/=]+)/.exec(blocked)![1]!
      expect(Buffer.from(encoded, 'base64').toString('utf8')).toBe('Install dependencies?')
      reportProgramStatus({ state: 'working', message: 'Preparing Nuxt' })
      expect(written.at(-1)).toBe(blocked)
      if (reject) {
        throw failure
      }
      return 'accepted'
    }, { kind: 'permission', message: 'Install dependencies?' })

    if (reject) {
      await expect(answer).rejects.toBe(failure)
    }
    else {
      await expect(answer).resolves.toBe('accepted')
    }
    expect(written).toHaveLength(3)
    expect(written.at(-1)).toBe(base)
  }
  finally {
    unregister()
    resetProgramStatus()
    vi.unstubAllEnvs()
    if (tty) {
      Object.defineProperty(process.stdout, 'isTTY', tty)
    }
    else {
      Reflect.deleteProperty(process.stdout, 'isTTY')
    }
  }
})
