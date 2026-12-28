import type { AddressInfo, Socket } from 'node:net'

import { EventEmitter, once } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { request } from 'node:http'
import { connect, createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import process from 'node:process'
import { BroadcastChannel } from 'node:worker_threads'

import { defu } from 'defu'
import { join } from 'pathe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { logger } from '../../../src/utils/logger'

const { buildNuxt, diffNuxtConfig, loadNuxt, loadNuxtConfig, writeTypes } = vi.hoisted(() => ({
  buildNuxt: vi.fn(),
  diffNuxtConfig: vi.fn(),
  loadNuxt: vi.fn(),
  loadNuxtConfig: vi.fn(),
  writeTypes: vi.fn(),
}))

vi.mock('../../../src/utils/kit', () => ({
  loadKit: () => Promise.resolve({
    buildNuxt,
    diffNuxtConfig,
    loadNuxt,
    loadNuxtConfig,
    writeTypes,
  }),
  tryResolveNuxt: () => undefined,
}))

vi.mock('../../../src/dev/tunnel', () => ({
  startTunnel: () => Promise.resolve({
    url: 'https://tunnel.example.test',
    close: () => Promise.resolve(),
  }),
}))

const { NuxtDevServer } = await import('../../../src/dev/utils')
const { closeErrorChannel, createCliReport, ERROR_BROADCAST_CHANNEL, useErrorChannel } = await import('../../../src/dev/error-channel')
const { loadDevServerHint, saveDevServerHint } = await import('../../../src/utils/dev-hint')

type Hook = (...args: any[]) => unknown

interface FakeNuxt {
  options: Record<string, any>
  callHook: (name: string, ...args: unknown[]) => Promise<void>
  hook: (name: string, fn: Hook) => void
  hooks: {
    hook: (name: string, fn: Hook) => void
    hookOnce: (name: string, fn: Hook) => void
    callHook: (name: string, ...args: unknown[]) => Promise<void>
  }
  ready: () => Promise<void>
  close: () => Promise<void>
  server: { handler: (req: unknown, res: any) => void }
}

let cwd: string
const tempDirs: string[] = []
const servers: InstanceType<typeof NuxtDevServer>[] = []

function createNuxt(overrides: Record<string, any> = {}): FakeNuxt {
  const hooks = new Map<string, Hook[]>()
  const callHook = async (name: string, ...args: unknown[]) => {
    for (const fn of hooks.get(name) || []) {
      await fn(...args)
    }
  }
  return {
    callHook,
    options: {
      buildDir: join(cwd, '.nuxt'),
      rootDir: cwd,
      app: { baseURL: '/', buildAssetsDir: '/_nuxt/' },
      devServer: {},
      vite: {},
      _layers: [],
      ...overrides,
    },
    hook: (name, fn) => void hooks.set(name, [
      ...hooks.get(name) || [],
      fn,
    ]),
    hooks: {
      hook: (name, fn) => void hooks.set(name, [
        ...hooks.get(name) || [],
        fn,
      ]),
      hookOnce: (name, fn) => void hooks.set(name, [
        ...hooks.get(name) || [],
        fn,
      ]),
      callHook,
    },
    ready: () => Promise.resolve(),
    close: () => Promise.resolve(),
    server: {
      handler: (_req, res) => {
        res.statusCode = 200
        res.end('app')
      },
    },
  }
}

function createServer(options: Record<string, any> = {}) {
  const server = new NuxtDevServer({
    cwd,
    dotenv: {},
    overrides: {},
    listenOverrides: {
      hostname: '127.0.0.1',
      port: 0,
      showURL: false,
      qr: false,
    },
    ...options,
  })
  servers.push(server)
  return server
}

async function get(server: InstanceType<typeof NuxtDevServer>, path = '/'): Promise<{ status: number, body: string }> {
  const { port } = server.listener.address as AddressInfo
  const response = await fetch(`http://127.0.0.1:${port}${path}`)
  return { status: response.status, body: await response.text() }
}

/** Status of `path` for a `Host` header, which `fetch` does not let a caller set. */
function statusForHost(server: InstanceType<typeof NuxtDevServer>, host: string, path = '/__nuxt_dev__/progress'): Promise<number | undefined> {
  const { port } = server.listener.address as AddressInfo
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1',
      port,
      path,
      headers: { host },
    }, (res) => {
      // The progress endpoint is a stream that does not end.
      res.destroy()
      resolve(res.statusCode)
    })
    req.once('error', reject)
    req.end()
  })
}

/** Drive `handler` without a socket, for a server that has not listened yet. */
async function serveLocally(server: InstanceType<typeof NuxtDevServer>, path: string): Promise<{ status: number }> {
  const res = new EventEmitter() as any
  res.statusCode = 200
  res.headersSent = false
  res.writableEnded = false
  res.setHeader = () => {}
  res.end = () => {
    res.writableEnded = true
    res.headersSent = true
    res.emit('close')
  }
  const closed = new Promise<void>(resolve => res.once('close', resolve))
  const req = {
    url: path,
    method: 'GET',
    headers: { accept: 'text/html', host: '127.0.0.1' },
    rawHeaders: [],
  } as any
  await server.handler(req, res)
  await closed
  return { status: res.statusCode }
}

/** Drive `handler` as a peer at `remoteAddress`, collecting the body it writes. */
async function serveAsPeer(server: InstanceType<typeof NuxtDevServer>, remoteAddress: string, path = '/'): Promise<{ status: number, body: string }> {
  const res = new EventEmitter() as any
  res.statusCode = 200
  res.headersSent = false
  res.writableEnded = false
  res.body = ''
  res.setHeader = () => {}
  res.end = (chunk?: string) => {
    if (chunk) {
      res.body += chunk
    }
    res.writableEnded = true
    res.headersSent = true
    res.emit('close')
  }
  const closed = new Promise<void>(resolve => res.once('close', resolve))
  const req = {
    url: path,
    method: 'GET',
    headers: { accept: 'text/html', host: '127.0.0.1' },
    rawHeaders: [],
    socket: { remoteAddress },
  } as any
  await server.handler(req, res)
  await closed
  return { status: res.statusCode, body: res.body }
}

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'nuxt-dev-lifecycle-'))
  tempDirs.push(dir)
  return dir
}

beforeEach(async () => {
  cwd = await makeTempDir()
  loadNuxt.mockReset()
  buildNuxt.mockReset()
  writeTypes.mockReset()
  loadNuxt.mockImplementation(() => Promise.resolve(createNuxt()))
  buildNuxt.mockResolvedValue(undefined)
  writeTypes.mockResolvedValue(undefined)
  diffNuxtConfig.mockReset()
  loadNuxtConfig.mockReset()
})

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeWatchers()
    server.releaseLock()
    await server.listener?.close().catch(() => {})
    await server.close().catch(() => {})
  }
  // A server that has just closed can still be flushing into `.nuxt`, which
  // makes the removal race it and fail with ENOTEMPTY.
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true, maxRetries: 3 })))
})

