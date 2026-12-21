import type { IncomingHttpHeaders, IncomingMessage } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import type { AccessNotice } from '../../../src/dev/access/notify'

import { Buffer } from 'node:buffer'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { request } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'

import { join } from 'pathe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ACCESS_PATH, DevAccessGuard } from '../../../src/dev/access/guard'
import { retireAccessNotices, showAccessNotice } from '../../../src/dev/access/notify'
import { TOKEN_HEADER } from '../../../src/dev/access/request'
import { accessDir, GRANT_TTL_MS, hashSecret, removeGrants, writeGrant } from '../../../src/dev/access/store'
import { logger } from '../../../src/utils/logger'
import { registerTerminalHost } from '../../../src/utils/terminal-host'

const { buildNuxt, loadNuxt, writeTypes } = vi.hoisted(() => ({
  buildNuxt: vi.fn(),
  loadNuxt: vi.fn(),
  writeTypes: vi.fn(),
}))

vi.mock('../../../src/utils/kit', () => ({
  loadKit: () => Promise.resolve({ buildNuxt, loadNuxt, writeTypes }),
  tryResolveNuxt: () => undefined,
}))

const { NuxtDevServer } = await import('../../../src/dev/utils')
const { loadDevServerHint } = await import('../../../src/utils/dev-hint')

type Hook = (...args: any[]) => unknown
type DevServer = InstanceType<typeof NuxtDevServer>

let cwd: string
let notices: AccessNotice[]
const servers: DevServer[] = []
/** Headers of every request the app received. */
let appSaw: IncomingHttpHeaders[]
/** Upgrades the app received, and those a listener added by a module or the bundler received. */
let upgrades: { app: Socket[], listener: string[] }

function createNuxt(options: Record<string, any> = {}) {
  const hooks = new Map<string, Hook[]>()
  const hook = (name: string, fn: Hook) => void hooks.set(name, [
    ...hooks.get(name) || [],
    fn,
  ])
  const callHook = async (name: string, ...args: unknown[]) => {
    for (const fn of hooks.get(name) || []) {
      await fn(...args)
    }
  }
  hook('listen', (server: EventEmitter) => {
    server.on('upgrade', (req: IncomingMessage) => upgrades.listener.push(req.url!))
  })
  return {
    callHook,
    hook,
    hooks: { hook, hookOnce: hook, callHook },
    options: {
      buildDir: join(cwd, '.nuxt'),
      rootDir: cwd,
      app: { baseURL: '/', buildAssetsDir: '/_nuxt/' },
      devServer: {},
      vite: {},
      _layers: [],
      ...options,
    },
    ready: () => Promise.resolve(),
    close: () => Promise.resolve(),
    server: {
      handler: (req: IncomingMessage, res: any) => {
        appSaw.push({ ...req.headers })
        res.statusCode = 200
        res.end('app')
      },
      upgrade: (_req: IncomingMessage, socket: Socket) => {
        upgrades.app.push(socket)
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
      },
    },
  }
}

async function startServer(config: Record<string, any> = {}, listenOverrides: Record<string, any> = {}): Promise<{ server: DevServer, port: number }> {
  loadNuxt.mockImplementation(() => Promise.resolve(createNuxt(config)))
  const server = new NuxtDevServer({
    cwd,
    dotenv: {},
    overrides: {},
    listenOverrides: {
      hostname: '127.0.0.1',
      port: 0,
      showURL: false,
      qr: false,
      ...listenOverrides,
    },
    accessNotice: notice => notices.push(notice),
  })
  servers.push(server)
  await server.init()
  return { server, port: (server.listener.address as AddressInfo).port }
}

interface Reply {
  status: number
  headers: IncomingHttpHeaders
  body: string
}

/** Send a request over loopback with headers `fetch` would not let a caller set. */
function send(port: number, options: { method?: string, path?: string, headers?: Record<string, string>, body?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port,
      method: options.method ?? 'GET',
      path: options.path ?? '/',
      headers: {
        ...options.body !== undefined
          ? {
              'content-type': 'application/x-www-form-urlencoded',
              'content-length': String(Buffer.byteLength(options.body)),
            }
          : {},
        ...options.headers,
      },
    }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        body += chunk
      })
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }))
    })
    req.once('error', reject)
    req.end(options.body)
  })
}

/** Headers of a browser on another device, reaching this machine through a tunnel. */
const REMOTE_BROWSER = {
  'host': 'shared.example.test',
  'x-forwarded-for': '203.0.113.20',
  'accept': 'text/html,application/xhtml+xml',
  'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-site': 'none',
}

function hiddenInput(body: string, name: string): string | undefined {
  return new RegExp(`name="${name}" value="([^"]*)"`).exec(body)?.[1]
}

/** Walk the access page as a browser without JavaScript would, up to the code being shown. */
async function requestCode(port: number, extra: Record<string, string> = {}): Promise<{ secret: string, code: string, id: string }> {
  const form = new URLSearchParams({ action: 'request', ...extra })
  const reply = await send(port, {
    method: 'POST',
    path: ACCESS_PATH,
    headers: { ...REMOTE_BROWSER, origin: 'http://shared.example.test' },
    body: form.toString(),
  })
  expect(reply.status).toBe(200)
  const notice = notices.findLast(notice => notice.kind === 'code')
  if (notice?.kind !== 'code') {
    throw new Error('no access code was shown')
  }
  return {
    secret: hiddenInput(reply.body, 'secret')!,
    code: notice.code,
    id: notice.id,
  }
}

