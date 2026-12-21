import type { IncomingHttpHeaders, RequestListener } from 'node:http'
import type { ClientHttp2Session, ClientHttp2Stream } from 'node:http2'
import type { BoundServer, Listener, ListenOptions } from '../../src/dev/listen'

import { readFileSync } from 'node:fs'
import { connect as connectHttp2 } from 'node:http2'
import { Agent as HttpsAgent, request as requestHttps } from 'node:https'
import { connect } from 'node:net'
import { networkInterfaces } from 'node:os'
import { connect as connectTls } from 'node:tls'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { canOpenBrowser, copyURL, formatDisplayURL, getNetworkAddresses, isReusePortSupported, listen, matchesBoundTarget, openBrowser, parsePort, resolveOpenCommand, validateHostname } from '../../src/dev/listen'
import { logger } from '../../src/utils/logger'

const writeText = vi.hoisted(() => vi.fn())
const isolatedEnvironment = vi.hoisted(() => ({ current: undefined as string | undefined }))

vi.mock('std-env', async importOriginal => ({
  ...await importOriginal<typeof import('std-env')>(),
  isCI: false,
}))

vi.mock('tinyclip', () => ({ writeText }))
vi.mock('../../src/dev/environment', () => ({
  detectIsolatedEnvironment: () => isolatedEnvironment.current,
  isWsl: (platform: NodeJS.Platform, env: NodeJS.ProcessEnv) => platform === 'linux' && !!env.WSL_DISTRO_NAME,
}))

const spawn = vi.hoisted(() => vi.fn((_command: string, _args: string[]) => ({
  once: () => {},
  off: () => {},
  unref: () => {},
})))

vi.mock('node:child_process', () => ({ spawn }))

vi.mock('node:os', () => ({
  networkInterfaces: vi.fn(() => ({})),
  release: () => 'test',
}))

const mocked = vi.mocked(networkInterfaces)

const realPlatform = process.platform
const realEnv = { ...process.env }

/** Pretend to run on `platform`, with only the display variables in `env` set. */
function stubEnvironment(platform: NodeJS.Platform, env: NodeJS.ProcessEnv = {}) {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  process.env = {
    ...realEnv,
    BROWSER: undefined,
    DISPLAY: undefined,
    WAYLAND_DISPLAY: undefined,
    WSL_DISTRO_NAME: undefined,
    TERM: undefined,
    TERM_PROGRAM: undefined,
    ...env,
  }
}

function restoreEnvironment() {
  Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true })
  process.env = { ...realEnv }
}

describe('getNetworkAddresses', () => {
  it('should return external IPv4 addresses', () => {
    mocked.mockReturnValue({
      lo0: [
        { address: '127.0.0.1', family: 'IPv4', internal: true } as any,
      ],
      en0: [
        { address: '192.168.1.20', family: 'IPv4', internal: false } as any,
        { address: 'fe80::1', family: 'IPv6', internal: false } as any,
      ],
    })

    expect(getNetworkAddresses()).toEqual(['192.168.1.20'])
  })

  it('should ignore IPv4 link-local addresses', () => {
    mocked.mockReturnValue({
      bridge0: [
        { address: '169.254.13.37', family: 'IPv4', internal: false } as any,
      ],
      en0: [
        { address: '192.168.1.20', family: 'IPv4', internal: false } as any,
      ],
    })

    expect(getNetworkAddresses()).toEqual(['192.168.1.20'])
  })

  it('should ignore subnet base addresses that no host answers on', () => {
    mocked.mockReturnValue({
      bridge100: [
        {
          address: '192.168.215.0',
          cidr: '192.168.215.0/24',
          family: 'IPv4',
          internal: false,
        } as any,
      ],
      en0: [
        {
          address: '192.168.1.20',
          cidr: '192.168.1.20/24',
          family: 'IPv4',
          internal: false,
        } as any,
      ],
    })

    expect(getNetworkAddresses()).toEqual(['192.168.1.20'])
  })

  it('should keep a base address in a point-to-point subnet', () => {
    mocked.mockReturnValue({
      ptp0: [
        {
          address: '10.0.0.0',
          cidr: '10.0.0.0/31',
          family: 'IPv4',
          internal: false,
        } as any,
      ],
    })

    expect(getNetworkAddresses()).toEqual(['10.0.0.0'])
  })
})

