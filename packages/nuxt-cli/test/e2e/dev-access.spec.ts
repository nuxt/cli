import type { IncomingHttpHeaders } from 'node:http'

import { request } from 'node:http'
import { connect } from 'node:net'
import { join } from 'node:path'
import { getPort } from 'get-port-please'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runCommand } from '../../src'
import { accessDir, GRANT_TTL_MS, hashSecret, writeGrant } from '../../src/dev/access/store'
import { createDevFixture } from '../utils'

const fixtureDir = await createDevFixture('dev-access')
const host = '127.0.0.1'

/** Headers of a client on another device, reaching this machine through a proxy. */
const REMOTE = { 'x-forwarded-for': '203.0.113.20' }

function send(port: number, path: string, headers: Record<string, string> = {}): Promise<{ status: number, headers: IncomingHttpHeaders, body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host, port, path, headers }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        body += chunk
      })
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }))
    })
    req.once('error', reject)
    req.end()
  })
}

/** Status line of a WebSocket upgrade, as the bundler's HMR client would send it. */
function upgradeStatus(port: number, path: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, host)
    socket.once('error', reject)
    socket.once('data', (data) => {
      socket.destroy()
      resolve(Number(String(data).split(' ')[1]))
    })
    const lines = Object.entries({
      'Host': `${host}:${port}`,
      'Upgrade': 'websocket',
      'Connection': 'Upgrade',
      'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Protocol': 'vite-hmr',
      ...headers,
    }).map(([name, value]) => `${name}: ${value}`)
    socket.write(`GET ${path} HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n`)
  })
}

describe('dev server access control', () => {
  let port: number
  let close: () => Promise<void>

  beforeAll(async () => {
    port = await getPort({ host, port: 3680 })
    const { result } = await runCommand('dev', [`--host=${host}`, `--port=${port}`, `--cwd=${fixtureDir}`]) as any
    close = result.close
    // The first page compiles the bundler's client, which the checks below request.
    expect((await send(port, '/', { accept: 'text/html' })).status).toBe(200)
  }, 120_000)

  afterAll(async () => {
    await close?.()
  })

  it('should serve this machine, including the bundler and its HMR socket', async () => {
    expect((await send(port, '/_nuxt/@vite/client')).status).toBe(200)
    expect(await upgradeStatus(port, '/_nuxt/')).toBe(101)
  })

  it('should keep the app, the bundler and its HMR socket from another device', async () => {
    const page = await send(port, '/', { ...REMOTE, 'accept': 'text/html', 'sec-fetch-mode': 'navigate' })
    expect(page.status).toBe(403)
    expect(page.body).toContain('Request access')
    expect(page.body).not.toMatch(/nuxt/i)

    for (const path of [
      '/_nuxt/@vite/client',
      '/api/test-cookies',
      '/_nuxt/@fs/etc/hosts',
      '/__nuxt_dev__/progress',
    ]) {
      const reply = await send(port, path, REMOTE)
      expect(reply.status, path).toBe(403)
      expect(reply.headers['x-dev-access'], path).toBe('blocked')
    }
    expect(await upgradeStatus(port, '/_nuxt/', { 'X-Forwarded-For': '203.0.113.20' })).toBe(403)
  })

  it('should keep the HMR socket from a page of another site', async () => {
    expect(await upgradeStatus(port, '/_nuxt/', { Origin: 'https://evil.example' })).toBe(403)
  })

  it('should let an approved client reach the app, the bundler and its HMR socket', async () => {
    await writeGrant(accessDir(fixtureDir), {
      kind: 'token',
      hash: hashSecret('e2e-token'),
      expires: Date.now() + GRANT_TTL_MS,
    })
    const approved = { ...REMOTE, 'x-nuxt-dev-token': 'e2e-token' }

    expect((await send(port, '/_nuxt/@vite/client', approved)).status).toBe(200)
    expect(await upgradeStatus(port, '/_nuxt/', approved)).toBe(101)
  })

  it('should never serve the approvals directory', async () => {
    await writeGrant(accessDir(fixtureDir), {
      kind: 'token',
      hash: hashSecret('listed-token'),
      expires: Date.now() + GRANT_TTL_MS,
    })
    const reply = await send(port, `/_nuxt/@fs${join(accessDir(fixtureDir), `token-${hashSecret('listed-token')}.json`)}`)

    expect(reply.status).toBe(404)
    expect(reply.headers['x-dev-access']).toBe('not-found')
  })
})
