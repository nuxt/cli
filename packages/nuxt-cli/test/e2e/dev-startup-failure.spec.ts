import { writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { join } from 'node:path'
import { getPort } from 'get-port-please'
import { describe, expect, it } from 'vitest'
import { initialize } from '../../src/dev'
import { createDevFixture } from '../utils'

const fixtureDir = await createDevFixture('dev-startup-failure')

function acceptsConnections(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port })
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })
}

describe('dev server startup failure', () => {
  it.each([
    ['while loading modules', 'modules:done'],
    ['after the listener is confirmed', 'build:before'],
  ])('should release the port when startup throws %s', { timeout: 90_000 }, async (_, hook) => {
    await writeFile(
      join(fixtureDir, 'nuxt.config.ts'),
      `export default defineNuxtConfig({ hooks: { '${hook}'() { throw new Error('startup failed in ${hook}') } } })\n`,
    )

    const host = '127.0.0.1'
    const port = await getPort({ host, port: 3095 })
    await expect(initialize({ cwd: fixtureDir, args: {} }, {
      listenOverrides: { hostname: host, port },
      showBanner: false,
    })).rejects.toThrow(`startup failed in ${hook}`)

    expect(await acceptsConnections(host, port)).toBe(false)
  })
})