describe('dev server startup', () => {
  it('should serve the app once it is ready', async () => {
    const server = createServer()
    const ready = new Promise<string>(resolve => server.once('ready', resolve))

    await server.init()

    await expect(ready).resolves.toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    await expect(get(server)).resolves.toMatchObject({ status: 200, body: 'app' })
  })

  it('should record the listening address in the lock file', async () => {
    const server = createServer()

    await server.init()

    const lock = JSON.parse(readFileSync(join(cwd, '.nuxt', 'nuxt.lock'), 'utf8'))
    expect(lock).toMatchObject({
      command: 'dev',
      cwd,
      pid: process.pid,
      port: (server.listener.address as AddressInfo).port,
    })
    expect(lock.url).toBe(server.listener.url.replace(/\/$/, ''))
  })

  it('should remove the lock when the server releases it', async () => {
    const server = createServer()
    await server.init()

    server.releaseLock()

    expect(existsSync(join(cwd, '.nuxt', 'nuxt.lock'))).toBe(false)
  })

  it('should refuse to start when another process holds the lock', async () => {
    const { acquireLock } = await import('../../../src/utils/lockfile')
    const held = acquireLock(join(cwd, '.nuxt'), { command: 'dev', cwd })
    expect(held.release).toBeTypeOf('function')
    const lockPath = join(cwd, '.nuxt', 'nuxt.lock')
    const { writeFileSync } = await import('node:fs')
    writeFileSync(lockPath, JSON.stringify({
      ...JSON.parse(readFileSync(lockPath, 'utf8')),
      pid: process.ppid,
    }))

    const server = createServer()

    await expect(server.init()).rejects.toThrow('Another Nuxt dev server is already running')
  })

  it('should build types and the app before serving', async () => {
    const server = createServer()

    await server.init()

    expect(writeTypes).toHaveBeenCalledTimes(1)
    expect(buildNuxt).toHaveBeenCalledTimes(1)
  })
})

describe('dev server request feed', () => {
  it('should keep its own loading responses out of the feed', async () => {
    const server = createServer({
      captureUIEvents: true,
      loadingTemplate: () => 'loading',
    })
    const seen: Array<{ url: string, status: number }> = []
    server.on('request', event => seen.push({ url: event.url, status: event.status }))

    await expect(serveLocally(server, '/loading')).resolves.toMatchObject({ status: 503 })

    expect(seen).toEqual([])
  })

  it('should record a request answered by the error page', async () => {
    const server = createServer({ captureUIEvents: true })
    await server.init()
    const seen: Array<{ url: string, status: number }> = []
    server.on('request', event => seen.push({ url: event.url, status: event.status }))

    loadNuxt.mockImplementation(() => Promise.reject(new Error('config exploded')))
    await server.load(true, {
      type: 'config',
      files: [
        join(cwd, 'nuxt.config.ts'),
      ],
    })
    await expect(get(server, '/broken')).resolves.toMatchObject({ status: 500 })

    await vi.waitFor(() => expect(seen).toContainEqual({ url: '/broken', status: 500 }))
  })
})

describe('dev server response listeners', () => {
  it.each([true, false])('should hand the app a response with one `close` listener (captureUIEvents: %s)', async (captureUIEvents) => {
    const counts: number[] = []
    const nuxt = createNuxt()
    nuxt.server.handler = (_req, res) => {
      counts.push(res.listenerCount('close'))
      res.end('app')
    }
    loadNuxt.mockImplementation(() => Promise.resolve(nuxt))
    const server = createServer({ captureUIEvents })
    await server.init()
    const { port } = server.listener.address as AddressInfo

    for (const accept of ['text/html', 'text/html', '*/*']) {
      await fetch(`http://127.0.0.1:${port}/`, {
        headers: { accept },
      }).then(response => response.text())
    }

    expect(counts).toEqual([1, 1, 1])
  })
})

describe('dev server stack', () => {
  it('should report the server builder on load and again once it has built', async () => {
    const nuxt = createNuxt({
      builder: 'vite',
      server: {
        builder: {
          bundle: () => {},
        },
      },
    }) as FakeNuxt & { serverBuild?: unknown }
    loadNuxt.mockImplementation(() => Promise.resolve(nuxt))
    buildNuxt.mockImplementation(async () => {
      nuxt.serverBuild = {
        name: 'nitro',
        label: 'Nitro',
        capabilities: { server: true, dev: true },
      }
    })
    const server = createServer({ captureUIEvents: true })
    const seen: unknown[] = []
    server.on('stack', stack => seen.push(stack))

    await server.init()

    expect(seen).toEqual([
      { builder: 'vite', server: 'custom' },
      { builder: 'vite', server: 'nitro' },
    ])
  })

  it('should report the nitro major Nuxt resolved', async () => {
    const nuxt = createNuxt({
      builder: 'vite',
      _nitroMajor: 3,
      server: {
        builder: {
          bundle: () => {},
        },
      },
    }) as FakeNuxt & { serverBuild?: unknown }
    loadNuxt.mockImplementation(() => Promise.resolve(nuxt))
    buildNuxt.mockImplementation(async () => {
      nuxt.serverBuild = {
        name: 'nitro',
        label: 'Nitro',
        capabilities: { server: true, dev: true },
      }
    })
    const server = createServer({ captureUIEvents: true })
    const seen: unknown[] = []
    server.on('stack', stack => seen.push(stack))

    await server.init()

    expect(seen).toEqual([
      { builder: 'vite', server: 'custom', nitroMajor: 3 },
      { builder: 'vite', server: 'nitro', nitroMajor: 3 },
    ])
  })
})

describe('dev server nitro build hooks', () => {
  async function registeredNitroHooks(nuxt: FakeNuxt, prepare?: (nuxt: FakeNuxt) => void): Promise<Array<{ name: string, building: boolean }>> {
    loadNuxt.mockImplementation(() => Promise.resolve(nuxt))
    const server = createServer({ captureUIEvents: true })
    await server.init()
    prepare?.(nuxt)
    const registered: Array<{ name: string, building: boolean }> = []
    await nuxt.callHook('nitro:init', {
      hooks: {
        hook: (name: string, fn: () => void) => {
          const building: boolean[] = []
          const listener = (value: boolean) => building.push(value)
          server.on('building', listener)
          fn()
          server.off('building', listener)
          registered.push({ name, building: building[0]! })
          return () => {}
        },
      },
    })
    return registered
  }

  it('should watch `rollup:before` on Nitro v2', async () => {
    const registered = await registeredNitroHooks(createNuxt())

    expect(registered).toEqual([
      { name: 'dev:start', building: true },
      { name: 'rollup:before', building: true },
      { name: 'compiled', building: false },
      { name: 'dev:reload', building: false },
      { name: 'dev:error', building: false },
    ])
  })

  it('should watch `build:config` on Nitro v3', async () => {
    const registered = await registeredNitroHooks(createNuxt({ _nitroMajor: 3 }))

    expect(registered).toEqual([
      { name: 'dev:start', building: true },
      { name: 'build:config', building: true },
      { name: 'compiled', building: false },
      { name: 'dev:reload', building: false },
      { name: 'dev:error', building: false },
    ])
  })

  it('should watch `build:config` on Nitro v3 stamped once the server builder loads', async () => {
    const registered = await registeredNitroHooks(createNuxt(), (nuxt) => {
      nuxt.options._nitroMajor = 3
    })

    expect(registered).toEqual([
      { name: 'dev:start', building: true },
      { name: 'build:config', building: true },
      { name: 'compiled', building: false },
      { name: 'dev:reload', building: false },
      { name: 'dev:error', building: false },
    ])
  })
})