function verify(port: number, fields: Record<string, string>): Promise<Reply> {
  const form = new URLSearchParams({ action: 'verify', ...fields })
  return send(port, {
    method: 'POST',
    path: ACCESS_PATH,
    headers: { ...REMOTE_BROWSER, origin: 'http://shared.example.test' },
    body: form.toString(),
  })
}

function sessionCookie(reply: Reply): string {
  const cookie = reply.headers['set-cookie']?.[0]
  expect(cookie).toBeDefined()
  return cookie!.split(';')[0]!
}

/** Open a WebSocket upgrade by hand and report the status line, then keep the socket open. */
function upgrade(port: number, path: string, headers: Record<string, string>): Promise<{ status: number, socket: Socket }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1')
    socket.once('error', reject)
    socket.once('data', (data) => {
      resolve({
        status: Number(String(data).split(' ')[1]),
        socket,
      })
    })
    const lines = Object.entries({
      'Host': '127.0.0.1',
      'Upgrade': 'websocket',
      'Connection': 'Upgrade',
      'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
      'Sec-WebSocket-Version': '13',
      ...headers,
    }).map(([name, value]) => `${name}: ${value}`)
    socket.write(`GET ${path} HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n`)
  })
}

/** Drive the handler as a peer at `remoteAddress`, which no loopback socket can be. */
async function serveAsPeer(server: DevServer, remoteAddress: string, options: { path?: string, headers?: Record<string, string>, body?: string } = {}): Promise<{ status: number, body: string, headers: Record<string, string> }> {
  const res = new EventEmitter() as any
  res.statusCode = 200
  res.headersSent = false
  res.writableEnded = false
  res.body = ''
  res.headers = {}
  res.setHeader = (name: string, value: string) => {
    res.headers[name] = value
  }
  res.end = (chunk?: string | Buffer) => {
    if (chunk) {
      res.body += String(chunk)
    }
    res.writableEnded = true
    res.headersSent = true
    res.emit('close')
  }
  const closed = new Promise<void>(resolve => res.once('close', resolve))
  const req = Object.assign(Readable.from(options.body === undefined
    ? []
    : [
        Buffer.from(options.body),
      ]), {
    url: options.path ?? '/',
    method: options.body === undefined
      ? 'GET'
      : 'POST',
    headers: {
      accept: 'text/html',
      ...options.body === undefined
        ? {}
        : {
            'content-type': 'application/x-www-form-urlencoded',
            'content-length': String(Buffer.byteLength(options.body)),
          },
      ...options.headers,
    },
    rawHeaders: [],
    socket: { remoteAddress },
  })
  await server.handler(req as unknown as IncomingMessage, res)
  await closed
  return { status: res.statusCode, body: res.body, headers: res.headers }
}

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'nuxt-dev-access-'))
  notices = []
  appSaw = []
  upgrades = { app: [], listener: [] }
  buildNuxt.mockResolvedValue(undefined)
  writeTypes.mockResolvedValue(undefined)
})

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const socket of upgrades.app) {
    socket.destroy()
  }
  for (const server of servers.splice(0)) {
    server.shutdown()
    server.releaseLock()
    await server.close().catch(() => {})
    await server.listener?.close().catch(() => {})
  }
  await rm(cwd, { recursive: true, force: true, maxRetries: 3 })
})

