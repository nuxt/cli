import type { TerminalBackground } from '../../src/utils/terminal-theme'

import process from 'node:process'

import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { beginDevUI } from '../../src/dev/tui/session'
import { resetProgramStatus } from '../../src/utils/program-status'

const background = vi.hoisted(() => ({
  resolve: (_value: TerminalBackground) => {},
}))

vi.mock('../../src/dev/tui/background', () => ({
  queryBackground: () => new Promise<TerminalBackground>((resolve) => {
    background.resolve = resolve
  }),
}))

vi.mock('std-env', async importOriginal => ({
  ...await importOriginal<typeof import('std-env')>(),
  isCI: false,
  isTest: false,
}))

const chunks: string[] = []
const restore: Array<() => void> = []

function statuses(): string[] {
  return chunks.filter(chunk => chunk.startsWith('\u001B]7501;'))
}

beforeEach(() => {
  chunks.length = 0
  resetProgramStatus()
  vi.stubEnv('TERM', 'xterm-256color')
  vi.stubEnv('__NUXT__FORK', '')
  const overrides = [
    [process.stdout, 'isTTY', true],
    [process.stdout, 'columns', 100],
    [process.stdout, 'rows', 30],
    [process.stdin, 'isTTY', true],
    [
      process.stdin,
      'setRawMode',
      () => process.stdin,
    ],
  ] as const
  for (const [target, key, value] of overrides) {
    const descriptor = Object.getOwnPropertyDescriptor(target, key)
    Object.defineProperty(target, key, { value, configurable: true })
    restore.push(() => descriptor
      ? Object.defineProperty(target, key, descriptor)
      : Reflect.deleteProperty(target, key))
  }
  const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    chunks.push(String(chunk))
    return true
  })
  restore.push(() => write.mockRestore())
})

afterEach(() => {
  for (const undo of restore.splice(0).reverse()) {
    undo()
  }
  vi.unstubAllEnvs()
  resetProgramStatus()
})

it('should not report status when the background reply arrives after teardown', async () => {
  const session = beginDevUI({ ci: false, test: false, version: '4.5.2' })!
  session.render()
  expect(statuses().at(-1)).toContain('state=working')

  session.teardown()
  expect(statuses().at(-1)).toContain('state=clear')

  background.resolve('light')
  await new Promise(resolve => setImmediate(resolve))

  expect(statuses().at(-1)).toContain('state=clear')
})