describe('dev server failures', () => {
  it('should surface a first-run failure to the caller', async () => {
    loadNuxt.mockImplementation(() => Promise.reject(new Error('config exploded')))
    const server = createServer()

    await expect(server.init()).rejects.toThrow('config exploded')
  })

  it('should close nuxt after a failed start that never bound a listener', async () => {
    vi.stubEnv('NUXT_DEV_EAGER_LISTEN', '0')
    const nuxt = createNuxt()
    const closeNuxt = vi.spyOn(nuxt, 'close')
    loadNuxt.mockImplementation(() => Promise.resolve(nuxt))
    const held = createNetServer().listen(0, '127.0.0.1')
    await once(held, 'listening')
    try {
      const { port } = held.address() as AddressInfo
      const server = createServer({
        listenOverrides: {
          hostname: '127.0.0.1',
          port,
          strictPort: true,
          showURL: false,
          qr: false,
        },
      })

      await expect(server.init()).rejects.toThrow()
      expect(server.listener).toBeUndefined()
      await server.close()

      expect(closeNuxt).toHaveBeenCalledTimes(1)
    }
    finally {
      vi.unstubAllEnvs()
      held.close()
    }
  })

  it('should emit the failure and serve the error page when a load fails', async () => {
    const server = createServer()
    await server.init()
    const failure = new Promise<Error>(resolve => server.once('loading:error', resolve))

    loadNuxt.mockImplementation(() => Promise.reject(new Error('config exploded')))
    await server.load(true, {
      type: 'config',
      files: [
        join(cwd, 'nuxt.config.ts'),
      ],
    })

    await expect(failure).resolves.toMatchObject({ message: 'config exploded' })
    await expect(get(server)).resolves.toMatchObject({ status: 500 })
  })

  it('should report a failed reload without taking the server down', async () => {
    const server = createServer()
    await server.init()

    loadNuxt.mockImplementation(() => Promise.reject(new Error('broken on reload')))
    await server.load(true, {
      type: 'config',
      files: [
        join(cwd, 'nuxt.config.ts'),
      ],
    })

    const { status, body } = await get(server)
    expect(status).toBe(500)
    expect(body).toContain('broken on reload')
  })

  it('should keep the error history out of the failure page served to another machine', async () => {
    const server = createServer()
    await server.init()

    loadNuxt.mockImplementation(() => Promise.reject(new Error('broken on reload')))
    await server.load(true, {
      type: 'config',
      files: [
        join(cwd, 'nuxt.config.ts'),
      ],
    })

    const local = await serveAsPeer(server, '127.0.0.1')
    const remote = await serveAsPeer(server, '192.168.0.31')

    expect(local.status).toBe(500)
    expect(local.body).toMatch(/"history":\[\s*\{/)
    expect(remote.status).toBe(500)
    expect(remote.body).toContain('broken on reload')
    expect(remote.body).not.toMatch(/"history":\[\s*\{/)
  })

  it('should recover once the config loads again', async () => {
    const server = createServer()
    await server.init()

    loadNuxt.mockImplementationOnce(() => Promise.reject(new Error('broken on reload')))
    await server.load(true, {
      type: 'config',
      files: [
        join(cwd, 'nuxt.config.ts'),
      ],
    })
    await server.load(true, {
      type: 'config',
      files: [
        join(cwd, 'nuxt.config.ts'),
      ],
    })

    await expect(get(server)).resolves.toMatchObject({ status: 200, body: 'app' })
  })
})

describe('dev server reload', () => {
  it('should keep serving on the same port across a reload', async () => {
    const server = createServer()
    await server.init()
    const { port } = server.listener.address as AddressInfo

    await server.load(true, { type: 'shortcut' })

    expect((server.listener.address as AddressInfo).port).toBe(port)
    await expect(get(server)).resolves.toMatchObject({ status: 200 })
  })

  it('should load a fresh nuxt instance on reload', async () => {
    const server = createServer()
    await server.init()

    await server.load(true, { type: 'shortcut' })

    expect(loadNuxt).toHaveBeenCalledTimes(2)
  })

  it('should finish a reload when a `close` hook never settles', async () => {
    const nuxt = createNuxt()
    nuxt.close = () => new Promise<void>(() => {})
    loadNuxt.mockImplementationOnce(() => Promise.resolve(nuxt))
    const server = createServer()
    await server.init()
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})

    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout'],
    })
    try {
      const reload = server.load(true, { type: 'shortcut' })
      await vi.advanceTimersByTimeAsync(10_000)
      await reload
    }
    finally {
      vi.useRealTimers()
    }

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('`close` hooks did not finish within 10s'))
    expect(loadNuxt).toHaveBeenCalledTimes(2)
    await expect(get(server)).resolves.toMatchObject({ status: 200, body: 'app' })
    warn.mockRestore()
  })

  it('should report a `close` hook that throws', async () => {
    const nuxt = createNuxt()
    nuxt.close = () => Promise.reject(new Error('close exploded'))
    loadNuxt.mockImplementationOnce(() => Promise.resolve(nuxt))
    const server = createServer()
    await server.init()
    const failure = new Promise<Error>(resolve => server.once('loading:error', resolve))

    await server.load(true, { type: 'shortcut' })

    await expect(failure).resolves.toMatchObject({ message: 'close exploded' })
  })

  it('should update the lock file when the build directory moves', async () => {
    const server = createServer()
    await server.init()

    loadNuxt.mockImplementation(() => Promise.resolve(createNuxt({
      buildDir: join(cwd, '.other'),
    })))
    await server.load(true, {
      type: 'config',
      files: [
        join(cwd, 'nuxt.config.ts'),
      ],
    })

    expect(existsSync(join(cwd, '.other', 'nuxt.lock'))).toBe(true)
    expect(existsSync(join(cwd, '.nuxt', 'nuxt.lock'))).toBe(false)
  })
})

describe('dev server error channel', () => {
  afterEach(async () => {
    await closeErrorChannel()
  })

  it('should clear every open error on a clean reload', async () => {
    const server = createServer()
    await server.init()

    const compile = await createCliReport(new Error('compile broke'), { cwd })
    const request = await createCliReport(new Error('route exploded'), { cwd })

    const app = new BroadcastChannel(ERROR_BROADCAST_CHANNEL)
    app.postMessage({ type: 'nuxt:dev:error:report', report: compile })
    app.postMessage({ type: 'nuxt:dev:error:report', report: request, requestId: 'open-page' })
    app.close()

    const instance = await useErrorChannel()
    await vi.waitUntil(() => instance.current?.id === request.id)

    await server.load(true, { type: 'shortcut' })

    expect(instance.current).toBeUndefined()
  })

  it('should forget the devtools dock a previous process registered', async () => {
    const server = createServer()
    await server.init()

    const instance = await useErrorChannel()
    const setDevTools = vi.spyOn(instance, 'setDevTools')
    instance.setDevTools(true)

    await server.load(true, { type: 'shortcut' })

    expect(setDevTools).toHaveBeenCalledWith(false)
  })

  it('should forget the problem sets a previous process published', async () => {
    const server = createServer()
    await server.init()

    const instance = await useErrorChannel()
    const report = await createCliReport(new Error('typecheck problem'), { cwd })
    instance.setProblems('typecheck', [report])
    expect(instance.problems).toHaveLength(1)

    await server.load(true, { type: 'shortcut' })

    expect(instance.problems).toHaveLength(0)
  })
})