describe('formatDisplayURL', () => {
  it('should include a non-default port', () => {
    expect(formatDisplayURL('http', 'localhost', 3000, '/')).toBe('http://localhost:3000/')
    expect(formatDisplayURL('https', 'localhost', 8443, '/')).toBe('https://localhost:8443/')
  })

  it('should omit the default port for the protocol', () => {
    expect(formatDisplayURL('http', 'localhost', 80, '/')).toBe('http://localhost/')
    expect(formatDisplayURL('https', 'localhost', 443, '/')).toBe('https://localhost/')
    expect(formatDisplayURL('https', 'localhost', 80, '/')).toBe('https://localhost:80/')
  })

  it('should bracket ipv6 hosts', () => {
    expect(formatDisplayURL('http', '::1', 3000, '/')).toBe('http://[::1]:3000/')
  })

  it('should decode a percent-encoded base url', () => {
    expect(formatDisplayURL('http', 'localhost', 3000, '/%C3%A9t%C3%A9/')).toBe('http://localhost:3000/été/')
  })

  it('should leave a malformed encoding alone', () => {
    expect(formatDisplayURL('http', 'localhost', 3000, '/%E0%A4%A/')).toBe('http://localhost:3000/%E0%A4%A/')
  })
})

describe('validateHostname', () => {
  it('should pass through valid hosts', () => {
    expect(validateHostname('localhost')).toBe('localhost')
    expect(validateHostname('127.0.0.1')).toBe('127.0.0.1')
    expect(validateHostname('::1')).toBe('::1')
    expect(validateHostname('my-app.example.com')).toBe('my-app.example.com')
    expect(validateHostname('')).toBe('')
    expect(validateHostname(undefined)).toBeUndefined()
  })

  it('should fall back to `localhost` for an invalid host', () => {
    expect(validateHostname('local host')).toBe('localhost')
    expect(validateHostname('http://localhost')).toBe('localhost')
    expect(validateHostname('-nope')).toBe('localhost')
    expect(validateHostname(`${'a'.repeat(64)}.com`)).toBe('localhost')
  })

  it('should fall back to all interfaces when public', () => {
    expect(validateHostname('local host', true)).toBe('')
  })
})

describe('parsePort', () => {
  it.each([
    ['0', 0],
    ['3000', 3000],
    [65_535, 65_535],
    ['', undefined],
    [undefined, undefined],
  ])('should parse %j as %j', (value, expected) => {
    expect(parsePort(value)).toBe(expected)
  })

  it.each([
    'nope',
    '-1',
    '1.5',
    '65536',
    'Infinity',
  ])('should reject %s', (value) => {
    expect(() => parsePort(value)).toThrow(`Invalid port \`${value}\``)
  })
})

describe('matchesBoundTarget', () => {
  function bound(overrides: Partial<BoundServer> = {}): BoundServer {
    return {
      server: undefined as never,
      address: { address: '127.0.0.1', port: 3000, family: 'IPv4' },
      https: false,
      hostname: 'localhost',
      ...overrides,
    }
  }

  it('should accept a listener bound to the resolved address', () => {
    expect(matchesBoundTarget(bound(), { port: 3000, hostname: 'localhost' })).toBe(true)
    expect(matchesBoundTarget(bound(), { port: '3000' })).toBe(true)
    expect(matchesBoundTarget(bound(), {})).toBe(true)
  })

  it('should accept a port that fell back because the requested one was in use', () => {
    expect(matchesBoundTarget(bound({
      address: { address: '127.0.0.1', port: 3001, family: 'IPv4' },
      requestedPort: 3000,
    }), { port: 3000 })).toBe(true)
  })

  it('should reject a different port, host or protocol', () => {
    expect(matchesBoundTarget(bound(), { port: 4000 })).toBe(false)
    expect(matchesBoundTarget(bound(), { hostname: '0.0.0.0' })).toBe(false)
    expect(matchesBoundTarget(bound(), { public: true })).toBe(false)
    expect(matchesBoundTarget(bound(), { https: true })).toBe(false)
  })

  it('should compare against the host an invalid one falls back to', () => {
    expect(matchesBoundTarget(bound(), { hostname: 'not a host' })).toBe(true)
  })
})

