import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import process from 'node:process'

import { join, relative } from 'pathe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { accessDir, GRANT_TTL_MS, hashSecret, readGrants, writeGrant } from '../../../src/dev/access/store'
import { runCommand } from '../../../src/run'
import { logger } from '../../../src/utils/logger'
import { quoteArgument } from '../../../src/utils/shell-quote'

let cwd: string

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'nuxt-approve-'))
  await writeFile(join(cwd, 'nuxt.config.ts'), 'export default {}\n')
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(cwd, { recursive: true, force: true })
})

describe('nuxt approve', () => {
  it('should approve an address of the network', async () => {
    const success = vi.spyOn(logger, 'success').mockImplementation(() => {})

    await runCommand('approve', [cwd, '--ip', '::ffff:192.168.1.20'])

    expect(await readGrants(accessDir(cwd))).toEqual([
      expect.objectContaining({
        kind: 'ip',
        ip: '192.168.1.20',
        hash: hashSecret('192.168.1.20'),
      }),
    ])
    expect(success).toHaveBeenCalledWith(expect.stringMatching(/^Approved 192\.168\.1\.20 for 24 hours\. Every client connecting from it is let in, .*`nuxt approve --token`/))
  })

  it.each([
    ['127.0.0.1', /proxy and tunnel/],
    ['8.8.8.8', /public address/],
    ['example.com', /is not an IP address/],
  ])('should refuse to approve %s', async (ip, message) => {
    await expect(runCommand('approve', [cwd, `--ip=${ip}`])).rejects.toThrow(message)
    expect(await readGrants(accessDir(cwd))).toEqual([])
  })

  it('should print a token once, and store only its hash', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)

    await runCommand('approve', [cwd, '--token'])

    const token = String(stdout.mock.calls.at(-1)?.[0]).trim()
    expect(token).toMatch(/^[\w-]{43}$/)
    expect(String(stderr.mock.calls[0]?.[0])).toContain('x-nuxt-dev-token')
    const files = await readdir(accessDir(cwd))
    expect(files).toEqual([`token-${hashSecret(token)}.json`])
    expect(await readFile(join(accessDir(cwd), files[0]!), 'utf8')).not.toContain(token)
  })

  it('should list and revoke the approved clients', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {})
    const success = vi.spyOn(logger, 'success').mockImplementation(() => {})
    const expires = Date.now() + GRANT_TTL_MS
    await writeGrant(accessDir(cwd), {
      kind: 'ip',
      hash: hashSecret('192.168.1.20'),
      expires,
      ip: '192.168.1.20',
    })
    await writeGrant(accessDir(cwd), {
      kind: 'session',
      hash: hashSecret('browser'),
      expires,
    })

    await runCommand('approve', [cwd, '--list'])
    expect(info.mock.calls[0]?.[0]).toMatch(/IP address 192\.168\.1\.20[\s\S]*Browser/)

    await runCommand('approve', [cwd, '--reset'])
    expect(success).toHaveBeenCalledWith(expect.stringContaining('Revoked every approved client (2)'))
    expect(await readGrants(accessDir(cwd))).toEqual([])
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('should say when it cannot read the approved clients', async () => {
    await writeGrant(accessDir(cwd), {
      kind: 'token',
      hash: hashSecret('t'),
      expires: Date.now() + GRANT_TTL_MS,
    })
    await chmod(accessDir(cwd), 0o000)
    try {
      await expect(runCommand('approve', [cwd, '--list'])).rejects.toThrow('Cannot read the approved clients')
    }
    finally {
      await chmod(accessDir(cwd), 0o700)
    }
  })

  it('should list no clients when nothing was ever approved', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {})
    await runCommand('approve', [cwd, '--list'])
    expect(info.mock.calls[0]?.[0]).toMatch(/No client is approved/)
  })

  it('should point to the project above instead of approving clients of no dev server', async () => {
    await mkdir(join(cwd, 'server'))

    await expect(runCommand('approve', [
      join(cwd, 'server'),
      '--ip',
      '192.168.1.20',
    ])).rejects.toThrow(`nuxt approve --cwd ${quoteArgument(relative(process.cwd(), cwd), process.platform === 'win32')} --ip 192.168.1.20`)
    await expect(readdir(join(cwd, 'server'))).resolves.toEqual([])
  })

  it.skipIf(process.platform === 'win32')('should quote a directory with spaces in the suggested command', async () => {
    const project = join(cwd, 'my app')
    await mkdir(join(project, 'server'), { recursive: true })
    await writeFile(join(project, 'nuxt.config.ts'), 'export default {}\n')

    await expect(runCommand('approve', [
      join(project, 'server'),
      '--token',
    ])).rejects.toThrow(`nuxt approve --cwd ${quoteArgument(relative(process.cwd(), project), false)} --token`)
    expect(quoteArgument(relative(process.cwd(), project), false)).toMatch(/^'[\s\S]*my app'$/)
  })

  it.skipIf(process.platform === 'win32')('should quote a directory with shell separators in the suggested command', async () => {
    const project = join(cwd, 'a;b')
    await mkdir(join(project, 'server'), { recursive: true })
    await writeFile(join(project, 'nuxt.config.ts'), 'export default {}\n')

    await expect(runCommand('approve', [
      join(project, 'server'),
      '--token',
    ])).rejects.toThrow(/--cwd '[^']*a;b' --token/)
  })

  it('should ask for exactly one action', async () => {
    await expect(runCommand('approve', [cwd])).rejects.toThrow('Pass one of')
    await expect(runCommand('approve', [cwd, '--token', '--reset'])).rejects.toThrow('Pass one of')
  })
})