describe('dev server listen options', () => {
  it('should bind the loopback address it was given', async () => {
    const server = createServer()

    await server.init()

    expect((server.listener.address as AddressInfo).address).toBe('127.0.0.1')
    expect(server.listener.url).toMatch('http://127.0.0.1:')
  })

  it('should treat a non-string `devServer.host` as unset', async () => {
    const warn = vi.spyOn(logger, 'warn')
    loadNuxt.mockImplementation(() => Promise.resolve(createNuxt({
      devServer: { host: {} },
    })))
    const server = createServer({
      listenOverrides: { port: 0, showURL: false, qr: false },
    })

    await server.init()

    expect(server.listener.url).toMatch(/^http:\/\/localhost:\d+\/$/)
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('Invalid host'))
    warn.mockRestore()
  })

  it('should fail with actionable advice when the port is taken and strict', async () => {
    const first = createServer()
    await first.init()
    const { port } = first.listener.address as AddressInfo

    const second = createServer({
      cwd,
      listenOverrides: {
        hostname: '127.0.0.1',
        port,
        strictPort: true,
        showURL: false,
        qr: false,
      },
    })

    await expect(second.init()).rejects.toThrow(/already in use/)
  })

  it('should fall back to another port when one is taken', async () => {
    const first = createServer()
    await first.init()
    const { port } = first.listener.address as AddressInfo

    const second = createServer({
      cwd: await makeTempDir(),
      listenOverrides: {
        hostname: '127.0.0.1',
        port,
        showURL: false,
        qr: false,
      },
    })
    await second.init()

    expect((second.listener.address as AddressInfo).port).not.toBe(port)
  })
})

describe('dev server restart', () => {
  it('should reload in place for a soft restart hook', async () => {
    const nuxt = createNuxt()
    loadNuxt.mockImplementation(() => Promise.resolve(nuxt))
    const server = createServer()
    await server.init()

    await nuxt.callHook('restart')

    expect(loadNuxt).toHaveBeenCalledTimes(2)
  })

  it('should ask for a new process on a hard restart hook', async () => {
    const nuxt = createNuxt()
    loadNuxt.mockImplementation(() => Promise.resolve(nuxt))
    const server = createServer()
    await server.init()
    const restart = new Promise<unknown>(resolve => server.once('restart', resolve))

    await nuxt.callHook('restart', { hard: true })

    await expect(restart).resolves.toMatchObject({ type: 'hook' })
    expect(loadNuxt).toHaveBeenCalledTimes(1)
  })

  it('should emit a change when the builder reports one', async () => {
    const nuxt = createNuxt()
    loadNuxt.mockImplementation(() => Promise.resolve(nuxt))
    const server = createServer()
    await server.init()
    const change = new Promise<void>(resolve => server.once('change', () => resolve()))

    await nuxt.callHook('builder:watch')

    await expect(change).resolves.toBeUndefined()
  })
})

describe('dev server host check', () => {
  function createNuxtWithHosts(allowedHosts: unknown) {
    return createNuxt({
      vite: {
        server: { allowedHosts },
      },
    })
  }

  it('should allow the hosts in `vite.server.allowedHosts` on its own endpoints', async () => {
    loadNuxt.mockImplementation(() => Promise.resolve(createNuxtWithHosts(['Alias.test'])))
    const server = createServer()
    await server.init()

    await expect(statusForHost(server, 'alias.test:3000')).resolves.toBe(200)
    await expect(statusForHost(server, 'other.test')).resolves.toBe(403)
  })

  it('should allow any host on its own endpoints for `vite.server.allowedHosts: true`', async () => {
    loadNuxt.mockImplementation(() => Promise.resolve(createNuxtWithHosts(true)))
    const server = createServer()
    await server.init()

    await expect(statusForHost(server, 'any.test')).resolves.toBe(200)
  })

  it('should allow the hosts in `devServer.allowedHosts` on its own endpoints', async () => {
    loadNuxt.mockImplementation(() => Promise.resolve(createNuxt({
      devServer: {
        allowedHosts: ['Alias.test'],
      },
    })))
    const server = createServer()
    await server.init()

    await expect(statusForHost(server, 'alias.test')).resolves.toBe(200)
    await expect(statusForHost(server, 'other.test')).resolves.toBe(403)
  })

  it('should allow any host on its own endpoints for `devServer.allowedHosts: true`', async () => {
    const nuxt = createNuxt({
      devServer: { allowedHosts: true },
      vite: {
        server: {
          allowedHosts: ['vite.test'],
        },
      },
    })
    loadNuxt.mockImplementation(() => Promise.resolve(nuxt))
    const server = createServer()
    await server.init()

    await expect(statusForHost(server, 'any.test')).resolves.toBe(200)
    expect(nuxt.options.devServer.allowedHosts).toBe(true)
  })

  it('should leave `devServer.cors` unset for `vite.server.allowedHosts: true`', async () => {
    const nuxt = createNuxtWithHosts(true)
    loadNuxt.mockImplementation(() => Promise.resolve(nuxt))
    const server = createServer()
    await server.init()

    expect(nuxt.options.devServer.cors).toBeUndefined()
  })

  it('should keep the string entries of `vite.server.allowedHosts` when others are not strings', async () => {
    loadNuxt.mockImplementation(() => Promise.resolve(createNuxtWithHosts([42, null, 'alias.test'])))
    const server = createServer()
    await server.init()

    await expect(statusForHost(server, 'alias.test')).resolves.toBe(200)
  })

  it('should remember `vite.server.allowedHosts` for the next run', async () => {
    await mkdir(join(cwd, 'node_modules'))
    loadNuxt.mockImplementation(() => Promise.resolve(createNuxtWithHosts(['alias.test', 42])))
    const server = createServer()
    await server.init()

    expect(loadDevServerHint(cwd)?.allowedHosts).toEqual(['alias.test'])
  })

  it('should remember `devServer.allowedHosts` for the next run', async () => {
    await mkdir(join(cwd, 'node_modules'))
    loadNuxt.mockImplementation(() => Promise.resolve(createNuxt({
      devServer: {
        allowedHosts: ['alias.test'],
      },
      vite: {
        server: {
          allowedHosts: ['vite.test'],
        },
      },
    })))
    const server = createServer()
    await server.init()

    expect(loadDevServerHint(cwd)?.allowedHosts).toEqual(['alias.test', 'vite.test'])
  })

  it('should allow the remembered `vite.server.allowedHosts` before the config loads', async () => {
    await mkdir(join(cwd, 'node_modules'))
    saveDevServerHint(cwd, {
      allowedHosts: ['.example.test'],
    })
    const { promise: loaded, resolve } = Promise.withResolvers<FakeNuxt>()
    loadNuxt.mockImplementation(() => loaded)
    const server = createServer()
    const listening = new Promise<void>(resolve => server.once('listening', () => resolve()))
    const started = server.init()
    await listening

    await expect(statusForHost(server, 'app.example.test')).resolves.toBe(200)
    await expect(statusForHost(server, 'other.test')).resolves.toBe(403)

    resolve(createNuxt())
    await started
    await expect(statusForHost(server, 'app.example.test')).resolves.toBe(403)
  })

  it('should follow `vite.server.allowedHosts` across config reloads', async () => {
    const server = createServer()
    await server.init()
    await expect(statusForHost(server, 'alias.test')).resolves.toBe(403)

    loadNuxt.mockImplementation(() => Promise.resolve(createNuxtWithHosts(['alias.test'])))
    await server.load(true, {
      type: 'config',
      files: [
        join(cwd, 'nuxt.config.ts'),
      ],
    })
    await expect(statusForHost(server, 'alias.test')).resolves.toBe(200)

    loadNuxt.mockImplementation(() => Promise.resolve(createNuxt()))
    await server.load(true, {
      type: 'config',
      files: [
        join(cwd, 'nuxt.config.ts'),
      ],
    })
    await expect(statusForHost(server, 'alias.test')).resolves.toBe(403)
  })

  it('should keep the hosts of the last loaded config when a reload fails', async () => {
    loadNuxt.mockImplementation(() => Promise.resolve(createNuxtWithHosts(['alias.test'])))
    const server = createServer()
    await server.init()

    loadNuxt.mockImplementation(() => Promise.reject(new Error('broken on reload')))
    await server.load(true, {
      type: 'config',
      files: [
        join(cwd, 'nuxt.config.ts'),
      ],
    })

    // 500 is the load-failure page, so the host check let the request through.
    await expect(statusForHost(server, 'alias.test', '/')).resolves.toBe(500)
  })
})