describe('resolveOpenCommand', () => {
  const url = 'http://localhost:3000/'

  it('should use the platform default when `BROWSER` is unset', () => {
    expect(resolveOpenCommand(url, 'darwin', {})).toEqual([
      'open',
      [url],
    ])
    expect(resolveOpenCommand(url, 'linux', {})).toEqual([
      'xdg-open',
      [url],
    ])
    expect(resolveOpenCommand(url, 'win32', {})).toEqual([
      'cmd.exe',
      ['/c', 'start', '""', url],
    ])
  })

  it('should open via `cmd.exe` on WSL', () => {
    expect(resolveOpenCommand(url, 'linux', { WSL_DISTRO_NAME: 'Ubuntu' })).toEqual([
      'cmd.exe',
      ['/c', 'start', '""', url],
    ])
  })

  it('should not open anything for `BROWSER=none`', () => {
    expect(resolveOpenCommand(url, 'linux', { BROWSER: 'none' })).toBeUndefined()
  })

  it('should respect `BROWSER` and `BROWSER_ARGS`', () => {
    expect(resolveOpenCommand(url, 'linux', { BROWSER: 'firefox' })).toEqual([
      'firefox',
      [url],
    ])
    expect(resolveOpenCommand(url, 'linux', { BROWSER: 'firefox', BROWSER_ARGS: '--private-window' })).toEqual([
      'firefox',
      ['--private-window', url],
    ])
  })

  it('should launch a named application with `open -a` on macOS', () => {
    expect(resolveOpenCommand(url, 'darwin', { BROWSER: 'Firefox' })).toEqual([
      'open',
      ['-a', 'Firefox', url],
    ])
    expect(resolveOpenCommand(url, 'darwin', { BROWSER: 'Firefox', BROWSER_ARGS: '--private-window' })).toEqual([
      'open',
      [
        '-a',
        'Firefox',
        url,
        '--args',
        '--private-window',
      ],
    ])
    expect(resolveOpenCommand(url, 'darwin', { BROWSER: '/usr/local/bin/firefox' })).toEqual([
      '/usr/local/bin/firefox',
      [url],
    ])
  })

  it('should treat a `BROWSER` naming the platform launcher as the default', () => {
    expect(resolveOpenCommand(url, 'darwin', { BROWSER: 'open' })).toEqual([
      'open',
      [url],
    ])
    expect(resolveOpenCommand(url, 'linux', { BROWSER: 'xdg-open' })).toEqual([
      'xdg-open',
      [url],
    ])
    expect(resolveOpenCommand(url, 'win32', { BROWSER: 'start' })).toEqual([
      'cmd.exe',
      ['/c', 'start', '""', url],
    ])
  })
})

