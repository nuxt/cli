import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { getPort } from 'get-port-please'
import { describe, expect, it } from 'vitest'
import { runCommand } from '../../src'
import { createDevFixture } from '../utils'

const fixtureDir = await createDevFixture('cors-origins')

const LISTED = 'http://localhost:5173'
const LOOPBACK = 'http://127.0.0.1:3001'
const OUTSIDE = 'https://example.com'

/** Which of the origins may read a Vite route of a dev server started with `args`. */
async function resolveReadableOrigins(origin: string | string[] | undefined, args: string[]): Promise<string[]> {
  await writeFile(join(fixtureDir, 'nuxt.config.ts'), `export default ${JSON.stringify({
    devServer: {
      cors: { origin },
    },
  })}\n`)
  const port = await getPort({ port: 3660 })
  const { result: { listener, close } } = await runCommand('dev', [`--port=${port}`, `--cwd=${fixtureDir}`, ...args]) as any
  const host = listener.address.address === '::1'
    ? '[::1]'
    : '127.0.0.1'

  try {
    const readable: string[] = []
    for (const candidate of [LISTED, LOOPBACK, OUTSIDE]) {
      const response = await fetch(`http://${host}:${port}/_nuxt/@vite/client`, {
        headers: { origin: candidate },
      })
      await response.body?.cancel()
      const allowed = response.headers.get('access-control-allow-origin')
      if (allowed === '*' || allowed === candidate) {
        readable.push(candidate)
      }
    }
    return readable
  }
  finally {
    await close()
  }
}

describe('dev server cors origins', () => {
  describe.each<{ name: string, args: string[] }>([
    { name: 'without `--host`', args: [] },
    {
      name: 'with a bare `--host`',
      args: ['--host'],
    },
    {
      name: 'with `--host=127.0.0.1`',
      args: ['--host=127.0.0.1'],
    },
    {
      name: 'with `--host=0.0.0.0`',
      args: ['--host=0.0.0.0'],
    },
  ])('$name', ({ args }) => {
    it.each([
      {
        name: 'only a configured list',
        origin: [LISTED],
        expected: [LISTED],
      },
      {
        name: 'only a configured string',
        origin: LISTED,
        expected: [LISTED],
      },
      {
        name: 'any origin for a configured `*`',
        origin: '*',
        expected: [LISTED, LOOPBACK, OUTSIDE],
      },
      {
        name: 'loopback origins when nothing is configured',
        origin: undefined,
        expected: [LISTED, LOOPBACK],
      },
    ])('should allow $name', { timeout: 120_000 }, async ({ origin, expected }) => {
      expect(await resolveReadableOrigins(origin, args)).toEqual(expected)
    })
  })
})