describe('dev server allowed hosts', () => {
  it('should add the listener hostnames to `devServer.allowedHosts` and `vite.server.allowedHosts`', async () => {
    const nuxt = createNuxt({
      devServer: {
        allowedHosts: ['alias.test'],
      },
    })
    loadNuxt.mockImplementation(() => Promise.resolve(nuxt))
    const server = createServer()
    await server.init()

    expect(nuxt.options.devServer.allowedHosts).toEqual(['alias.test', '127.0.0.1'])
    expect(nuxt.options.vite.server.allowedHosts).toEqual(['127.0.0.1'])
  })

  it('should allow any host in `devServer.allowedHosts` and `vite.server.allowedHosts` for `--public`', async () => {
    const nuxt = createNuxt({
      devServer: {
        allowedHosts: ['alias.test'],
      },
      vite: { server: {} },
    })
    loadNuxt.mockImplementation(() => Promise.resolve(nuxt))
    const server = createServer({
      listenOverrides: {
        hostname: '127.0.0.1',
        port: 0,
        public: true,
        showURL: false,
        qr: false,
      },
    })
    await server.init()

    expect(nuxt.options.devServer.allowedHosts).toBe(true)
    expect(nuxt.options.vite.server.allowedHosts).toBe(true)
  })

  it('should pass the listener hostnames as `devServer.allowedHosts` defaults on reload', async () => {
    const server = createServer()
    await server.init()

    await server.load(true, { type: 'shortcut' })

    const { defaults } = loadNuxt.mock.lastCall![0]
    expect(defaults.devServer.allowedHosts).toEqual(['127.0.0.1'])
    expect(defaults.vite.server.allowedHosts).toEqual(['127.0.0.1'])
  })
})

describe('dev server cors origins', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  async function resolveCorsOrigins(config: Record<string, any> = {}, listenOverrides: Record<string, any> = {}) {
    let nuxt: FakeNuxt | undefined
    loadNuxt.mockImplementation(({ defaults }) => Promise.resolve(nuxt = createNuxt(defu(config, defaults))))
    const server = createServer({
      listenOverrides: {
        hostname: '127.0.0.1',
        port: 0,
        showURL: false,
        qr: false,
        ...listenOverrides,
      },
    })
    await server.init()
    const { port } = server.listener.address as AddressInfo
    return { port, origin: nuxt!.options.devServer.cors?.origin }
  }

  it.each([
    {
      name: 'list',
      configured: ['http://localhost:5173'],
    },
    { name: 'empty list', configured: [] },
    { name: 'string', configured: 'http://localhost:5173' },
    { name: '`*`', configured: '*' },
  ])('should leave a configured $name as it is', async ({ configured }) => {
    vi.stubEnv('PORTLESS_URL', 'https://myapp.localhost/')

    const { origin } = await resolveCorsOrigins({
      devServer: {
        cors: { origin: configured },
      },
    })

    expect(origin).toEqual(configured)
  })

  it('should leave a configured list as it is with `--tunnel`', async () => {
    const { origin } = await resolveCorsOrigins({
      devServer: {
        cors: {
          origin: ['http://localhost:5173'],
        },
      },
    }, { tunnel: true })

    expect(origin).toEqual(['http://localhost:5173'])
  })

  it('should allow any origin with `--public`', async () => {
    const { origin } = await resolveCorsOrigins({
      devServer: {
        cors: {
          origin: ['http://localhost:5173'],
        },
      },
    }, { public: true })

    expect(origin).toBe('*')
  })

  it('should leave the default to Nuxt without a hostname', async () => {
    const { origin } = await resolveCorsOrigins({}, { hostname: undefined })

    expect(origin).toBeUndefined()
  })

  it('should allow a loopback origin with the listener port', async () => {
    const { port, origin } = await resolveCorsOrigins()

    expect(origin(`http://127.0.0.1:${port}`)).toBe(true)
  })

  it('should allow the tunnel origin with a hostname', async () => {
    const { origin } = await resolveCorsOrigins({}, { tunnel: true })

    expect(origin('https://tunnel.example.test')).toBe(true)
    expect(origin('https://other.example.test')).toBe(false)
  })

  it('should keep localhost origins allowed alongside the listener origin', async () => {
    const { origin } = await resolveCorsOrigins()

    expect(origin('http://localhost:5173')).toBe(true)
    expect(origin('http://127.0.0.1:3001')).toBe(true)
    expect(origin('http://[::1]:3000')).toBe(true)
    expect(origin('http://example.test')).toBe(false)
  })

  it('should allow the tunnel origin of an app with a base URL', async () => {
    const { origin } = await resolveCorsOrigins({
      app: { baseURL: '/app/', buildAssetsDir: '/_nuxt/' },
    }, { tunnel: true })

    expect(origin('https://tunnel.example.test')).toBe(true)
  })

  it('should allow the portless origins without a hostname', async () => {
    vi.stubEnv('PORTLESS_URL', 'https://myapp.test/')
    vi.stubEnv('PORTLESS_NGROK_URL', 'https://share.example.test/')

    const { origin } = await resolveCorsOrigins({}, { hostname: undefined })

    expect(origin('https://myapp.test')).toBe(true)
    expect(origin('https://share.example.test')).toBe(true)
    expect(origin('https://example.test')).toBe(false)
  })

  it('should allow the tunnel origin of a listener that rebinds to the configured port', async () => {
    await mkdir(join(cwd, 'node_modules'))
    const [hintedPort, configuredPort] = await Promise.all([0, 1].map(async () => {
      const held = createNetServer().listen(0, '127.0.0.1')
      await once(held, 'listening')
      const { port } = held.address() as AddressInfo
      held.close()
      return port
    }))
    saveDevServerHint(cwd, { port: hintedPort })
    let nuxt: FakeNuxt | undefined
    loadNuxt.mockImplementation(({ defaults }) => Promise.resolve(nuxt = createNuxt({
      devServer: { port: configuredPort, cors: defaults.devServer.cors },
    })))
    const server = createServer({
      listenOverrides: {
        hostname: '127.0.0.1',
        tunnel: true,
        showURL: false,
        qr: false,
      },
    })

    await server.init()

    expect((server.listener.address as AddressInfo).port).toBe(configuredPort)
    expect(nuxt!.options.devServer.cors.origin('https://tunnel.example.test')).toBe(true)
  })
})