describe('listen', () => {
  const listeners: Listener[] = []

  // `openBrowser` refuses to spawn a launcher without a graphical session.
  beforeEach(() => stubEnvironment(realPlatform, { DISPLAY: ':0' }))

  afterEach(async () => {
    restoreEnvironment()
    isolatedEnvironment.current = undefined
    await Promise.all(listeners.splice(0).map(listener => listener.close()))
  })

  async function start(options: Parameters<typeof listen>[1]) {
    const listener = await listen((_req, res) => res.end('ok'), { showURL: false, ...options })
    listeners.push(listener)
    return listener
  }

  it('should not draw a QR code into output nothing can scan it from', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const originalIsTTY = process.stdout.isTTY
    Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true })

    try {
      const listener = await listen((_req, res) => res.end('ok'), { port: 0, hostname: '127.0.0.1', qr: true })
      listeners.push(listener)
      const printed = log.mock.calls.map(([line]) => String(line)).join('\n')

      expect(printed).toContain('Local:')
      expect(printed).not.toContain('[QR code]')
      expect(printed).not.toMatch(/[\u2580-\u259F]/)
    }
    finally {
      Object.defineProperty(process.stdout, 'isTTY', { value: originalIsTTY, configurable: true })
      log.mockRestore()
    }
  })

  it('should accept connections on both loopback addresses in an isolated environment', async () => {
    isolatedEnvironment.current = 'the container'
    const listener = await start({ port: 0 })
    const request = (host: string) => new Promise<string>((resolve, reject) => {
      const socket = connect({ host, port: listener.address.port }, () => socket.write('GET / HTTP/1.0\r\n\r\n'))
      let response = ''
      socket.setEncoding('utf8')
      socket.on('data', chunk => response += chunk)
      socket.on('end', () => resolve(response))
      socket.on('error', reject)
    })

    const responses = await Promise.all([
      request('127.0.0.1'),
      request('::1'),
    ])

    expect(responses.every(response => response.endsWith('\r\n\r\nok'))).toBe(true)
    expect(listener.url).toBe(`http://localhost:${listener.address.port}/`)
  })

  describe('network warning', () => {
    const NETWORK_WARNING = 'The dev server is reachable from the network without authentication'

    async function warnsFor(hostname: string) {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
      try {
        await start({ port: 0, hostname })
        return warn.mock.calls.some(([message]) => String(message).includes(NETWORK_WARNING))
      }
      finally {
        warn.mockRestore()
      }
    }

    it('should warn when bound to all interfaces', async () => {
      expect(await warnsFor('0.0.0.0')).toBe(true)
    })

    it('should not warn when bound to loopback', async () => {
      expect(await warnsFor('127.0.0.1')).toBe(false)
    })

    // Only Linux binds `127.0.0.0/8` addresses beyond `127.0.0.1` without configuration.
    it.runIf(process.platform === 'linux')('should not warn when bound to another loopback address', async () => {
      expect(await warnsFor('127.0.0.2')).toBe(false)
    })

    it('should say how other devices get in when they have to be approved', async () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {})
      const info = vi.spyOn(logger, 'info').mockImplementation(() => {})
      try {
        await start({ port: 0, hostname: '0.0.0.0', accessControl: true })
        expect(warn.mock.calls.some(([message]) => String(message).includes(NETWORK_WARNING))).toBe(false)
        expect(info.mock.calls.some(([message]) => String(message).includes('Other devices are asked for an access code'))).toBe(true)
      }
      finally {
        warn.mockRestore()
        info.mockRestore()
      }
    })
  })

  it('should reject an invalid port before binding', async () => {
    await expect(start({ port: 'nope' })).rejects.toThrow('Invalid port `nope`; expected an integer between 0 and 65535.')
  })

  it('should fall back to another port by default', async () => {
    const first = await start({ port: 0 })
    const second = await start({ port: first.address.port })

    expect(second.address.port).not.toBe(first.address.port)
  })

  it('should throw for a busy port with `strictPort`', async () => {
    const first = await start({ port: 0 })

    await expect(start({ port: first.address.port, strictPort: true })).rejects.toThrow(`Port ${first.address.port} is already in use (\`--strictPort\` is enabled).`)
  })

  it('should explain an unavailable host', async () => {
    await expect(start({ port: 34567, hostname: '203.0.113.1', strictPort: true })).rejects.toThrow(/is not an address of this machine/)
  })

  it('should open the dev server URL', async () => {
    const listener = await start({ port: 0, open: true })

    expect(spawn.mock.lastCall?.[1]).toContain(listener.url)
  })

  it('should open a path or URL relative to the dev server', async () => {
    const listener = await start({ port: 0, open: true, openURL: '/dashboard' })
    expect(spawn.mock.lastCall?.[1]).toContain(`${listener.url}dashboard`)

    await start({ port: 0, open: true, openURL: 'https://example.com/foo' })
    expect(spawn.mock.lastCall?.[1]).toContain('https://example.com/foo')
  })

  it('should bind a fallback host for an invalid `hostname`', async () => {
    const listener = await start({ port: 0, hostname: 'not a host' })

    expect(listener.url).toBe(`http://localhost:${listener.address.port}/`)
  })

  it('should keep the same port during a handover', async () => {
    const reusePort = await isReusePortSupported()
    const first = await start({ port: 0, reusePort })
    const port = first.address.port

    const takeover = start({ port, reusePort, handover: true })
    if (reusePort) {
      expect((await takeover).address.port).toBe(port)
    }
    else {
      await expect(takeover).rejects.toThrow(/already in use/)
    }
  })

  it('should use the requested port with `strictPort`', async () => {
    const { address } = await start({ port: 0 })
    const port = address.port
    await Promise.all(listeners.splice(0).map(listener => listener.close()))

    const listener = await start({ port, strictPort: true })
    expect(listener.address.port).toBe(port)
  })

  it('should still assign a random port with `strictPort` and port `0`', async () => {
    const listener = await start({ port: 0, strictPort: true })
    expect(listener.address.port).toBeGreaterThan(0)
  })
})

