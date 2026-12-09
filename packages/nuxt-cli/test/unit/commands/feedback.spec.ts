import { Buffer } from 'node:buffer'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import process from 'node:process'

import { runCommand } from 'citty'
import { join } from 'pathe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { version as cliVersion } from '../../../package.json'
import feedback from '../../../src/commands/feedback'

const { openBrowser } = vi.hoisted(() => ({
  openBrowser: vi.fn(async () => {}),
}))

vi.mock('../../../src/dev/listen', () => ({ openBrowser }))
vi.mock('std-env', async importOriginal => ({
  ...await importOriginal<typeof import('std-env')>(),
  isCI: false,
}))

const report = {
  schemaVersion: 1,
  product: 'nuxt',
  title: 'Une requête de trop après navigation',
  versions: { nuxt: '4.0.0-agent' },
}

function decode(url: string) {
  return JSON.parse(Buffer.from(url.split('#report=')[1]!, 'base64url').toString('utf8'))
}

describe('feedback command', () => {
  let dir: string
  let stdout: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'nuxt-feedback-'))
    stdout = ''
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout += chunk
      return true
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    openBrowser.mockClear()
    process.exitCode = undefined
  })

  it('prints and opens a review URL carrying the report and the installed CLI version', async () => {
    await writeFile(join(dir, 'report.json'), JSON.stringify(report))

    await runCommand(feedback, {
      rawArgs: ['report.json', '--cwd', dir],
    })

    const url = stdout.match(/^https:\/\/nuxt\.com\/agent-feedback#report=[\w-]+$/m)?.[0]
    expect(url).toBeDefined()
    // The agent's own entries win over what the CLI detects; the rest is filled in.
    expect(decode(url!)).toMatchObject({
      ...report,
      versions: { cli: cliVersion, nuxt: '4.0.0-agent' },
    })
    expect(openBrowser).toHaveBeenCalledWith(url)
  })

  it('redacts private data and fills in the reporter before building the URL', async () => {
    await writeFile(join(dir, 'report.json'), JSON.stringify({
      product: 'nuxt',
      title: 'Build fails for jane@acme.dev',
      steps: ['Open /Users/jane/acme/app.vue and call https://api.acme.dev/orders'],
    }))

    await runCommand(feedback, {
      rawArgs: [
        'report.json',
        '--cwd',
        dir,
        '--no-open',
      ],
    })

    const url = stdout.match(/^https:\S+$/m)![0]
    const sent = decode(url)
    expect(JSON.stringify(sent)).not.toMatch(/jane|acme/)
    expect(sent).toMatchObject({
      schemaVersion: 1,
      title: 'Build fails for [email]',
      steps: ['Open [path] and call [url]'],
      agentVersion: 'unknown',
      model: 'unknown',
      reasoningEffort: 'unknown',
    })
    expect(sent.agent).toBeTypeOf('string')
  })

  it('prints the protocol from nuxt.com with --instructions, and nothing when feedback is paused', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('# Nuxt agent feedback protocol', { status: 200 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))

    await runCommand(feedback, {
      rawArgs: ['--instructions'],
    })
    expect(stdout).toBe('# Nuxt agent feedback protocol')
    expect(fetchMock).toHaveBeenCalledWith('https://nuxt.com/agent-feedback/protocol.md', expect.anything())

    stdout = ''
    await runCommand(feedback, {
      rawArgs: ['--instructions'],
    })
    expect(stdout).toBe('')
    expect(process.exitCode).toBeUndefined()
  })

  it('only prints the URL with --no-open', async () => {
    await writeFile(join(dir, 'report.json'), JSON.stringify(report))

    await runCommand(feedback, {
      rawArgs: [
        'report.json',
        '--cwd',
        dir,
        '--no-open',
      ],
    })

    expect(stdout).toContain('/agent-feedback#report=')
    expect(openBrowser).not.toHaveBeenCalled()
  })

  it('rejects a report of another schema version without opening anything', async () => {
    await writeFile(join(dir, 'report.json'), JSON.stringify({ ...report, schemaVersion: 6 }))

    await runCommand(feedback, {
      rawArgs: ['report.json', '--cwd', dir],
    })

    expect(process.exitCode).toBe(1)
    expect(stdout).not.toContain('#report=')
    expect(openBrowser).not.toHaveBeenCalled()
  })
})