describe('dev server config reload', () => {
  function stubConfigDiff(changedKeys: string[]) {
    diffNuxtConfig.mockImplementation(() => changedKeys.map(label => ({
      type: 'changed',
      path: label.split('.'),
      label,
    })))
    loadNuxtConfig.mockImplementation(async (options: { onConfigResolved?: (ctx: { rawConfig: Record<string, unknown> }) => void }) => {
      await options.onConfigResolved?.({
        rawConfig: { revision: changedKeys.length },
      })
      return {}
    })
    loadNuxt.mockImplementation(async (options: { onConfigResolved?: (ctx: { rawConfig: Record<string, unknown> }) => void }) => {
      await options.onConfigResolved?.({
        rawConfig: { revision: 0 },
      })
      return createNuxt()
    })
  }

  it('should skip a reload when the saved config resolves to the same values', async () => {
    stubConfigDiff([])
    const server = createServer()
    await server.init()
    loadNuxt.mockClear()

    server.scheduleReload({
      type: 'config',
      files: [
        join(cwd, 'nuxt.config.ts'),
      ],
    })
    await vi.waitFor(() => expect(loadNuxtConfig).toHaveBeenCalled())

    expect(loadNuxt).not.toHaveBeenCalled()
  })

  it('should reload when the saved config changes a key', async () => {
    stubConfigDiff(['ssr'])
    const server = createServer()
    await server.init()
    loadNuxt.mockClear()

    server.scheduleReload({
      type: 'config',
      files: [
        join(cwd, 'nuxt.config.ts'),
      ],
    })

    await vi.waitFor(() => expect(loadNuxt).toHaveBeenCalledTimes(1))
  })

  it('should print the changed config keys after a config reload', async () => {
    stubConfigDiff(['runtimeConfig.public.foo'])
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const server = createServer()
    await server.init()

    server.scheduleReload({
      type: 'config',
      files: [
        join(cwd, 'nuxt.config.ts'),
      ],
    })

    await vi.waitFor(() => expect(info).toHaveBeenCalledWith(expect.stringContaining('`runtimeConfig.public.foo` updated')))
    info.mockRestore()
  })

  it('should collapse several changes in one debounce window into a single reload', async () => {
    stubConfigDiff(['ssr'])
    const server = createServer()
    await server.init()
    loadNuxt.mockClear()

    server.scheduleReload({ type: 'shortcut' })
    server.scheduleReload({ type: 'shortcut' })

    await vi.waitFor(() => expect(loadNuxt).toHaveBeenCalledTimes(1), { timeout: 10_000 })
    expect(loadNuxt).toHaveBeenCalledTimes(1)
  })

  it('should not reload once shut down', async () => {
    const server = createServer()
    await server.init()
    loadNuxt.mockClear()

    server.scheduleReload({ type: 'shortcut' })
    server.closeWatchers()
    server.shutdown()
    await server.load(true, { type: 'shortcut' })
    await new Promise(resolve => setTimeout(resolve, 50))

    expect(loadNuxt).not.toHaveBeenCalled()
  })
})

describe('dev server shutdown', () => {
  it('should close the nuxt instance and drop the lock', async () => {
    const nuxt = createNuxt()
    const close = vi.fn(() => Promise.resolve())
    nuxt.close = close
    loadNuxt.mockImplementation(() => Promise.resolve(nuxt))
    const server = createServer()
    await server.init()

    server.closeWatchers()
    await server.listener.close()
    await server.close()
    server.releaseLock()

    expect(close).toHaveBeenCalledTimes(1)
    expect(existsSync(join(cwd, '.nuxt', 'nuxt.lock'))).toBe(false)
  })

  it('should drop open websocket connections before running nuxt close hooks', async () => {
    const nuxt = createNuxt()
    const upgraded = new Set<Socket>()
    Object.assign(nuxt.server, {
      upgrade: (_req: unknown, socket: Socket) => {
        upgraded.add(socket)
        socket.once('close', () => upgraded.delete(socket))
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
      },
    })
    nuxt.hook('close', () => vi.waitFor(() => expect(upgraded.size).toBe(0), { timeout: 2000 }))
    nuxt.close = () => nuxt.callHook('close')
    loadNuxt.mockImplementation(() => Promise.resolve(nuxt))
    const server = createServer()
    await server.init()
    const { port } = server.listener.address as AddressInfo

    const client = connect(port, '127.0.0.1')
    client.on('error', () => {})
    client.write('GET /_ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n')
    await vi.waitFor(() => expect(upgraded.size).toBe(1))

    await expect(server.close()).resolves.toBeUndefined()
    client.destroy()
  })

  it('should stop answering once the listener is closed', async () => {
    const server = createServer()
    await server.init()
    const { port } = server.listener.address as AddressInfo

    await server.listener.close()

    await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow()
  })

  it('should answer a request that was in flight when a reload starts', async () => {
    let release: (() => void) | undefined
    const nuxt = createNuxt()
    nuxt.server.handler = (_req, res) => {
      release = () => res.end('late')
    }
    loadNuxt.mockImplementation(() => Promise.resolve(nuxt))
    const server = createServer()
    await server.init()

    const pending = get(server)
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))

    loadNuxt.mockImplementation(() => Promise.resolve(createNuxt()))
    await server.load(true, { type: 'shortcut' })

    await expect(pending).resolves.toMatchObject({ status: 503 })
  })

  it('should hand a request to the app once when the render fails', async () => {
    let calls = 0
    const nuxt = createNuxt()
    nuxt.server.handler = (_req, res) => {
      calls++
      res.statusCode = 500
      res.end('boom')
    }
    loadNuxt.mockImplementation(() => Promise.resolve(nuxt))
    const server = createServer()
    await server.init()

    await expect(get(server)).resolves.toMatchObject({ status: 500, body: 'boom' })
    expect(calls).toBe(1)

    await expect(get(server)).resolves.toMatchObject({ status: 500, body: 'boom' })
    expect(calls).toBe(2)
  })

  it('should identify every request it forwards to the app', async () => {
    const ids: Array<string | undefined> = []
    const labels: Array<string | undefined> = []
    const nuxt = createNuxt()
    nuxt.server.handler = (req: any, res) => {
      ids.push(req.headers['x-nuxt-dev-request-id'])
      labels.push(req.headers['x-nuxt-dev-request-label'])
      res.end('app')
    }
    loadNuxt.mockImplementation(() => Promise.resolve(nuxt))
    const server = createServer({ captureUIEvents: true })
    await server.init()

    await get(server)
    await get(server, '/about')

    expect(ids).toHaveLength(2)
    expect(ids[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(ids[1]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
    expect(ids[0]).not.toBe(ids[1])
    expect(labels).toEqual(['GET%20%2F', 'GET%20%2Fabout'])
  })

  it('should not label requests when nothing will take the label off again', async () => {
    let seen: Record<string, string> = {}
    let raw: string[] = []
    const nuxt = createNuxt()
    nuxt.server.handler = (req: any, res) => {
      seen = req.headers
      raw = req.rawHeaders
      res.end('app')
    }
    loadNuxt.mockImplementation(() => Promise.resolve(nuxt))
    const server = createServer()
    await server.init()

    const { port } = server.listener.address as AddressInfo
    await fetch(`http://127.0.0.1:${port}/api/proxy?token=secret`, {
      headers: { 'x-nuxt-dev-request-label': 'GET%20%2Fsomewhere-else' },
    }).then(response => response.text())

    expect(seen['x-nuxt-dev-request-id']).toMatch(/^[0-9a-f-]{36}$/)
    expect(seen).not.toHaveProperty('x-nuxt-dev-request-label')
    expect(raw.map(value => value.toLowerCase())).not.toContain('x-nuxt-dev-request-label')
    expect(raw.join('\n')).not.toContain('secret')
  })

  it('should replace attribution headers a client sent itself', async () => {
    let seen: Record<string, string> = {}
    let raw: string[] = []
    const nuxt = createNuxt()
    nuxt.server.handler = (req: any, res) => {
      seen = req.headers
      raw = req.rawHeaders
      res.end('app')
    }
    loadNuxt.mockImplementation(() => Promise.resolve(nuxt))
    const server = createServer({ captureUIEvents: true })
    await server.init()

    const { port } = server.listener.address as AddressInfo
    await fetch(`http://127.0.0.1:${port}/`, {
      headers: {
        'x-nuxt-dev-request-id': 'forged',
        'x-nuxt-dev-request-label': 'GET%20%2Fsomewhere-else',
      },
    }).then(response => response.text())

    expect(seen['x-nuxt-dev-request-id']).not.toBe('forged')
    expect(seen['x-nuxt-dev-request-label']).toBe('GET%20%2F')
    expect(raw.filter(value => value === 'forged' || value === 'GET%20%2Fsomewhere-else')).toEqual([])
  })
})

describe('dev server handover', () => {
  it('should take the lock from the process it is replacing', async () => {
    const { acquireLock } = await import('../../../src/utils/lockfile')
    const outgoing = acquireLock(join(cwd, '.nuxt'), { command: 'dev', cwd })
    expect(outgoing.release).toBeTypeOf('function')

    const server = createServer({ handoverFrom: process.pid })
    await server.init()

    const lock = JSON.parse(readFileSync(join(cwd, '.nuxt', 'nuxt.lock'), 'utf8'))
    expect(lock).toMatchObject({ pid: process.pid, port: (server.listener.address as AddressInfo).port })
  })

  it('should say who it handed over to when its own lock was claimed', async () => {
    const server = createServer()
    await server.init()
    const { getTakeoverPid, markTakenOver } = await import('../../../src/utils/lockfile')
    markTakenOver(join(cwd, '.nuxt'), process.ppid)
    expect(getTakeoverPid(join(cwd, '.nuxt'))).toBe(process.ppid)

    const notices: string[] = []
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      notices.push(String(chunk))
      return true
    })

    server.releaseLock()
    write.mockRestore()

    expect(notices.join('')).toContain(`Handed over to another \`nuxt dev\` (PID ${process.ppid})`)
  })
})