describe('dev server access control', () => {
  it('should let this machine through, without the access credentials', async () => {
    const { port } = await startServer()

    const reply = await send(port, {
      headers: { cookie: `theme=dark; dev_access_${hashSecret(cwd).slice(0, 8)}=secret`, [TOKEN_HEADER]: 'token' },
    })

    expect(reply).toMatchObject({ status: 200, body: 'app' })
    expect(appSaw.at(-1)).toMatchObject({ cookie: 'theme=dark' })
    expect(appSaw.at(-1)).not.toHaveProperty(TOKEN_HEADER)
  })

  it('should show a browser on another device the access page, and nothing of the app', async () => {
    const { port } = await startServer()

    const reply = await send(port, { path: '/admin?tab=1', headers: REMOTE_BROWSER })

    expect(reply.status).toBe(403)
    expect(reply.headers['x-dev-access']).toBe('device')
    expect(reply.headers['content-security-policy']).toContain(`default-src 'none'`)
    expect(reply.body).toContain('Request access')
    expect(hiddenInput(reply.body, 'return')).toBe('/admin?tab=1')
    expect(reply.body).not.toMatch(/nuxt|<script/i)
    expect(appSaw).toEqual([])
  })

  it('should tell a client without a browser how to get access', async () => {
    const { port } = await startServer()

    const text = await send(port, {
      headers: {
        'host': 'shared.example.test',
        'x-forwarded-for': '203.0.113.20',
        'accept': '*/*',
        'user-agent': 'curl/8.7.1',
      },
    })
    const json = await send(port, {
      headers: { 'host': 'shared.example.test', 'x-forwarded-for': '203.0.113.20', 'accept': 'application/json' },
    })

    expect(text.status).toBe(403)
    expect(text.body).toContain('Forbidden: This development server is protected.')
    expect(text.body).toContain('nuxt approve --token')
    expect(text.body).toContain(`http://shared.example.test/?ip`)
    expect(JSON.parse(json.body)).toMatchObject({ error: 'Forbidden', message: 'This development server is protected.' })
    expect(appSaw).toEqual([])
  })

  it.each([
    ['x-forwarded-for', '192.168.1.20'],
    ['x-real-ip', '192.168.1.20'],
    ['cf-connecting-ip', '192.168.1.20'],
    ['forwarded', 'for=192.168.1.20'],
    ['x-forwarded-host', 'abc.trycloudflare.com'],
  ])('should not trust a request a proxy on this machine forwarded with `%s`', async (name, value) => {
    const { port } = await startServer()

    const reply = await send(port, {
      headers: { [name]: value, accept: 'application/json' },
    })

    expect(reply.status).toBe(403)
    expect(reply.headers['x-dev-access']).toBe('blocked')
  })

  it('should not trust a hostname that could be rebound to this machine', async () => {
    const { port } = await startServer()

    const reply = await send(port, {
      headers: { host: `rebinding.example:${port}`, accept: 'application/json' },
    })

    expect(reply.status).toBe(403)
    expect(appSaw).toEqual([])
  })

  it('should approve a browser with the code shown in the terminal, without JavaScript', async () => {
    const { port } = await startServer()

    const { secret, code, id } = await requestCode(port, { return: '/admin?tab=1' })
    expect(code).toMatch(/^[A-Z2-9]{4}$/)
    expect(notices.at(-1)).toMatchObject({ kind: 'code', label: 'Safari, iPhone', ring: true })

    const wrong = await verify(port, {
      secret,
      code: code === 'AAAA'
        ? 'BBBB'
        : 'AAAA',
      return: '/admin?tab=1',
    })
    expect(wrong.status).toBe(403)
    expect(wrong.body).toContain('Wrong code. 4 tries left.')

    const approved = await verify(port, {
      secret,
      code: code.toLowerCase(),
      return: '/admin?tab=1',
    })
    expect(approved.status).toBe(303)
    expect(approved.headers.location).toBe('/admin?tab=1')
    expect(approved.headers['set-cookie']?.[0]).toMatch(/^dev_access_[\da-f]{8}=[\w-]{43}; Path=\/; HttpOnly; SameSite=Lax; Max-Age=86400$/)
    expect(notices.at(-1)).toEqual({ kind: 'dismiss', id })

    const cookie = sessionCookie(approved)
    const reply = await send(port, {
      path: '/admin',
      headers: { ...REMOTE_BROWSER, cookie: `${cookie}; theme=dark` },
    })
    expect(reply).toMatchObject({ status: 200, body: 'app' })
    expect(appSaw.at(-1)!.cookie).toBe('theme=dark')

    expect(await verify(port, { secret, code })).toMatchObject({ status: 410 })
  })

  it('should not send an approved browser to another site', async () => {
    const { port } = await startServer()

    const { secret, code } = await requestCode(port, { return: '//evil.example/' })
    const approved = await verify(port, { secret, code, return: '//evil.example/' })

    expect(approved.status).toBe(303)
    expect(approved.headers.location).toBe('/')

    const page = await send(port, { path: `${ACCESS_PATH}?return=${encodeURIComponent('https://evil.example')}`, headers: REMOTE_BROWSER })
    expect(page.body).not.toContain('evil.example')
  })

  it('should pause the access codes of a client that typed too many wrong ones, and only that client', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {})
    const { server } = await startServer()
    const lan = { host: '192.168.1.10:3000', origin: 'http://192.168.1.10:3000' }
    const request = async (peer: string) => {
      const reply = await serveAsPeer(server, peer, { path: ACCESS_PATH, headers: lan, body: 'action=request' })
      const notice = notices.at(-1) as Extract<AccessNotice, { kind: 'code' }>
      return {
        reply,
        secret: hiddenInput(reply.body, 'secret')!,
        code: notice.code,
      }
    }
    const verify = (peer: string, secret: string, code: string) => serveAsPeer(server, peer, { path: ACCESS_PATH, headers: lan, body: `action=verify&secret=${secret}&code=${code}` })

    let last: Awaited<ReturnType<typeof verify>> | undefined
    for (let round = 0; round < 2; round++) {
      const { secret, code } = await request('192.168.1.20')
      for (let i = 0; i < 5; i++) {
        last = await verify('192.168.1.20', secret, code === 'AAAA'
          ? 'BBBB'
          : 'AAAA')
      }
    }

    expect(last!.body).toContain('Too many were typed: try again later.')
    expect(info).toHaveBeenCalledWith(expect.stringContaining('Access codes from 192.168.1.20 are paused'))
    expect((await serveAsPeer(server, '192.168.1.20', { path: ACCESS_PATH, headers: lan, body: 'action=request' })).status).toBe(429)
    const other = await request('192.168.1.21')
    expect((await verify('192.168.1.21', other.secret, other.code)).status).toBe(303)
  })

  it('should end a request after five wrong codes', async () => {
    const { port } = await startServer()
    const { secret, code } = await requestCode(port)
    const wrong = code === 'AAAA'
      ? 'BBBB'
      : 'AAAA'

    const replies: Reply[] = []
    for (let i = 0; i < 5; i++) {
      replies.push(await verify(port, { secret, code: wrong }))
    }

    expect(replies.at(-1)!.body).toContain('Wrong code. Request a new one.')
    expect(await verify(port, { secret, code })).toMatchObject({ status: 410 })
  })

  it('should refuse more pending requests than a device needs', async () => {
    const { port } = await startServer()
    for (let i = 0; i < 3; i++) {
      await requestCode(port)
    }

    const reply = await send(port, {
      method: 'POST',
      path: ACCESS_PATH,
      headers: { ...REMOTE_BROWSER, origin: 'http://shared.example.test' },
      body: 'action=request',
    })

    expect(reply.status).toBe(429)
  })

  it('should refuse the access forms when another site posts them', async () => {
    const { port } = await startServer()

    const reply = await send(port, {
      method: 'POST',
      path: ACCESS_PATH,
      headers: { ...REMOTE_BROWSER, 'origin': 'https://evil.example', 'sec-fetch-site': 'cross-site' },
      body: 'action=request',
    })

    expect(reply.status).toBe(403)
    expect(reply.body).toContain('Invalid request.')
    expect(notices).toEqual([])
  })

  it('should refuse an oversized or undeclared form body', async () => {
    const { port } = await startServer()

    const oversized = await send(port, {
      method: 'POST',
      path: ACCESS_PATH,
      headers: { ...REMOTE_BROWSER, origin: 'http://shared.example.test' },
      body: `action=request&x=${'a'.repeat(5000)}`,
    })

    expect(oversized.body).toContain('Invalid request.')
    expect(notices).toEqual([])
  })

  it('should refuse cross-site requests from this machine, apart from navigations', async () => {
    const { port } = await startServer()

    const fetched = await send(port, {
      headers: {
        'origin': 'https://evil.example',
        'sec-fetch-site': 'cross-site',
        'sec-fetch-mode': 'cors',
        'accept': 'application/json',
      },
    })
    const navigated = await send(port, {
      headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' },
    })

    expect(fetched.status).toBe(403)
    expect(fetched.headers['x-dev-access']).toBe('cross-site')
    expect(navigated).toMatchObject({ status: 200, body: 'app' })
  })

  it('should let the origins of `devServer.cors` send cross-site requests', async () => {
    const { port } = await startServer({
      devServer: {
        cors: {
          origin: ['https://cms.example'],
        },
      },
    })

    const reply = await send(port, {
      headers: { 'origin': 'https://cms.example', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' },
    })

    expect(reply).toMatchObject({ status: 200, body: 'app' })
  })

  it('should let a token from `nuxt approve --token` through until it is revoked', async () => {
    const { port } = await startServer()
    await writeGrant(accessDir(cwd), {
      kind: 'token',
      hash: hashSecret('device-token'),
      expires: Date.now() + GRANT_TTL_MS,
    })
    const headers = {
      'host': 'shared.example.test',
      'x-forwarded-for': '203.0.113.20',
      'accept': 'application/json',
      [TOKEN_HEADER]: 'device-token',
    }

    expect(await send(port, { headers })).toMatchObject({ status: 200, body: 'app' })
    expect(appSaw.at(-1)).not.toHaveProperty(TOKEN_HEADER)

    await removeGrants(accessDir(cwd))
    await vi.waitFor(async () => expect((await send(port, { headers })).status).toBe(403), { timeout: 5000 })
  })

  it('should close a streamed response once its approval is revoked', async () => {
    const { port } = await startServer()
    await writeGrant(accessDir(cwd), {
      kind: 'token',
      hash: hashSecret('device-token'),
      expires: Date.now() + GRANT_TTL_MS,
    })

    const closed = new Promise<number>((resolve, reject) => {
      const req = request({
        host: '127.0.0.1',
        port,
        path: '/__nuxt_dev__/progress',
        headers: { 'x-forwarded-for': '203.0.113.20', [TOKEN_HEADER]: 'device-token' },
      }, (res) => {
        res.resume()
        res.once('close', () => resolve(res.statusCode!))
        void removeGrants(accessDir(cwd))
      })
      req.once('error', reject)
      req.end()
    })

    await expect(closed).resolves.toBe(200)
  })

  it('should let an approved IP address through for requests to an IP address only', async () => {
    const { server } = await startServer()
    await writeGrant(accessDir(cwd), {
      kind: 'ip',
      hash: hashSecret('192.168.1.20'),
      expires: Date.now() + GRANT_TTL_MS,
      ip: '192.168.1.20',
    })

    expect(await serveAsPeer(server, '192.168.1.20', {
      headers: { host: '192.168.1.10:3000' },
    })).toMatchObject({ status: 200, body: 'app' })
    expect(await serveAsPeer(server, '::ffff:192.168.1.20', {
      headers: { host: '192.168.1.10:3000' },
    })).toMatchObject({ status: 200 })
    expect(await serveAsPeer(server, '192.168.1.20', {
      headers: { host: 'rebinding.example' },
    })).toMatchObject({ status: 403 })
    expect(await serveAsPeer(server, '192.168.1.20', {
      headers: { host: '192.168.1.10:3000', origin: 'https://evil.example' },
    })).toMatchObject({ status: 403 })
    expect(await serveAsPeer(server, '192.168.1.21', {
      headers: { host: '192.168.1.10:3000' },
    })).toMatchObject({ status: 403 })
  })

  it('should approve the address of a device on the network from the access page', async () => {
    const { server } = await startServer()
    const lan = { host: '192.168.1.10:3000', origin: 'http://192.168.1.10:3000' }

    const page = await serveAsPeer(server, '192.168.1.20', {
      path: '/?ip',
      headers: { host: lan.host },
    })
    expect(hiddenInput(page.body, 'ip')).toBe('1')
    expect(hiddenInput(page.body, 'return')).toBe('/')

    const requested = await serveAsPeer(server, '192.168.1.20', { path: ACCESS_PATH, headers: lan, body: 'action=request&ip=1' })
    expect(requested.body).toContain('type="checkbox" checked> Allow any request from 192.168.1.20')
    const notice = notices.at(-1) as Extract<AccessNotice, { kind: 'code' }>

    const verified = await serveAsPeer(server, '192.168.1.20', { path: ACCESS_PATH, headers: lan, body: `action=verify&ip=1&secret=${hiddenInput(requested.body, 'secret')}&code=${notice.code}` })
    expect(verified.status).toBe(303)

    expect(await serveAsPeer(server, '192.168.1.20', {
      headers: { host: lan.host },
    })).toMatchObject({ status: 200, body: 'app' })
    expect(await serveAsPeer(server, '192.168.1.21', {
      headers: { host: lan.host },
    })).toMatchObject({ status: 403 })
  })

  it('should not offer to approve the address of a proxy that forwards other clients', async () => {
    const { server } = await startServer()
    const proxied = { 'host': '192.168.1.10:3000', 'origin': 'http://192.168.1.10:3000', 'x-forwarded-for': '203.0.113.9' }

    const requested = await serveAsPeer(server, '172.18.0.2', { path: ACCESS_PATH, headers: proxied, body: 'action=request&ip=1' })
    expect(requested.body).not.toContain('type="checkbox"')
    const notice = notices.at(-1) as Extract<AccessNotice, { kind: 'code' }>
    await serveAsPeer(server, '172.18.0.2', { path: ACCESS_PATH, headers: proxied, body: `action=verify&ip=1&secret=${hiddenInput(requested.body, 'secret')}&code=${notice.code}` })

    expect(await serveAsPeer(server, '172.18.0.2', {
      headers: { host: '192.168.1.10:3000' },
    })).toMatchObject({ status: 403 })
    const hint = await serveAsPeer(server, '172.18.0.2', {
      headers: { 'host': '192.168.1.10:3000', 'x-forwarded-for': '203.0.113.10', 'accept': '*/*' },
    })
    expect(hint.body).toContain('nuxt approve --token')
    expect(hint.body).not.toContain('--ip')
  })

  it('should only approve the address the code was requested from', async () => {
    const { server } = await startServer()
    const lan = { host: '192.168.1.10:3000', origin: 'http://192.168.1.10:3000' }

    const requested = await serveAsPeer(server, '192.168.1.20', { path: ACCESS_PATH, headers: lan, body: 'action=request&ip=1' })
    const notice = notices.at(-1) as Extract<AccessNotice, { kind: 'code' }>
    const verified = await serveAsPeer(server, '192.168.1.21', { path: ACCESS_PATH, headers: lan, body: `action=verify&ip=1&secret=${hiddenInput(requested.body, 'secret')}&code=${notice.code}` })

    expect(verified.body).toContain('This browser is approved. Other requests from this address are not')
    expect(await serveAsPeer(server, '192.168.1.21', {
      headers: { host: lan.host },
    })).toMatchObject({ status: 403 })
    expect(await serveAsPeer(server, '192.168.1.20', {
      headers: { host: lan.host },
    })).toMatchObject({ status: 403 })
  })

  it('should approve only the browser when its address cannot be approved', async () => {
    const { port } = await startServer()

    const { secret, code } = await requestCode(port, { ip: '1', return: '/admin' })
    const approved = await verify(port, {
      secret,
      code,
      ip: '1',
      return: '/admin',
    })

    expect(approved.status).toBe(200)
    expect(approved.body).toContain('This browser is approved. Other requests from this address are not')
    expect(approved.body).toContain('href="/admin"')
    const cookie = sessionCookie(approved)
    expect(await send(port, {
      headers: { ...REMOTE_BROWSER, cookie },
    })).toMatchObject({ status: 200 })
    expect(await send(port, { headers: REMOTE_BROWSER })).toMatchObject({ status: 403 })
  })

  it('should count a client of a loopback-bound server as local when the runtime reports no peer', async () => {
    const { server } = await startServer()

    expect(await serveAsPeer(server, undefined as unknown as string, {
      headers: { host: '127.0.0.1' },
    })).toMatchObject({ status: 200, body: 'app' })
  })

  it('should not trust a client without a peer address on a server bound to every interface', async () => {
    const { server } = await startServer({}, { hostname: '0.0.0.0' })

    expect(await serveAsPeer(server, undefined as unknown as string, {
      headers: { host: '127.0.0.1' },
    })).toMatchObject({ status: 403 })
  })

  it('should not let an approved address vouch for the clients a proxy at that address forwards', async () => {
    const { server } = await startServer({
      devServer: {
        accessControl: {
          trustedIPs: ['172.18.0.3'],
        },
      },
    })
    await writeGrant(accessDir(cwd), {
      kind: 'ip',
      hash: hashSecret('172.18.0.2'),
      expires: Date.now() + GRANT_TTL_MS,
      ip: '172.18.0.2',
    })
    const host = '192.168.1.10:3000'

    expect(await serveAsPeer(server, '172.18.0.2', {
      headers: { host },
    })).toMatchObject({ status: 200 })
    expect(await serveAsPeer(server, '172.18.0.2', {
      headers: { host, 'x-forwarded-for': '203.0.113.9' },
    })).toMatchObject({ status: 403 })
    expect(await serveAsPeer(server, '172.18.0.3', {
      headers: { host, 'x-forwarded-for': '203.0.113.9' },
    })).toMatchObject({ status: 200 })
  })

  it('should let `trustedIPs` through', async () => {
    const { server } = await startServer({
      devServer: {
        accessControl: {
          trustedIPs: ['192.168.1.0/24'],
        },
      },
    })

    expect(await serveAsPeer(server, '192.168.1.77', {
      headers: { host: '192.168.1.10:3000' },
    })).toMatchObject({ status: 200 })
    expect(await serveAsPeer(server, '192.168.2.77', {
      headers: { host: '192.168.1.10:3000' },
    })).toMatchObject({ status: 403 })
  })

  it('should ask `authorize` about clients that are not local', async () => {
    const authorize = vi.fn((req: IncomingMessage) => {
      if (req.headers['x-allow'] === 'yes') {
        return true
      }
      if (req.headers['x-allow'] === 'no') {
        return false
      }
      if (req.headers['x-allow'] === 'throw') {
        throw new Error('nope')
      }
      return undefined
    })
    const { server, port } = await startServer({
      devServer: {
        accessControl: { authorize },
      },
    })

    expect(await serveAsPeer(server, '192.168.1.20', {
      headers: { 'x-allow': 'yes' },
    })).toMatchObject({ status: 200 })
    expect(await serveAsPeer(server, '192.168.1.20', {
      headers: { 'x-allow': 'no' },
    })).toMatchObject({ status: 403 })
    expect(await serveAsPeer(server, '192.168.1.20', {
      headers: { 'x-allow': 'throw' },
    })).toMatchObject({ status: 403 })
    expect((await serveAsPeer(server, '192.168.1.20')).body).toContain('Request access')
    await send(port)
    expect(authorize).toHaveBeenCalledTimes(4)
  })

  it('should ask `authorize` before a client can request an access code', async () => {
    const { server } = await startServer({
      devServer: {
        accessControl: {
          authorize: (req: IncomingMessage) => req.headers['x-allow'] === 'yes'
            ? true
            : req.headers['x-allow'] === 'no'
              ? false
              : undefined,
        },
      },
    })
    const lan = { host: '192.168.1.10:3000', origin: 'http://192.168.1.10:3000' }

    const denied = await serveAsPeer(server, '192.168.1.20', {
      path: ACCESS_PATH,
      headers: { ...lan, 'x-allow': 'no' },
      body: 'action=request',
    })
    expect(denied.status).toBe(403)
    expect(denied.headers['x-dev-access']).toBe('denied')
    expect(notices).toEqual([])

    const allowed = await serveAsPeer(server, '192.168.1.20', {
      path: ACCESS_PATH,
      headers: { ...lan, 'x-allow': 'yes' },
      body: 'action=request',
    })
    expect(allowed.status).toBe(303)

    await serveAsPeer(server, '192.168.1.20', { path: ACCESS_PATH, headers: lan, body: 'action=request' })
    expect(notices).toHaveLength(1)
  })

  it('should treat every client as remote with `trustLocal: false`', async () => {
    const { port } = await startServer({
      devServer: {
        accessControl: { trustLocal: false },
      },
    })

    expect((await send(port, {
      headers: { accept: 'application/json' },
    })).status).toBe(403)
  })

  it('should count `trustedHosts` as this machine', async () => {
    const { port } = await startServer({
      devServer: {
        accessControl: {
          trustedHosts: ['myapp.test'],
        },
      },
    })

    expect(await send(port, {
      headers: { host: `myapp.test:${port}` },
    })).toMatchObject({ status: 200 })
    expect(await send(port, {
      headers: { 'host': `myapp.test:${port}`, 'x-forwarded-for': '203.0.113.20' },
    })).toMatchObject({ status: 403 })
  })

  it.each([
    [
      '`devServer.accessControl: false`',
      {
        devServer: { accessControl: false },
      },
      {},
    ],
    [
      '`NUXT_DEV_ACCESS_CONTROL=false`',
      {},
      {},
      'false',
    ],
  ])('should let any client through with %s, but not cross-site requests', async (_, config, overrides, env?: string) => {
    if (env) {
      vi.stubEnv('NUXT_DEV_ACCESS_CONTROL', env)
    }
    const { server, port } = await startServer(config, overrides)

    expect(await send(port, { headers: REMOTE_BROWSER })).toMatchObject({ status: 200, body: 'app' })
    expect(await serveAsPeer(server, '192.168.1.20')).toMatchObject({ status: 200 })
    expect(await send(port, {
      path: ACCESS_PATH,
      headers: REMOTE_BROWSER,
    })).toMatchObject({ status: 200, body: 'app' })
    const crossSite = await send(port, {
      headers: { ...REMOTE_BROWSER, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' },
    })
    expect(crossSite.status).toBe(403)
    expect(crossSite.headers['x-dev-access']).toBe('cross-site')
    const { status, socket } = await upgrade(port, '/_ws', { Origin: 'https://evil.example' })
    socket.destroy()
    expect(status).toBe(403)
  })

  it('should let every request through with `--public`', async () => {
    const { server, port } = await startServer({}, { public: true })

    expect(await send(port, {
      headers: { ...REMOTE_BROWSER, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' },
    })).toMatchObject({ status: 200, body: 'app' })
    expect(await serveAsPeer(server, '192.168.1.20')).toMatchObject({ status: 200 })
  })

  it('should never serve the approvals directory, not even to this machine', async () => {
    const { port } = await startServer()

    for (const path of [`/@fs${cwd}/node_modules/.cache/nuxt/dev-access/failures.json`, '/_nuxt/node_modules/%2Ecache/nuxt/dev-access/']) {
      expect(await send(port, { path })).toMatchObject({ status: 404 })
    }
    expect(appSaw).toEqual([])
  })

  it('should keep the loading screen from clients that are not approved', async () => {
    const server = new NuxtDevServer({
      cwd,
      dotenv: {},
      overrides: {},
      accessNotice: notice => notices.push(notice),
    })
    servers.push(server)

    const remote = await serveAsPeer(server, '192.168.1.20')
    const local = await serveAsPeer(server, '127.0.0.1')

    expect(remote.status).toBe(403)
    expect(remote.body).toContain('Request access')
    expect(local.status).toBe(503)
  })

  it('should require approval until the config loads, whatever the previous run allowed', async () => {
    await mkdir(join(cwd, 'node_modules'))
    const previous = (await startServer({
      devServer: { accessControl: false },
    })).server
    servers.splice(servers.indexOf(previous), 1)
    previous.shutdown()
    previous.releaseLock()
    await previous.close()
    await previous.listener.close()

    const server = new NuxtDevServer({
      cwd,
      dotenv: {},
      overrides: {},
      listenOverrides: { hostname: '127.0.0.1', port: 0 },
    })
    servers.push(server)
    let resolveNuxt!: (nuxt: unknown) => void
    loadNuxt.mockImplementation(() => new Promise((resolve) => {
      resolveNuxt = resolve
    }))
    const started = server.init()
    await vi.waitFor(() => expect(server.listener).toBeDefined())

    expect((await serveAsPeer(server, '192.168.1.20')).status).toBe(403)
    expect((await serveAsPeer(server, '127.0.0.1')).status).toBe(503)

    resolveNuxt(createNuxt({
      devServer: { accessControl: false },
    }))
    await started
    expect((await serveAsPeer(server, '192.168.1.20')).status).toBe(200)
  })

  it('should remember `trustLocal: false` from a reload for the next run, and not forget it on a failed one', async () => {
    await mkdir(join(cwd, 'node_modules'))
    const { server } = await startServer()
    expect(loadDevServerHint(cwd)?.trustLocal).toBeUndefined()

    loadNuxt.mockImplementation(() => Promise.resolve(createNuxt({
      devServer: {
        accessControl: { trustLocal: false },
      },
    })))
    await server.load(true, { type: 'shortcut' })
    expect(loadDevServerHint(cwd)?.trustLocal).toBe(false)

    loadNuxt.mockImplementation(() => Promise.reject(new Error('broken config')))
    await server.load(true, { type: 'shortcut' })
    expect(loadDevServerHint(cwd)?.trustLocal).toBe(false)
  })

  it('should not trust this machine until the config loads when the previous run did not', async () => {
    await mkdir(join(cwd, 'node_modules'))
    const previous = (await startServer({
      devServer: {
        accessControl: { trustLocal: false },
      },
    })).server
    servers.splice(servers.indexOf(previous), 1)
    previous.shutdown()
    previous.releaseLock()
    await previous.close()
    await previous.listener.close()

    const server = new NuxtDevServer({
      cwd,
      dotenv: {},
      overrides: {},
      listenOverrides: { hostname: '127.0.0.1', port: 0 },
    })
    servers.push(server)
    let rejectNuxt!: (error: Error) => void
    loadNuxt.mockImplementation(() => new Promise((_, reject) => {
      rejectNuxt = reject
    }))
    const started = server.init()
    await vi.waitFor(() => expect(server.listener).toBeDefined())

    expect((await serveAsPeer(server, '127.0.0.1', {
      headers: { host: 'localhost' },
    })).status).toBe(403)

    rejectNuxt(new Error('broken config'))
    await started.catch(() => {})
    expect((await serveAsPeer(server, '127.0.0.1', {
      headers: { host: 'localhost' },
    })).status).toBe(403)
  })

  it('should follow `devServer.accessControl` across config reloads', async () => {
    const { server } = await startServer()
    expect((await serveAsPeer(server, '192.168.1.20')).status).toBe(403)

    loadNuxt.mockImplementation(() => Promise.resolve(createNuxt({
      devServer: { accessControl: false },
    })))
    await server.load(true, { type: 'shortcut' })

    expect((await serveAsPeer(server, '192.168.1.20')).status).toBe(200)
  })
})

describe('dev server WebSocket access control', () => {
  it('should let this machine upgrade', async () => {
    const { port } = await startServer()

    const { status, socket } = await upgrade(port, '/_ws', {})
    socket.destroy()

    expect(status).toBe(101)
    expect(upgrades.listener).toEqual(['/_ws'])
  })

  it('should respond to an upgrade from another device before any listener is called', async () => {
    const { port } = await startServer()

    for (const path of ['/_ws', '/_nuxt/', '/_nuxt/?token=x']) {
      const { status, socket } = await upgrade(port, path, { 'X-Forwarded-For': '203.0.113.20', 'Sec-WebSocket-Protocol': 'vite-hmr' })
      socket.destroy()
      expect(status).toBe(403)
    }
    expect(upgrades).toEqual({ app: [], listener: [] })
  })

  it('should refuse an upgrade a page of another site opened', async () => {
    const { port } = await startServer()

    const { status, socket } = await upgrade(port, '/_ws', { Origin: 'https://evil.example' })
    socket.destroy()

    expect(status).toBe(403)
    expect(upgrades.app).toEqual([])
  })

  it('should close an approved WebSocket once its approval is revoked', async () => {
    const { port } = await startServer()
    const { secret, code } = await requestCode(port)
    const cookie = sessionCookie(await verify(port, { secret, code }))

    const { status, socket } = await upgrade(port, '/_ws', {
      'Host': 'shared.example.test',
      'X-Forwarded-For': '203.0.113.20',
      'Origin': 'http://shared.example.test',
      'Cookie': cookie,
    })
    expect(status).toBe(101)
    expect(upgrades.app).toHaveLength(1)
    const closed = new Promise(resolve => socket.once('close', resolve))

    await removeGrants(accessDir(cwd))

    await expect(closed).resolves.toBeDefined()
  })

  it('should not crash on a client that goes away while it is checked', async () => {
    const { port } = await startServer()
    await writeGrant(accessDir(cwd), {
      kind: 'token',
      hash: hashSecret('device-token'),
      expires: Date.now() + GRANT_TTL_MS,
    })

    const socket = connect(port, '127.0.0.1')
    socket.on('error', () => {})
    socket.write(`GET /_ws HTTP/1.1\r\nHost: shared.example.test\r\nX-Forwarded-For: 203.0.113.20\r\n${TOKEN_HEADER}: unknown\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`)
    socket.destroy()

    expect(await send(port)).toMatchObject({ status: 200 })
  })
})

describe('access guard shutdown', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('should not read approvals in the background once closed, even if it had not started', () => {
    vi.useFakeTimers()
    const guard = new DevAccessGuard({
      rootDir: cwd,
      notice: () => {},
    })
    guard.close()

    expect(guard.state.grants).toBeDefined()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('access code notices', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('should hold the code on the terminal host until it is used', () => {
    const dismiss = vi.fn()
    const notify = vi.fn(() => ({
      dismiss,
      dismissed: Promise.resolve(),
    }))
    const release = registerTerminalHost({
      version: 1,
      withTerminal: work => work(),
      startTask: () => ({
        update: () => {},
        stop: () => {},
      }),
      notify,
    })
    try {
      showAccessNotice({
        kind: 'code',
        id: 'a',
        ip: '192.168.1.20',
        label: 'Safari, iPhone',
        code: 'K7FQ',
        expires: Date.now() + 5 * 60_000,
        ring: false,
      })
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ title: 'Access code for 192.168.1.20 (Safari, iPhone): K7FQ' }))

      showAccessNotice({ kind: 'dismiss', id: 'a' })
      expect(dismiss).toHaveBeenCalledOnce()
    }
    finally {
      release()
    }
  })

  it('should withdraw the codes of a dev server process that no longer serves, and ignore its new ones', () => {
    const dismissed: string[] = []
    const shown: string[] = []
    const release = registerTerminalHost({
      version: 1,
      withTerminal: work => work(),
      startTask: () => ({
        update: () => {},
        stop: () => {},
      }),
      notify: ({ title }) => {
        shown.push(title!)
        return {
          dismiss: () => dismissed.push(title!),
          dismissed: Promise.resolve(),
        }
      },
    })
    try {
      const expires = Date.now() + 5 * 60_000
      showAccessNotice({
        kind: 'code',
        id: 'old',
        ip: '192.168.1.20',
        label: 'a',
        code: 'AAAA',
        expires,
        ring: false,
      }, '1')
      showAccessNotice({
        kind: 'code',
        id: 'new',
        ip: '192.168.1.21',
        label: 'b',
        code: 'BBBB',
        expires,
        ring: false,
      }, '2')

      retireAccessNotices('1')
      showAccessNotice({
        kind: 'code',
        id: 'late',
        ip: '192.168.1.22',
        label: 'c',
        code: 'CCCC',
        expires,
        ring: false,
      }, '1')

      expect(dismissed).toEqual(['Access code for 192.168.1.20 (a): AAAA'])
      expect(shown).not.toContain('Access code for 192.168.1.22 (c): CCCC')
    }
    finally {
      retireAccessNotices('2')
      release()
    }
  })

  it('should withdraw the code once it expires', () => {
    vi.useFakeTimers()
    const dismiss = vi.fn()
    const release = registerTerminalHost({
      version: 1,
      withTerminal: work => work(),
      startTask: () => ({
        update: () => {},
        stop: () => {},
      }),
      notify: () => ({
        dismiss,
        dismissed: Promise.resolve(),
      }),
    })
    try {
      showAccessNotice({
        kind: 'code',
        id: 'b',
        ip: '192.168.1.20',
        label: 'Safari, iPhone',
        code: 'K7FQ',
        expires: Date.now() + 5 * 60_000,
        ring: false,
      })
      vi.advanceTimersByTime(5 * 60_000)
      expect(dismiss).toHaveBeenCalledOnce()
    }
    finally {
      release()
    }
  })
})