describe('listener.close', () => {
  it('should close the listener while a tunnel is still shutting down', async () => {
    let closeTunnel: (() => void) | undefined
    vi.doMock('../../src/dev/tunnel', () => ({
      startTunnel: async () => ({
        url: 'https://example.test',
        close: () => new Promise<void>((resolve) => {
          closeTunnel = resolve
        }),
      }),
    }))

    const listener = await listen((_req, res) => res.end('ok'), {
      port: 0,
      hostname: '127.0.0.1',
      baseURL: '/dashboard/',
      showURL: false,
      tunnel: true,
    })
    expect(listener.publicURL).toBe('https://example.test/dashboard/')
    expect(listener.getURLs()).toContainEqual({ url: 'https://example.test/dashboard/', type: 'tunnel' })

    const closed = listener.close()

    await vi.waitFor(() => expect(listener.server.listening).toBe(false))
    closeTunnel!()
    await closed
    vi.doUnmock('../../src/dev/tunnel')
  })

  it('should close the tunnel when setup fails after it started', async () => {
    const closeTunnel = vi.fn(() => Promise.resolve())
    vi.doMock('../../src/dev/tunnel', () => ({
      startTunnel: async () => ({ url: 'https://example.test', close: closeTunnel }),
    }))
    vi.doMock('uqr', () => ({
      renderUnicodeCompact: () => {
        throw new Error('qr unavailable')
      },
    }))
    const originalIsTTY = process.stdout.isTTY
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true })

    try {
      await expect(listen((_req, res) => res.end('ok'), {
        port: 0,
        hostname: '127.0.0.1',
        tunnel: true,
        qr: true,
      })).rejects.toThrow('qr unavailable')

      expect(closeTunnel).toHaveBeenCalledTimes(1)
    }
    finally {
      Object.defineProperty(process.stdout, 'isTTY', { value: originalIsTTY, configurable: true })
      vi.doUnmock('../../src/dev/tunnel')
      vi.doUnmock('uqr')
    }
  })

  it('should release the port when setup fails after binding', async () => {
    vi.doMock('../../src/dev/tunnel', () => ({
      startTunnel: async () => {
        throw new Error('tunnel unavailable')
      },
    }))

    const probe = await listen((_req, res) => res.end('ok'), { port: 0, hostname: '127.0.0.1', showURL: false })
    const port = probe.address.port
    await probe.close()

    await expect(listen((_req, res) => res.end('ok'), {
      port,
      hostname: '127.0.0.1',
      showURL: false,
      strictPort: true,
      tunnel: true,
    })).rejects.toThrow('tunnel unavailable')
    vi.doUnmock('../../src/dev/tunnel')

    const listener = await listen((_req, res) => res.end('ok'), {
      port,
      hostname: '127.0.0.1',
      showURL: false,
      strictPort: true,
    })
    expect(listener.address.port).toBe(port)
    await listener.close()
  })

  it('should let an in-flight request finish', async () => {
    let respond: (() => void) | undefined
    const listener = await listen((_req, res) => {
      respond = () => res.end('done')
    }, { port: 0, hostname: '127.0.0.1', showURL: false })

    const response = fetch(listener.url)
    await vi.waitFor(() => expect(respond).toBeDefined())

    const closed = listener.close()
    respond!()

    await expect((await response).text()).resolves.toBe('done')
    await closed
  })

  it('should not wait for idle keep-alive connections', async () => {
    const listener = await listen((_req, res) => res.end('ok'), { port: 0, hostname: '127.0.0.1', showURL: false })

    await fetch(listener.url).then(response => response.text())

    const start = Date.now()
    await listener.close()

    expect(Date.now() - start).toBeLessThan(500)
  })
})