describe('dev server websocket upgrades', () => {
  function upgrade(server: InstanceType<typeof NuxtDevServer>, path: string, protocol: string | null = 'vite-ping') {
    const { port } = server.listener.address as AddressInfo
    const client = connect(port, '127.0.0.1')
    client.on('error', () => {})
    let response = ''
    client.on('data', (chunk) => {
      response += chunk
    })
    const closed = new Promise<void>(resolve => client.once('close', () => resolve()))
    client.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n${protocol
      ? `Sec-WebSocket-Protocol: ${protocol}\r\n`
      : ''}Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`)
    return {
      client,
      closed,
      response: () => response,
    }
  }

  function expectClosedPromptly(closed: Promise<void>) {
    return expect(Promise.race([
      closed.then(() => 'closed'),
      new Promise(resolve => setTimeout(resolve, 2000, 'pending')),
    ])).resolves.toBe('closed')
  }

  function accept(_req: unknown, socket: Socket) {
    socket.once('end', () => socket.destroy())
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
  }

  async function attachFakeVite(nuxt: FakeNuxt, server: Record<string, any> = {}) {
    const config = { server }
    await nuxt.callHook('vite:extend', { config })
    const base = '/_nuxt/'
    const hmrBase = server.ws.path
      ? join(base, server.ws.path)
      : base
    server.ws.server.on('upgrade', (req: import('node:http').IncomingMessage, socket: Socket) => {
      const protocol = req.headers['sec-websocket-protocol']
      if ((protocol === 'vite-hmr' || protocol === 'vite-ping') && new URL(`http://example.com${req.url}`).pathname === hmrBase) {
        accept(req, socket)
      }
    })
    await nuxt.callHook('vite:serverCreated', {
      config: { base },
    }, { isClient: true, isServer: false })
  }

  async function startServer(nuxt: FakeNuxt) {
    loadNuxt.mockImplementation(() => Promise.resolve(nuxt))
    const server = createServer()
    await server.init()
    return server
  }

  it('should close Vite HMR upgrades that arrive before Vite attaches', async () => {
    const nuxt = createNuxt()
    const nitroUpgrade = vi.fn()
    Object.assign(nuxt.server, { upgrade: nitroUpgrade })
    const server = await startServer(nuxt)

    const { closed, response } = upgrade(server, '/_nuxt/')
    await expectClosedPromptly(closed)
    expect(response()).toBe('')
    expect(nitroUpgrade).not.toHaveBeenCalled()
  })

  it('should close Vite HMR upgrades before Vite attaches when a module listens for upgrades', async () => {
    const nuxt = createNuxt()
    nuxt.hook('listen', (server: import('node:http').Server) => {
      server.on('upgrade', () => {})
      setTimeout(() => server.on('upgrade', () => {}))
    })
    const server = await startServer(nuxt)
    await new Promise(resolve => setTimeout(resolve, 10))

    const { closed, response } = upgrade(server, '/_nuxt/')
    await expectClosedPromptly(closed)
    expect(response()).toBe('')
  })

  it('should close Vite HMR upgrades before Vite attaches when the SSR Vite server exists', async () => {
    const nuxt = createNuxt()
    const server = await startServer(nuxt)
    await nuxt.callHook('vite:extend', {
      config: { server: {} },
    })
    await nuxt.callHook('vite:serverCreated', {
      config: { base: '/_nuxt/' },
    }, { isClient: false, isServer: true })

    const { closed } = upgrade(server, '/_nuxt/')
    await expectClosedPromptly(closed)
  })

  it('should hand Vite HMR upgrades to Vite once it attaches', async () => {
    const nuxt = createNuxt()
    const nitroUpgrade = vi.fn()
    Object.assign(nuxt.server, { upgrade: nitroUpgrade })
    const server = await startServer(nuxt)
    await attachFakeVite(nuxt)

    for (const protocol of ['vite-ping', 'vite-hmr']) {
      const { client, response } = upgrade(server, '/_nuxt/?token=abc', protocol)
      await vi.waitFor(() => expect(response()).toContain('101 Switching Protocols'))
      client.destroy()
    }
    expect(nitroUpgrade).not.toHaveBeenCalled()
  })

  it('should hand Vite HMR upgrades to Vite even when Nuxt has no upgrade handler', async () => {
    const nuxt = createNuxt()
    const server = await startServer(nuxt)
    await attachFakeVite(nuxt)

    const { client, response } = upgrade(server, '/_nuxt/')
    await vi.waitFor(() => expect(response()).toContain('101 Switching Protocols'))
    client.destroy()
  })

  it.each([
    [
      'ws',
      {
        ws: { path: 'hmr' },
      },
    ],
    [
      'hmr',
      {
        hmr: { path: 'hmr' },
      },
    ],
  ])('should hand Vite HMR upgrades on a custom %s path to Vite', async (_key, viteServer) => {
    const nuxt = createNuxt()
    const nitroUpgrade = vi.fn()
    Object.assign(nuxt.server, { upgrade: nitroUpgrade })
    const server = await startServer(nuxt)
    await attachFakeVite(nuxt, viteServer)

    const { client, response } = upgrade(server, '/_nuxt/hmr')
    await vi.waitFor(() => expect(response()).toContain('101 Switching Protocols'))
    expect(nitroUpgrade).not.toHaveBeenCalled()
    client.destroy()
  })

  it.each([
    ['another asset path', '/_nuxt/other', 'vite-ping'],
    ['another protocol', '/_nuxt/', 'graphql-ws'],
  ])('should leave asset upgrades Vite does not accept to other listeners (%s)', async (_label, path, protocol) => {
    const nuxt = createNuxt()
    const nitroUpgrade = vi.fn((_req: unknown, socket: Socket) => socket.destroy())
    Object.assign(nuxt.server, { upgrade: nitroUpgrade })
    nuxt.hook('listen', (server: import('node:http').Server) => {
      server.on('upgrade', (req: import('node:http').IncomingMessage, socket: Socket) => {
        if (req.url === path && req.headers['sec-websocket-protocol'] === protocol) {
          accept(req, socket)
        }
      })
    })
    const server = await startServer(nuxt)
    await attachFakeVite(nuxt)

    const { client, response } = upgrade(server, path, protocol)
    await vi.waitFor(() => expect(response()).toContain('101 Switching Protocols'))
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(client.destroyed).toBe(false)
    expect(nitroUpgrade).not.toHaveBeenCalled()
    client.destroy()
  })

  it.each(['//a:b', 'http://a:b/'])('should not throw on an upgrade to %s', async (path) => {
    const nuxt = createNuxt()
    const nitroUpgrade = vi.fn((_req: unknown, socket: Socket) => socket.destroy())
    Object.assign(nuxt.server, { upgrade: nitroUpgrade })
    const server = await startServer(nuxt)
    await attachFakeVite(nuxt)
    const uncaught = vi.fn()
    process.on('uncaughtException', uncaught)

    try {
      const { closed } = upgrade(server, path)
      await expectClosedPromptly(closed)
      expect(uncaught).not.toHaveBeenCalled()
    }
    finally {
      process.off('uncaughtException', uncaught)
    }
  })

  it('should route other upgrades to the Nuxt server', async () => {
    const nuxt = createNuxt()
    const nitroUpgrade = vi.fn((_req: unknown, socket: Socket) => socket.destroy())
    Object.assign(nuxt.server, { upgrade: nitroUpgrade })
    const server = await startServer(nuxt)

    const { closed } = upgrade(server, '/_ws')
    await expectClosedPromptly(closed)
    expect(nitroUpgrade).toHaveBeenCalledTimes(1)
  })

  it('should leave upgrades to other listeners when Nuxt has no upgrade handler', async () => {
    const nuxt = createNuxt()
    nuxt.hook('listen', (server: import('node:http').Server) => {
      server.on('upgrade', accept)
    })
    const server = await startServer(nuxt)

    const { client, response } = upgrade(server, '/_ws', 'chat')
    await vi.waitFor(() => expect(response()).toContain('101 Switching Protocols'))
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(client.destroyed).toBe(false)
    client.destroy()
  })

  it.each([
    undefined,
    'vite',
    'webpack',
    'rspack',
    '@nuxt/webpack-builder',
    '@nuxt/rspack-builder',
  ])('should leave asset upgrades to the bundler with %s', async (builder) => {
    const nuxt = createNuxt({ builder })
    const nitroUpgrade = vi.fn((_req: unknown, socket: Socket) => socket.destroy())
    Object.assign(nuxt.server, { upgrade: nitroUpgrade })
    nuxt.hook('listen', (server: import('node:http').Server) => {
      server.on('upgrade', (req: import('node:http').IncomingMessage, socket: Socket) => {
        if (new URL(`http://example.com${req.url}`).pathname === '/_nuxt/rsbuild-hmr') {
          accept(req, socket)
        }
      })
    })
    const server = await startServer(nuxt)

    const { client, response } = upgrade(server, '/_nuxt/rsbuild-hmr?token=abc', null)
    await vi.waitFor(() => expect(response()).toContain('101 Switching Protocols'))
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(client.destroyed).toBe(false)
    expect(nitroUpgrade).not.toHaveBeenCalled()
    client.destroy()
  })

  it.each(['webpack', 'rspack'])('should route other upgrades to the Nuxt server with %s', async (builder) => {
    const nuxt = createNuxt({ builder })
    const nitroUpgrade = vi.fn((_req: unknown, socket: Socket) => socket.destroy())
    Object.assign(nuxt.server, { upgrade: nitroUpgrade })
    const server = await startServer(nuxt)

    const { closed } = upgrade(server, '/_ws', null)
    await expectClosedPromptly(closed)
    expect(nitroUpgrade).toHaveBeenCalledTimes(1)
  })

  it('should close Vite HMR upgrades after a reload until the new Vite server attaches', async () => {
    const first = createNuxt()
    first.close = () => first.callHook('close')
    const server = await startServer(first)
    await attachFakeVite(first)

    loadNuxt.mockImplementation(() => Promise.resolve(createNuxt()))
    await server.load(true, { type: 'shortcut' })

    const { closed, response } = upgrade(server, '/_nuxt/')
    await expectClosedPromptly(closed)
    expect(response()).toBe('')
  })

  it('should route upgrades to the new instance when a `close` hook settles after a reload', async () => {
    let release: (() => void) | undefined
    let closing: Promise<void> | undefined
    const first = createNuxt()
    first.hook('close', () => new Promise<void>((resolve) => {
      release = resolve
    }))
    first.close = () => closing = first.callHook('close')
    const server = await startServer(first)
    const second = createNuxt()
    const nitroUpgrade = vi.fn(accept)
    Object.assign(second.server, { upgrade: nitroUpgrade })
    loadNuxt.mockImplementation(() => Promise.resolve(second))
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})

    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout'],
    })
    try {
      const reload = server.load(true, { type: 'shortcut' })
      await vi.advanceTimersByTimeAsync(10_000)
      await reload
    }
    finally {
      vi.useRealTimers()
    }
    release?.()
    await closing

    const { client, response } = upgrade(server, '/_ws', null)
    await vi.waitFor(() => expect(response()).toContain('101 Switching Protocols'))
    expect(nitroUpgrade).toHaveBeenCalledTimes(1)
    client.destroy()
    warn.mockRestore()
  })
})