describe('listen over https', () => {
  const certs = fileURLToPath(new URL('../../../../playground/certs/', import.meta.url))
  const https = { cert: `${certs}cert.dummy`, key: `${certs}key.dummy` }
  const ca = readFileSync(https.cert)

  const listeners: Listener[] = []
  const sessions: ClientHttp2Session[] = []

  afterEach(async () => {
    for (const session of sessions.splice(0)) {
      session.destroy()
    }
    await Promise.all(listeners.splice(0).filter(listener => listener.server.listening).map(listener => listener.close()))
  })

  async function start(handler: RequestListener, options: ListenOptions = {}) {
    const listener = await listen(handler, {
      port: 0,
      hostname: '127.0.0.1',
      showURL: false,
      https,
      ...options,
    })
    listeners.push(listener)
    return listener
  }

  function openSession(listener: Listener): Promise<ClientHttp2Session> {
    return new Promise((resolve, reject) => {
      const session = connectHttp2(listener.url, { ca })
      sessions.push(session)
      session.once('connect', () => resolve(session))
      session.once('error', reject)
    })
  }

  function readStream(stream: ClientHttp2Stream): Promise<string> {
    return new Promise((resolve, reject) => {
      let body = ''
      stream.setEncoding('utf8')
      stream.on('data', chunk => body += chunk)
      stream.once('end', () => resolve(body))
      stream.once('error', reject)
    })
  }

  function requestHttp1(listener: Listener, agent: HttpsAgent | false = false): Promise<string> {
    return new Promise((resolve, reject) => {
      const req = requestHttps(listener.url, { ca, agent }, (res) => {
        let body = ''
        res.setEncoding('utf8')
        res.on('data', chunk => body += chunk)
        res.once('end', () => resolve(body))
      })
      req.once('error', reject)
      req.end()
    })
  }

  function negotiateProtocol(listener: Listener): Promise<string | false | null> {
    return new Promise((resolve, reject) => {
      const socket = connectTls({
        host: '127.0.0.1',
        port: listener.address.port,
        ca,
        ALPNProtocols: ['h2', 'http/1.1'],
      }, () => {
        resolve(socket.alpnProtocol)
        socket.destroy()
      })
      socket.once('error', reject)
    })
  }

  it('should serve HTTP/2 and HTTP/1.1 requests', async () => {
    const listener = await start((req, res) => res.end(req.httpVersion))
    const session = await openSession(listener)

    await expect(readStream(session.request({ ':path': '/' }))).resolves.toBe('2.0')
    await expect(requestHttp1(listener)).resolves.toBe('1.1')
  })

  it('should provide `:authority` as `host` without the other pseudo-headers', async () => {
    let received: { method?: string, url?: string, headers: IncomingHttpHeaders } | undefined
    const listener = await start((req, res) => {
      received = { method: req.method, url: req.url, headers: req.headers }
      res.end('ok')
    })
    const session = await openSession(listener)
    const authority = `127.0.0.1:${listener.address.port}`

    const request = async (headers: IncomingHttpHeaders) => {
      received = undefined
      await readStream(session.request({ ':method': 'POST', ':path': '/path?query', ...headers }).end())
      return received
    }

    await expect(request({ 'x-test': 'value' })).resolves.toEqual({
      method: 'POST',
      url: '/path?query',
      headers: { 'host': authority, 'x-test': 'value' },
    })
    await expect(request({ ':authority': authority, 'host': 'other.test' })).resolves.toMatchObject({
      headers: { host: authority },
    })
  })

  it('should serve HTTP/1.1 only when `http2` is disabled', async () => {
    const listener = await start((req, res) => res.end(req.httpVersion), { http2: false })

    await expect(negotiateProtocol(listener)).resolves.not.toBe('h2')
    await expect(requestHttp1(listener)).resolves.toBe('1.1')
    await expect(negotiateProtocol(await start((_req, res) => res.end('ok')))).resolves.toBe('h2')
  })

  it('should let an in-flight HTTP/2 request finish', async () => {
    let respond: (() => void) | undefined
    const listener = await start((_req, res) => {
      respond = () => res.end('done')
    })
    const session = await openSession(listener)

    const body = readStream(session.request({ ':path': '/' }))
    await vi.waitFor(() => expect(respond).toBeDefined())

    const closed = listener.close()
    respond!()

    await expect(body).resolves.toBe('done')
    await closed
  })

  it('should pass HTTP/1.1 upgrade requests to `upgrade` listeners', async () => {
    const listener = await start((_req, res) => res.end('ok'))
    listener.server.on('upgrade', (_req, socket) => {
      socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n')
    })

    const status = new Promise((resolve, reject) => {
      const req = requestHttps(listener.url, {
        ca,
        agent: false,
        headers: { connection: 'Upgrade', upgrade: 'websocket' },
      })
      req.once('upgrade', (res, socket) => {
        socket.destroy()
        resolve(res.statusCode)
      })
      req.once('error', reject)
      req.end()
    })

    await expect(status).resolves.toBe(101)
  })

  it('should not wait for idle keep-alive connections', async () => {
    const listener = await start((_req, res) => res.end('ok'))
    const agent = new HttpsAgent({ keepAlive: true })

    try {
      await requestHttp1(listener, agent)

      const closing = Date.now()
      await listener.close()

      expect(Date.now() - closing).toBeLessThan(500)
    }
    finally {
      agent.destroy()
    }
  })

  it('should not wait for idle HTTP/2 sessions', async () => {
    const listener = await start((_req, res) => res.end('ok'))
    const session = await openSession(listener)
    await readStream(session.request({ ':path': '/' }))

    const closing = Date.now()
    await listener.close()

    expect(Date.now() - closing).toBeLessThan(500)
  })

  it('should end HTTP/2 streams that outlive the drain timeout', async () => {
    const listener = await start((_req, res) => {
      res.write('open')
    })
    const session = await openSession(listener)
    session.on('error', () => {})
    const stream = session.request({ ':path': '/' })
    stream.on('error', () => {})
    const ended = new Promise(resolve => stream.once('close', resolve))
    await new Promise(resolve => stream.once('data', resolve))

    await listener.close()
    await ended

    expect(stream.destroyed).toBe(true)
  })
})

describe('copyURL', () => {
  afterEach(() => {
    restoreEnvironment()
    vi.clearAllMocks()
  })

  it('should skip copying without a display server on linux', async () => {
    stubEnvironment('linux')

    await copyURL('http://localhost:3000/')

    expect(writeText).not.toHaveBeenCalled()
  })

  it('should copy when a display server is available', async () => {
    stubEnvironment('linux', { DISPLAY: ':0' })

    await copyURL('http://localhost:3000/')

    expect(writeText).toHaveBeenCalledWith('http://localhost:3000/')
  })

  it('should copy on platforms that do not need a display server', async () => {
    stubEnvironment('darwin')

    await copyURL('http://localhost:3000/')

    expect(writeText).toHaveBeenCalledWith('http://localhost:3000/')
  })
})

describe('canOpenBrowser', () => {
  afterEach(restoreEnvironment)

  it('should be false only when `openBrowser` has nothing to launch', () => {
    stubEnvironment('linux')
    expect(canOpenBrowser()).toBe(false)
    stubEnvironment('linux', { DISPLAY: ':0' })
    expect(canOpenBrowser()).toBe(true)
    stubEnvironment('linux', { BROWSER: '/home/user/.vscode-server/bin/helpers/browser.sh' })
    expect(canOpenBrowser()).toBe(true)
    stubEnvironment('darwin', { BROWSER: 'none' })
    expect(canOpenBrowser()).toBe(false)
    stubEnvironment('darwin')
    expect(canOpenBrowser()).toBe(true)
  })
})

describe('openBrowser', () => {
  afterEach(() => {
    restoreEnvironment()
    vi.clearAllMocks()
  })

  it('should not spawn a launcher without a display server', () => {
    stubEnvironment('linux')

    openBrowser('http://localhost:3000/')

    expect(spawn).not.toHaveBeenCalled()
  })

  it('should spawn a launcher when a display server is available', () => {
    stubEnvironment('linux', { DISPLAY: ':0' })

    openBrowser('http://localhost:3000/')

    expect(spawn).toHaveBeenCalledWith('xdg-open', ['http://localhost:3000/'], expect.anything())
  })

  it('should spawn `BROWSER` without a display server', () => {
    stubEnvironment('linux', { BROWSER: '/home/user/.vscode-server/bin/helpers/browser.sh' })

    openBrowser('http://localhost:3000/')

    expect(spawn).toHaveBeenCalledWith('/home/user/.vscode-server/bin/helpers/browser.sh', ['http://localhost:3000/'], expect.anything())
  })
})
