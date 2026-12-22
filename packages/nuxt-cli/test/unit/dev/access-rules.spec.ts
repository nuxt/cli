import type { IncomingMessage } from 'node:http'
import type { AccessRequest } from '../../../src/dev/access/trust'

import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { networkInterfaces, tmpdir } from 'node:os'

import { join } from 'pathe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { AccessCodes, CODE_ALPHABET, MAX_CLIENT_FAILURES, MAX_FAILURES, MAX_TRIES, normalizeCode } from '../../../src/dev/access/codes'
import { isAccessDirPath, isSitePath } from '../../../src/dev/access/guard'
import { clientKey, isLoopbackIP, isOwnAddress, isPrivateIP, matchesCIDR, normalizeIP, refuseIPGrant } from '../../../src/dev/access/ip'
import { boxed, describeClient, printable, ringTerminal } from '../../../src/dev/access/notify'
import { resolveAccessControl } from '../../../src/dev/access/options'
import { accessPage } from '../../../src/dev/access/page'
import { readCredentials, stripCredentials, toAccessRequest, TOKEN_HEADER } from '../../../src/dev/access/request'
import { GRANT_TTL_MS, Grants, hashSecret, readGrants, removeGrants, safeEqual, writeGrant } from '../../../src/dev/access/store'
import { ipApprovalApplies, isCrossSiteRequest, isLocalRequest, isNavigationRequest, isPageRequest, parseHostname } from '../../../src/dev/access/trust'

const { afterFailureWrite, afterRead, routeTable } = vi.hoisted(() => ({
  routeTable: { value: undefined as string | undefined },
  afterRead: { run: undefined as ((path: string) => Promise<void>) | undefined },
  afterFailureWrite: { run: undefined as (() => void) | undefined },
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  const appendFileSync = ((...args: Parameters<typeof actual.appendFileSync>) => {
    actual.appendFileSync(...args)
    const run = afterFailureWrite.run
    afterFailureWrite.run = undefined
    run?.()
  }) as typeof actual.appendFileSync
  return {
    ...actual,
    appendFileSync,
    default: { ...actual, appendFileSync },
  }
})

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return {
    ...actual,
    networkInterfaces: () => ({
      ...actual.networkInterfaces(),
      link: [
        {
          address: 'fe80::1234',
          netmask: 'ffff:ffff:ffff:ffff::',
          family: 'IPv6',
          mac: '00:00:00:00:00:00',
          internal: false,
          cidr: 'fe80::1234/64',
          scopeid: 9,
        },
        {
          address: '169.254.1.2',
          netmask: '255.255.0.0',
          family: 'IPv4',
          mac: '00:00:00:00:00:00',
          internal: false,
          cidr: '169.254.1.2/16',
        },
      ],
    }),
  }
})

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const readFile = (async (path: unknown, ...args: unknown[]) => {
    if (path === '/proc/net/route' && routeTable.value !== undefined) {
      return routeTable.value
    }
    const content = await (actual.readFile as (...args: unknown[]) => Promise<unknown>)(path, ...args)
    const run = afterRead.run
    afterRead.run = undefined
    await run?.(String(path))
    return content
  }) as typeof actual.readFile
  return { ...actual, readFile }
})

function accessRequest(options: { peer?: string, host?: string, headers?: Record<string, string>, method?: string, url?: string, upgrade?: boolean } = {}): AccessRequest {
  const headers = options.headers ?? {}
  return {
    peer: 'peer' in options
      ? options.peer
      : '127.0.0.1',
    host: 'host' in options
      ? options.host
      : 'localhost:3000',
    header: name => headers[name],
    method: options.method ?? 'GET',
    url: options.url ?? '/',
    upgrade: !!options.upgrade,
  }
}

/** A non-loopback IPv4 address of this machine, if it has one. */
function ownNetworkAddress(): string | undefined {
  return Object.values(networkInterfaces()).flat().find(info => info && !info.internal && info.family === 'IPv4' && !info.address.startsWith('169.254.'))?.address
}

describe('ip addresses', () => {
  it('should normalise IPv4-mapped, bracketed and zoned addresses', () => {
    expect(normalizeIP('::ffff:127.0.0.1')).toBe('127.0.0.1')
    expect(normalizeIP('::ffff:7f00:1')).toBe('127.0.0.1')
    expect(normalizeIP('[::1]')).toBe('::1')
    expect(normalizeIP('fe80::1%eth0')).toBe('fe80::1')
    expect(normalizeIP('FD00:0:0::5')).toBe('fd00::5')
    expect(normalizeIP('localhost')).toBeUndefined()
    expect(normalizeIP('')).toBeUndefined()
  })

  it('should recognise loopback addresses only', () => {
    expect(isLoopbackIP('127.0.0.1')).toBe(true)
    expect(isLoopbackIP('127.8.9.10')).toBe(true)
    expect(isLoopbackIP('::1')).toBe(true)
    expect(isLoopbackIP('::ffff:127.0.0.1')).toBe(true)
    expect(isLoopbackIP('0:0:0:0:0:0:0:1')).toBe(true)
    expect(isLoopbackIP('128.0.0.1')).toBe(false)
    expect(isLoopbackIP('::2')).toBe(false)
    expect(isLoopbackIP(undefined)).toBe(false)
  })

  it('should count an IPv6 /64 network as one client', () => {
    expect(clientKey('192.168.1.20')).toBe('192.168.1.20')
    expect(clientKey('::ffff:192.168.1.20')).toBe('192.168.1.20')
    expect(clientKey('2001:db8:1:2:a::1')).toBe('2001:db8:1:2::/64')
    expect(clientKey('2001:db8:1:2:b::9')).toBe('2001:db8:1:2::/64')
    expect(clientKey('an unknown address')).toBe('an unknown address')
  })

  it('should match CIDR ranges', () => {
    expect(matchesCIDR('192.168.1.20', '192.168.1.0/24')).toBe(true)
    expect(matchesCIDR('192.168.2.20', '192.168.1.0/24')).toBe(false)
    expect(matchesCIDR('192.168.1.20', '192.168.1.20')).toBe(true)
    expect(matchesCIDR('fd00::5', 'fd00::/8')).toBe(true)
    expect(matchesCIDR('fd00::5', '192.168.0.0/16')).toBe(false)
    expect(matchesCIDR('10.0.0.1', '10.0.0.0/33')).toBe(false)
  })

  it('should tell private networks from public ones', () => {
    expect(isPrivateIP('10.1.2.3')).toBe(true)
    expect(isPrivateIP('172.20.0.1')).toBe(true)
    expect(isPrivateIP('100.100.1.1')).toBe(true)
    expect(isPrivateIP('fd12::1')).toBe(true)
    expect(isPrivateIP('8.8.8.8')).toBe(false)
    expect(isPrivateIP('2001:4860::8888')).toBe(false)
  })

  it('should refuse to approve addresses that many clients share', async () => {
    expect(await refuseIPGrant('127.0.0.1')).toMatch(/proxy and tunnel/)
    expect(await refuseIPGrant('8.8.8.8')).toMatch(/public address/)
    expect(await refuseIPGrant('not an ip')).toMatch(/not an IP address/)
  })

  it('should refuse to approve the default gateway, which a container port shares', async () => {
    routeTable.value = [
      'Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT',
      'eth0\t00000000\t012FD50A\t0003\t0\t0\t0\t00000000\t0\t0\t0',
      'eth0\t002FD50A\t00000000\t0001\t0\t0\t0\t00FFFFFF\t0\t0\t0',
    ].join('\n')
    try {
      expect(await refuseIPGrant('10.213.47.1')).toMatch(/default gateway/)
      expect(await refuseIPGrant('10.213.47.5')).toBeUndefined()
    }
    finally {
      routeTable.value = undefined
    }
  })

  it('should not count a link-local address as its own, since another link can use it too', () => {
    expect(isOwnAddress('fe80::1234')).toBe(false)
    expect(isOwnAddress('fe80::1234%eth1')).toBe(false)
    expect(isOwnAddress('169.254.1.2')).toBe(false)
    expect(isLocalRequest(accessRequest({ peer: 'fe80::1234%eth1' }))).toBe(false)
    expect(isLocalRequest(accessRequest({ peer: '169.254.1.2' }))).toBe(false)
  })

  it('should refuse to approve a link-local address of this machine', async () => {
    expect(await refuseIPGrant('169.254.1.2')).toMatch(/proxy and tunnel/)
    expect(await refuseIPGrant('fe80::1234')).toMatch(/proxy and tunnel/)
    expect(await refuseIPGrant('169.254.9.9')).toBeUndefined()
  })

  it('should count an address of this machine as its own', async () => {
    const address = ownNetworkAddress()
    expect(isOwnAddress('127.0.0.1')).toBe(true)
    expect(isOwnAddress('203.0.113.7')).toBe(false)
    if (address) {
      expect(isOwnAddress(address)).toBe(true)
      expect(await refuseIPGrant(address)).toMatch(/proxy and tunnel/)
    }
  })
})

describe('isLocalRequest', () => {
  it('should trust a loopback peer that names this machine', () => {
    expect(isLocalRequest(accessRequest())).toBe(true)
    expect(isLocalRequest(accessRequest({ host: '127.0.0.1:3000' }))).toBe(true)
    expect(isLocalRequest(accessRequest({ host: '[::1]:3000', peer: '::1' }))).toBe(true)
    expect(isLocalRequest(accessRequest({ host: 'app.localhost' }))).toBe(true)
    expect(isLocalRequest(accessRequest({ host: '0.0.0.0:3000' }))).toBe(true)
    expect(isLocalRequest(accessRequest({ peer: '::ffff:127.0.0.1' }))).toBe(true)
  })

  it('should accept a loopback request without a `Host`, which no browser sends', () => {
    expect(isLocalRequest(accessRequest({ host: undefined }))).toBe(true)
  })

  it('should not trust a peer on another machine, whatever it claims', () => {
    expect(isLocalRequest(accessRequest({ peer: '192.0.2.20' }))).toBe(false)
    expect(isLocalRequest(accessRequest({
      peer: '192.0.2.20',
      headers: { 'x-forwarded-for': '127.0.0.1' },
    }))).toBe(false)
    expect(isLocalRequest(accessRequest({ peer: undefined }))).toBe(false)
  })

  it('should not trust a hostname that could be rebound to this machine', () => {
    expect(isLocalRequest(accessRequest({ host: 'attacker.example:3000' }))).toBe(false)
    expect(isLocalRequest(accessRequest({ host: '' }))).toBe(false)
    expect(isLocalRequest(accessRequest({ host: 'local host' }))).toBe(false)
  })

  it('should trust the hostnames it is told to', () => {
    const options = {
      trustedHosts: ['myapp.test', '.dev.test'],
    }
    expect(isLocalRequest(accessRequest({ host: 'myapp.test:3000' }), options)).toBe(true)
    expect(isLocalRequest(accessRequest({ host: 'a.dev.test' }), options)).toBe(true)
    expect(isLocalRequest(accessRequest({ host: 'dev.test' }), options)).toBe(true)
    expect(isLocalRequest(accessRequest({ host: 'evildev.test' }), options)).toBe(false)
  })

  it.each([
    ['x-forwarded-for', '192.168.1.20'],
    ['x-forwarded-for', '127.0.0.1, 203.0.113.9'],
    ['x-real-ip', '203.0.113.9'],
    ['cf-connecting-ip', '203.0.113.9'],
    ['true-client-ip', '203.0.113.9'],
    ['fly-client-ip', '203.0.113.9'],
    ['x-forwarded-host', 'abc.trycloudflare.com'],
    ['forwarded', 'for=203.0.113.9;host=localhost'],
    ['forwarded', 'for=127.0.0.1;host=abc.ngrok.app'],
    ['forwarded', 'host=localhost'],
    ['forwarded', 'for=127.0.0.1, for=203.0.113.9'],
  ])('should downgrade a loopback peer forwarding `%s: %s`', (name, value) => {
    expect(isLocalRequest(accessRequest({
      headers: { [name]: value },
    }))).toBe(false)
  })

  it.each([
    ['x-forwarded-for', '127.0.0.1'],
    ['x-forwarded-for', '::1, 127.0.0.1:52345'],
    ['x-real-ip', '[::1]:1234'],
    ['x-forwarded-host', 'localhost:3000'],
    ['forwarded', 'for="[::1]:1234";host=localhost:3000'],
    ['forwarded', 'for=127.0.0.1;proto=http'],
  ])('should stay local when `%s: %s` only names this machine', (name, value) => {
    expect(isLocalRequest(accessRequest({
      headers: { [name]: value },
    }))).toBe(true)
  })

  it('should not trust a WebSocket opened by a page of another host', () => {
    expect(isLocalRequest(accessRequest({
      upgrade: true,
      headers: { origin: 'https://attacker.example' },
    }))).toBe(false)
    expect(isLocalRequest(accessRequest({
      upgrade: true,
      headers: { origin: 'http://localhost:3000' },
    }))).toBe(true)
    expect(isLocalRequest(accessRequest({ upgrade: true }))).toBe(true)
  })

  it('should trust a peer connecting from an address of this machine to that address', () => {
    const address = ownNetworkAddress()
    if (!address) {
      return
    }
    expect(isLocalRequest(accessRequest({ peer: address, host: `${address}:3000` }))).toBe(true)
    expect(isLocalRequest(accessRequest({ peer: address, host: 'attacker.example' }))).toBe(false)
  })
})

describe('isCrossSiteRequest', () => {
  it('should flag requests a page of another site sent', () => {
    expect(isCrossSiteRequest(accessRequest({
      headers: { 'sec-fetch-site': 'cross-site' },
    }))).toBe(true)
    expect(isCrossSiteRequest(accessRequest({
      headers: { origin: 'https://attacker.example' },
    }))).toBe(true)
    expect(isCrossSiteRequest(accessRequest({
      headers: { origin: 'null' },
    }))).toBe(true)
  })

  it('should not flag same-site requests, nor pages on other ports of this machine', () => {
    expect(isCrossSiteRequest(accessRequest())).toBe(false)
    expect(isCrossSiteRequest(accessRequest({
      headers: { 'sec-fetch-site': 'same-origin' },
    }))).toBe(false)
    expect(isCrossSiteRequest(accessRequest({
      headers: { origin: 'http://localhost:5173' },
    }))).toBe(false)
    expect(isCrossSiteRequest(accessRequest({
      host: '127.0.0.1:3000',
      headers: { origin: 'http://localhost:5173' },
    }))).toBe(false)
    expect(isCrossSiteRequest(accessRequest({
      host: '192.168.1.10:3000',
      headers: { origin: 'http://192.168.1.10:3000' },
    }))).toBe(false)
  })

  it('should count trusted hosts as the same site as this machine', () => {
    expect(isCrossSiteRequest(accessRequest({
      headers: { origin: 'http://myapp.test:3000' },
    }), {
      trustedHosts: ['myapp.test'],
    })).toBe(false)
    expect(isCrossSiteRequest(accessRequest({
      host: 'myapp.test',
      headers: { origin: 'http://localhost:3000' },
    }), {
      trustedHosts: ['myapp.test'],
    })).toBe(false)
  })

  it('should let trusted origins through', () => {
    const isTrustedOrigin = (origin: string) => origin === 'capacitor://localhost'
    expect(isCrossSiteRequest(accessRequest({
      headers: { 'origin': 'capacitor://localhost', 'sec-fetch-site': 'cross-site' },
    }), { isTrustedOrigin })).toBe(false)
  })

  it('should tell navigations from other requests', () => {
    expect(isNavigationRequest(accessRequest({
      headers: { 'sec-fetch-mode': 'navigate' },
    }))).toBe(true)
    expect(isNavigationRequest(accessRequest({
      headers: { 'sec-fetch-mode': 'cors' },
    }))).toBe(false)
    expect(isNavigationRequest(accessRequest({
      upgrade: true,
      headers: { 'sec-fetch-mode': 'navigate' },
    }))).toBe(false)
  })

  it('should tell pages from other requests', () => {
    expect(isPageRequest(accessRequest({
      headers: { accept: 'text/html,*/*' },
    }))).toBe(true)
    expect(isPageRequest(accessRequest({
      headers: { 'accept': 'text/html', 'sec-fetch-mode': 'cors' },
    }))).toBe(false)
    expect(isPageRequest(accessRequest({
      headers: { accept: '*/*' },
    }))).toBe(false)
    expect(isPageRequest(accessRequest({
      method: 'POST',
      headers: { accept: 'text/html' },
    }))).toBe(false)
  })
})

describe('ipApprovalApplies', () => {
  it('should apply to requests for an IP address from no other page', () => {
    expect(ipApprovalApplies(accessRequest({ host: '192.168.1.10:3000' }))).toBe(true)
    expect(ipApprovalApplies(accessRequest({
      host: '192.168.1.10:3000',
      headers: { origin: 'http://192.168.1.10:3000' },
    }))).toBe(true)
  })

  it('should not apply to a rebinding hostname or a page of another host', () => {
    expect(ipApprovalApplies(accessRequest({ host: 'attacker.example:3000' }))).toBe(false)
    expect(ipApprovalApplies(accessRequest({
      host: '192.168.1.10:3000',
      headers: { origin: 'https://attacker.example' },
    }))).toBe(false)
  })

  it('should apply to trusted hosts and `localhost` names, which a website cannot rebind', () => {
    expect(ipApprovalApplies(accessRequest({ host: 'myapp.test' }), {
      trustedHosts: ['myapp.test'],
    })).toBe(true)
    expect(ipApprovalApplies(accessRequest({ host: 'localhost:3000' }))).toBe(true)
    expect(ipApprovalApplies(accessRequest({ host: 'app.localhost:3000' }))).toBe(true)
  })
})

describe('parseHostname', () => {
  it('should parse hosts and refuse anything else', () => {
    expect(parseHostname('Example.COM.:3000')).toBe('example.com')
    expect(parseHostname('[::1]:3000')).toBe('::1')
    expect(parseHostname('[::ffff:127.0.0.1]')).toBe('127.0.0.1')
    expect(parseHostname('evil.com/path')).toBeUndefined()
    expect(parseHostname('a b')).toBeUndefined()
    expect(parseHostname('<script>')).toBeUndefined()
  })
})

describe('isSitePath', () => {
  it.each([
    '/',
    '/about?x=1',
    '/a/b#c',
    '/%2F%2Fevil.example',
  ])('should accept `%s`', (path) => {
    expect(isSitePath(path)).toBe(true)
  })

  it.each([
    '',
    '//evil.example',
    '/\\evil.example',
    'https://evil.example/',
    'javascript:alert(1)',
    '/\r\nSet-Cookie: a=b',
    '/a b',
    '/caf\u00E9',
    `/${'a'.repeat(2048)}`,
  ])('should refuse `%s`', (path) => {
    expect(isSitePath(path)).toBe(false)
  })
})

describe('isAccessDirPath', () => {
  it.each([
    '/@fs/project/node_modules/.cache/nuxt/dev-access/session-abc.json',
    '/_nuxt/@fs/project/node_modules/.cache/nuxt/dev-access/',
    '/node_modules/.cache/nuxt/dev-access',
    '/node_modules/.cache/nuxt/DEV-ACCESS/x',
    '/node_modules/.cache//nuxt/dev-access/x',
    '/node_modules\\.cache\\nuxt\\dev-access\\x',
    '/node_modules/.cache/nuxt/x/../dev-access/x',
    '/node_modules/.cache/nuxt/%2e/dev-access/x',
    '/node_modules/%2Ecache/nuxt/dev%2Daccess/x',
    '/node_modules/%252Ecache/nuxt/dev%252Daccess/x',
    '/node_modules/.cache/nuxt/dev-access/%ZZ',
  ])('should catch `%s`', (path) => {
    expect(isAccessDirPath(path)).toBe(true)
  })

  it.each([
    '/',
    '/_nuxt/app.js',
    '/node_modules/.cache/nuxt/dev-server.json',
    '/?file=dev-access',
  ])('should leave `%s` alone', (path) => {
    expect(isAccessDirPath(path)).toBe(false)
  })
})

describe('resolveAccessControl', () => {
  it('should be on by default', () => {
    const resolved = resolveAccessControl({ env: {} })
    expect(resolved).toMatchObject({
      enabled: true,
      blockCrossSite: true,
      trustLocal: true,
      notify: true,
      baseURL: '/',
    })
  })

  it.each([
    [
      '`accessControl: false`',
      { option: false },
    ],
    [
      '`NUXT_DEV_ACCESS_CONTROL=false`',
      {
        env: { NUXT_DEV_ACCESS_CONTROL: 'false' },
      },
    ],
  ])('should still refuse cross-site requests with %s', (_, input) => {
    expect(resolveAccessControl({ env: {}, ...input })).toMatchObject({ enabled: false, blockCrossSite: true })
  })

  it.each([
    [
      '`--public`',
      { public: true },
    ],
    [
      'StackBlitz',
      { provider: 'stackblitz' },
    ],
    [
      'CodeSandbox',
      { provider: 'codesandbox' },
    ],
  ])('should let every request through with %s', (_, input) => {
    expect(resolveAccessControl({ env: {}, ...input })).toMatchObject({ enabled: false, blockCrossSite: false })
  })

  it.each([
    [
      '`accessControl: false`',
      { option: false },
    ],
    [
      '`--public`',
      { public: true },
    ],
    [
      '`NUXT_DEV_ACCESS_CONTROL=false`',
      {
        env: { NUXT_DEV_ACCESS_CONTROL: 'false' },
      },
    ],
    [
      '`NUXT_DEV_ACCESS_CONTROL=0`',
      {
        env: { NUXT_DEV_ACCESS_CONTROL: '0' },
      },
    ],
    [
      'StackBlitz',
      { provider: 'stackblitz' },
    ],
    [
      'CodeSandbox',
      { provider: 'codesandbox' },
    ],
  ])('should be off with %s', (_, input) => {
    expect(resolveAccessControl({ env: {}, ...input }).enabled).toBe(false)
  })

  it('should be on with `NUXT_DEV_ACCESS_CONTROL=true` whatever else says', () => {
    expect(resolveAccessControl({
      env: { NUXT_DEV_ACCESS_CONTROL: 'true' },
      public: true,
      option: false,
      provider: 'stackblitz',
    })).toMatchObject({ enabled: true, blockCrossSite: true })
  })

  it('should read the options of `devServer.accessControl`', () => {
    const authorize = () => true
    const resolved = resolveAccessControl({
      env: {},
      option: {
        trustedHosts: ['MyApp.test', 3],
        trustedIPs: ['10.0.0.0/8'],
        trustLocal: false,
        notify: false,
        authorize,
      },
      localHosts: ['dev.test', 'not a host'],
      baseURL: '/app/',
    })
    expect(resolved).toMatchObject({
      enabled: true,
      trustedHosts: ['myapp.test', 'dev.test'],
      trustedIPs: ['10.0.0.0/8'],
      trustLocal: false,
      notify: false,
      authorize,
      baseURL: '/app/',
    })
  })

  it('should follow origins added to `devServer.cors` after it was resolved', () => {
    const cors = {
      origin: ['https://cms.example'],
    }
    const { isTrustedOrigin } = resolveAccessControl({ env: {}, cors })
    cors.origin = [...cors.origin, 'http://192.168.1.10:3000']
    expect(isTrustedOrigin!('http://192.168.1.10:3000')).toBe(true)
  })

  it('should match a global or sticky `RegExp` origin every time', () => {
    const pattern = /^https:\/\/cms\.example$/g
    const { isTrustedOrigin } = resolveAccessControl({
      env: {},
      cors: {
        origin: [pattern, /^https:\/\/sticky\.example$/y],
      },
    })
    for (let i = 0; i < 3; i++) {
      expect(isTrustedOrigin!('https://cms.example')).toBe(true)
      expect(isTrustedOrigin!('https://sticky.example')).toBe(true)
    }
    expect(pattern.lastIndex).toBe(0)
  })

  it('should trust the origins of `devServer.cors` and `trustedOrigins`', () => {
    const { isTrustedOrigin } = resolveAccessControl({
      env: {},
      option: {
        trustedOrigins: ['capacitor://localhost/'],
      },
      cors: {
        origin: [
          'https://cms.example',
          /^https:\/\/preview-\d+\.example$/,
          (origin: string) => origin === 'https://fn.example',
          () => { throw new Error('nope') },
        ],
      },
    })
    expect(isTrustedOrigin!('capacitor://localhost')).toBe(true)
    expect(isTrustedOrigin!('https://cms.example')).toBe(true)
    expect(isTrustedOrigin!('https://preview-12.example')).toBe(true)
    expect(isTrustedOrigin!('https://fn.example')).toBe(true)
    expect(isTrustedOrigin!('https://attacker.example')).toBe(false)
    expect(resolveAccessControl({
      env: {},
      cors: { origin: '*' },
    }).isTrustedOrigin!('https://attacker.example')).toBe(true)
    expect(resolveAccessControl({
      env: {},
      cors: { origin: 'null' },
    }).isTrustedOrigin!('null')).toBe(false)
  })
})

describe('access codes', () => {
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'nuxt-access-codes-'))
  })

  afterEach(async () => {
    vi.useRealTimers()
    await rm(dir, { recursive: true, force: true })
  })

  it('should make codes from an alphabet without look-alikes', () => {
    const codes = new AccessCodes()
    for (let i = 0; i < 3; i++) {
      const created = codes.create(`192.168.1.${i}`, 'test')!
      expect(created.request.code).toMatch(new RegExp(`^[${CODE_ALPHABET}]{4}$`))
      expect(created.secret).toHaveLength(43)
    }
    expect(CODE_ALPHABET).not.toMatch(/[01ILO]/)
  })

  it('should accept the code once, only along with its secret', () => {
    const codes = new AccessCodes()
    const first = codes.create('192.168.1.20', 'Safari, iPhone')!
    const second = codes.create('192.168.1.20', 'Safari, iPhone')!

    expect(codes.verify(second.secret, first.request.code).status).not.toBe('approved')
    expect(codes.verify(first.secret, ` ${first.request.code.toLowerCase().slice(0, 2)}-${first.request.code.slice(2)} `)).toMatchObject({ status: 'approved' })
    expect(codes.verify(first.secret, first.request.code)).toEqual({ status: 'unknown' })
  })

  it('should end a request after its tries', () => {
    const codes = new AccessCodes()
    const { secret, request } = codes.create('192.168.1.20', 'test')!
    const wrong = request.code === 'AAAA'
      ? 'BBBB'
      : 'AAAA'
    for (let i = 1; i < MAX_TRIES; i++) {
      expect(codes.verify(secret, wrong)).toMatchObject({ status: 'wrong', remaining: MAX_TRIES - i })
    }
    expect(codes.verify(secret, wrong)).toMatchObject({ status: 'wrong', remaining: 0 })
    expect(codes.verify(secret, request.code)).toEqual({ status: 'unknown' })
  })

  it('should end a request after five minutes', () => {
    vi.useFakeTimers()
    const codes = new AccessCodes()
    const { secret, request } = codes.create('192.168.1.20', 'test')!
    vi.advanceTimersByTime(5 * 60_000)
    expect(codes.verify(secret, request.code)).toEqual({ status: 'unknown' })
  })

  it('should limit pending requests per address and overall', () => {
    const codes = new AccessCodes()
    expect(codes.create('192.168.1.20', 'a')).toBeDefined()
    expect(codes.create('192.168.1.20', 'a')).toBeDefined()
    expect(codes.create('192.168.1.20', 'a')).toBeDefined()
    expect(codes.create('192.168.1.20', 'a')).toBeUndefined()
    for (let i = 0; i < 17; i++) {
      expect(codes.create(`10.0.0.${i}`, 'a')).toBeDefined()
    }
    expect(codes.create('10.0.1.1', 'a')).toBeUndefined()
  })

  it('should limit pending requests per IPv6 network', () => {
    const codes = new AccessCodes()
    expect(codes.create('fd00::1', 'a')).toBeDefined()
    expect(codes.create('fd00::2', 'a')).toBeDefined()
    expect(codes.create('fd00::3', 'a')).toBeDefined()
    expect(codes.create('fd00::4', 'a')).toBeUndefined()
  })

  it('should count the wrong codes of another process serving at the same time', () => {
    const failuresDir = join(dir, 'failures')
    const outgoing = new AccessCodes({ failuresDir })
    const incoming = new AccessCodes({ failuresDir })
    const wrong = (request: { code: string }) => request.code === 'AAAA'
      ? 'BBBB'
      : 'AAAA'
    const first = outgoing.create('192.168.1.20', 'a')!
    const second = incoming.create('192.168.1.20', 'a')!
    for (let i = 0; i < MAX_TRIES; i++) {
      outgoing.verify(first.secret, wrong(first.request))
    }
    for (let i = 0; i < MAX_CLIENT_FAILURES - MAX_TRIES; i++) {
      incoming.verify(second.secret, wrong(second.request))
    }

    expect(incoming.pausedUntil('192.168.1.20')).toBeGreaterThan(Date.now())
    expect(outgoing.create('192.168.1.20', 'a')).toBeUndefined()
    expect(new AccessCodes({ failuresDir }).pausedUntil('192.168.1.20')).toBeGreaterThan(Date.now())
  })

  it('should keep the wrong codes two processes record at the same time', () => {
    const failuresDir = join(dir, 'failures')
    const wrong = (request: { code: string }) => request.code === 'AAAA'
      ? 'BBBB'
      : 'AAAA'
    const earlier = new AccessCodes({ failuresDir })
    for (const tries of [MAX_TRIES, MAX_CLIENT_FAILURES - MAX_TRIES - 2]) {
      const created = earlier.create('192.168.1.20', 'a')!
      for (let i = 0; i < tries; i++) {
        earlier.verify(created.secret, wrong(created.request))
      }
    }
    const outgoing = new AccessCodes({ failuresDir })
    const incoming = new AccessCodes({ failuresDir })
    const first = outgoing.create('192.168.1.20', 'a')!
    const second = incoming.create('192.168.1.20', 'a')!
    afterFailureWrite.run = () => void outgoing.verify(first.secret, wrong(first.request))

    incoming.verify(second.secret, wrong(second.request))

    expect(new AccessCodes({ failuresDir }).pausedUntil('192.168.1.20')).toBeGreaterThan(Date.now())
  })

  it('should remove the wrong codes of hours long past', async () => {
    const failuresDir = join(dir, 'failures')
    const old = Math.floor(Date.now() / (60 * 60_000)) - 2
    await mkdir(failuresDir, { recursive: true })
    await writeFile(join(failuresDir, `${old}.jsonl`), `${JSON.stringify({ id: 'x', time: old * 60 * 60_000, client: '192.168.1.20' })}\n`)

    void new AccessCodes({ failuresDir })

    expect(await readdir(failuresDir)).toEqual([])
  })

  it('should keep the wrong codes recorded after one that was cut short', async () => {
    const failuresDir = join(dir, 'failures')
    await mkdir(failuresDir, { recursive: true })
    await writeFile(join(failuresDir, `${Math.floor(Date.now() / (60 * 60_000))}.jsonl`), '{"id":"cut')
    const codes = new AccessCodes({ failuresDir })
    const wrong = (request: { code: string }) => request.code === 'AAAA'
      ? 'BBBB'
      : 'AAAA'
    for (let round = 0; round < MAX_CLIENT_FAILURES / MAX_TRIES; round++) {
      const created = codes.create('192.168.1.20', 'a')!
      for (let i = 0; i < MAX_TRIES; i++) {
        codes.verify(created.secret, wrong(created.request))
      }
    }

    expect(new AccessCodes({ failuresDir }).pausedUntil('192.168.1.20')).toBeGreaterThan(Date.now())
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('should keep counting when the wrong codes of hours long past cannot be removed', async () => {
    const failuresDir = join(dir, 'failures')
    const hour = Math.floor(Date.now() / (60 * 60_000))
    await mkdir(failuresDir, { recursive: true })
    await writeFile(join(failuresDir, `${hour - 2}.jsonl`), '')
    await writeFile(join(failuresDir, `${hour}.jsonl`), Array.from({ length: MAX_CLIENT_FAILURES }, (_, i) => JSON.stringify({
      id: String(i),
      time: Date.now() - 1000,
      client: '192.168.1.20',
    })).join('\n'))
    await chmod(failuresDir, 0o555)
    try {
      expect(new AccessCodes({ failuresDir }).pausedUntil('192.168.1.20')).toBeGreaterThan(Date.now())
    }
    finally {
      await chmod(failuresDir, 0o755)
    }
  })

  it('should end a request once its client is paused, whatever tries it has left', () => {
    const codes = new AccessCodes()
    const wrong = (request: { code: string }) => request.code === 'AAAA'
      ? 'BBBB'
      : 'AAAA'
    for (let i = 0; i < 2; i++) {
      const created = codes.create('192.168.1.20', 'a')!
      for (let tries = 0; tries < (i === 0
        ? MAX_TRIES
        : MAX_CLIENT_FAILURES - MAX_TRIES - 1); tries++) {
        codes.verify(created.secret, wrong(created.request))
      }
    }
    const last = codes.create('192.168.1.21', 'a')!
    const late = codes.create('192.168.1.20', 'a')
    expect(late).toBeDefined()

    expect(codes.verify(late!.secret, wrong(late!.request))).toMatchObject({ status: 'wrong', paused: true, remaining: 0 })
    expect(codes.verify(late!.secret, late!.request.code)).toEqual({ status: 'unknown' })
    expect(codes.verify(last.secret, last.request.code)).toMatchObject({ status: 'approved' })
  })

  it('should pause every code after too many wrong ones, across restarts', () => {
    const failuresDir = join(dir, 'failures')
    let codes = new AccessCodes({ failuresDir })
    let paused = false
    for (let i = 0; i < MAX_FAILURES; i++) {
      if (i % 15 === 0) {
        codes = new AccessCodes({ failuresDir })
      }
      const created = codes.create(`10.0.${i}.1`, 'a')!
      const result = codes.verify(created.secret, created.request.code === 'AAAA'
        ? 'BBBB'
        : 'AAAA')
      paused ||= result.status === 'wrong' && result.paused
    }
    expect(paused).toBe(true)
    expect(codes.pausedUntil()).toBeGreaterThan(Date.now())
    expect(codes.create('10.9.9.9', 'a')).toBeUndefined()
    expect(new AccessCodes({ failuresDir }).pausedUntil()).toBeGreaterThan(Date.now())
  })

  it('should not let a paused request be verified', () => {
    const failuresDir = join(dir, 'failures')
    const codes = new AccessCodes({ failuresDir })
    const pending = codes.create('192.168.1.50', 'a')!
    for (let i = 0; i < MAX_FAILURES / MAX_TRIES; i++) {
      const created = codes.create(`10.0.${i}.1`, 'a')!
      for (let tries = 0; tries < MAX_TRIES; tries++) {
        codes.verify(created.secret, created.request.code === 'AAAA'
          ? 'BBBB'
          : 'AAAA')
      }
    }
    expect(codes.verify(pending.secret, pending.request.code)).toMatchObject({ status: 'paused' })
  })

  it('should pause the codes of a client that typed too many wrong ones, and only that client', () => {
    const failuresDir = join(dir, 'failures')
    const codes = new AccessCodes({ failuresDir })
    const wrong = (request: { code: string }) => request.code === 'AAAA'
      ? 'BBBB'
      : 'AAAA'
    const addresses = ['fd00::1', 'fd00::2']
    const pending = codes.create('fd00::3', 'a')!
    for (let i = 0; i < MAX_CLIENT_FAILURES / MAX_TRIES; i++) {
      const created = codes.create(addresses[i % 2]!, 'a')!
      for (let tries = 0; tries < MAX_TRIES; tries++) {
        codes.verify(created.secret, wrong(created.request))
      }
    }

    expect(codes.create('fd00::4', 'a')).toBeUndefined()
    expect(codes.verify(pending.secret, pending.request.code)).toMatchObject({ status: 'paused' })
    expect(new AccessCodes({ failuresDir }).create('fd00::5', 'a')).toBeUndefined()
    expect(codes.pausedUntil()).toBeUndefined()
    const other = codes.create('fd01::1', 'a')!
    expect(codes.verify(other.secret, other.request.code)).toMatchObject({ status: 'approved' })
    const lan = codes.create('192.168.1.20', 'a')!
    expect(codes.verify(lan.secret, lan.request.code)).toMatchObject({ status: 'approved' })
  })

  it('should normalise what was typed', () => {
    expect(normalizeCode(' ab-c d ')).toBe('ABCD')
  })
})

describe('grants', () => {
  let dir: string
  const opened: Grants[] = []

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'nuxt-access-grants-'))
  })

  afterEach(async () => {
    for (const grants of opened.splice(0)) {
      grants.close()
    }
    await rm(dir, { recursive: true, force: true })
  })

  function open(): Grants {
    const grants = new Grants(dir)
    opened.push(grants)
    return grants
  }

  it('should store hashes rather than secrets', async () => {
    const grants = open()
    const session = await grants.add('session')
    await grants.add('ip', '192.168.1.20')

    const files = await readdir(dir)
    expect(files).toContain(`session-${hashSecret(session)}.json`)
    expect(files).toContain(`ip-${hashSecret('192.168.1.20')}.json`)
    for (const file of files) {
      expect(await readFile(join(dir, file), 'utf8')).not.toContain(session)
    }
    expect(await grants.find('session', session)).toMatchObject({ kind: 'session' })
    expect(await grants.find('session', 'guess')).toBeUndefined()
  })

  it('should find a grant another process wrote', async () => {
    const grants = open()
    await grants.ready
    await writeGrant(dir, {
      kind: 'token',
      hash: hashSecret('secret-token'),
      expires: Date.now() + 60_000,
    })

    expect(await grants.find('token', 'secret-token')).toMatchObject({ kind: 'token' })
  })

  it('should ignore expired, malformed and tampered grants', async () => {
    await writeGrant(dir, {
      kind: 'token',
      hash: hashSecret('old'),
      expires: Date.now() - 1,
    })
    await writeFile(join(dir, `token-${hashSecret('broken')}.json`), '{')
    await writeFile(join(dir, `ip-${hashSecret('192.168.1.20')}.json`), JSON.stringify({ expires: Date.now() + 60_000, ip: '192.168.1.21' }))
    const grants = open()

    expect(await grants.find('token', 'old')).toBeUndefined()
    expect(await grants.find('token', 'broken')).toBeUndefined()
    expect(await grants.find('ip', '192.168.1.20')).toBeUndefined()
    expect(await readGrants(dir)).toEqual([])
    expect(await readdir(dir)).toEqual([])
  })

  it('should keep a grant renewed while an expired one was being read', async () => {
    await writeGrant(dir, {
      kind: 'ip',
      hash: hashSecret('192.168.1.20'),
      expires: Date.now() - 1,
      ip: '192.168.1.20',
    })
    afterRead.run = () => writeGrant(dir, {
      kind: 'ip',
      hash: hashSecret('192.168.1.20'),
      expires: Date.now() + 60_000,
      ip: '192.168.1.20',
    })

    await readGrants(dir)

    expect(await readGrants(dir)).toEqual([
      expect.objectContaining({ kind: 'ip', ip: '192.168.1.20' }),
    ])
  })

  it('should close the connections of a revoked grant, and only those', async () => {
    const grants = open()
    const kept = await grants.add('session')
    const revoked = await grants.add('session')
    const closeKept = vi.fn()
    const closeRevoked = vi.fn()
    grants.track((await grants.find('session', kept))!, closeKept)
    const untracked = vi.fn()
    const untrack = grants.track((await grants.find('session', revoked))!, untracked)
    untrack()
    grants.track((await grants.find('session', revoked))!, closeRevoked)

    await removeGrants(dir, grant => grant.hash === hashSecret(revoked))
    await grants.sync()

    expect(closeRevoked).toHaveBeenCalledOnce()
    expect(untracked).not.toHaveBeenCalled()
    expect(closeKept).not.toHaveBeenCalled()
    expect(await grants.find('session', revoked)).toBeUndefined()
    expect(await grants.find('session', kept)).toBeDefined()
  })

  it('should close the connections of a grant revoked and given again before the next read', async () => {
    const grants = open()
    await grants.add('ip', '192.168.1.20')
    const close = vi.fn()
    grants.track((await grants.find('ip', '192.168.1.20'))!, close)

    await removeGrants(dir)
    await writeGrant(dir, {
      kind: 'ip',
      hash: hashSecret('192.168.1.20'),
      expires: Date.now() + GRANT_TTL_MS + 60_000,
      ip: '192.168.1.20',
    })
    await grants.sync()

    expect(close).toHaveBeenCalledOnce()
    expect(await grants.find('ip', '192.168.1.20')).toBeDefined()
  })

  it('should keep the connections of a grant renewed while the directory was read', async () => {
    await writeGrant(dir, {
      kind: 'ip',
      hash: hashSecret('192.168.1.20'),
      expires: Date.now() + 60_000,
      ip: '192.168.1.20',
    })
    const grants = open()
    await grants.ready
    const close = vi.fn()
    afterRead.run = async () => {
      await grants.add('ip', '192.168.1.20')
      grants.track((await grants.find('ip', '192.168.1.20'))!, close)
    }

    await grants.sync()
    await grants.sync()

    expect(close).not.toHaveBeenCalled()
  })

  it('should keep a grant written while the directory was read', async () => {
    const grants = open()
    await grants.ready
    const close = vi.fn()
    const sync = grants.sync()
    const session = await grants.add('session')
    grants.track((await grants.find('session', session))!, close)
    await sync
    await grants.sync()

    expect(close).not.toHaveBeenCalled()
  })

  it('should compare secrets in constant time whatever their lengths', () => {
    expect(safeEqual('abcd', 'abcd')).toBe(true)
    expect(safeEqual('abcd', 'abcde')).toBe(false)
  })
})

describe('credentials', () => {
  function nodeRequest(headers: Record<string, string>, rawHeaders: string[]): IncomingMessage {
    return {
      headers,
      rawHeaders,
      url: '/',
      method: 'GET',
      socket: { remoteAddress: '127.0.0.1' },
    } as unknown as IncomingMessage
  }

  it('should read and strip the session cookie and the token before the app sees them', () => {
    const req = nodeRequest(
      { cookie: 'a=1; dev_access_x=s1; b=2; dev_access_x=s2', [TOKEN_HEADER]: 't1', host: 'localhost' },
      [
        'Host',
        'localhost',
        'Cookie',
        'a=1; dev_access_x=s1; b=2; dev_access_x=s2',
        'X-Nuxt-Dev-Token',
        't1',
      ],
    )
    expect(readCredentials(toAccessRequest(req), 'dev_access_x')).toEqual({
      sessions: ['s1', 's2'],
      token: 't1',
    })

    stripCredentials(req, 'dev_access_x')

    expect(req.headers).toEqual({ cookie: 'a=1; b=2', host: 'localhost' })
    expect(req.rawHeaders).toEqual([
      'Host',
      'localhost',
      'Cookie',
      'a=1; b=2',
    ])
  })

  it('should drop the cookie header when nothing else is in it', () => {
    const req = nodeRequest({ cookie: 'dev_access_x=s1' }, ['cookie', 'dev_access_x=s1'])
    stripCredentials(req, 'dev_access_x')
    expect(req.headers.cookie).toBeUndefined()
    expect(req.rawHeaders).toEqual([])
  })

  it('should leave other cookies alone', () => {
    const req = nodeRequest({ cookie: 'dev_access_xy=1; other=dev_access_x' }, ['cookie', 'dev_access_xy=1; other=dev_access_x'])
    stripCredentials(req, 'dev_access_x')
    expect(req.headers.cookie).toBe('dev_access_xy=1; other=dev_access_x')
  })
})

describe('access page', () => {
  it('should escape everything it is given', () => {
    const page = accessPage({
      action: '/__dev_access',
      status: 200,
      step: 'verify',
      returnTo: '/"><script>alert(1)</script>',
      secret: '"><img src=x onerror=alert(1)>',
      ip: '<b>',
      message: '<script>',
    })
    expect(page.body!.match(/<script\b[^>]*>/gi)).toEqual(['<script>'])
    expect(page.body).not.toMatch(/<img|<b>/i)
    expect(page.body).toContain('&#34;&#62;&#60;script&#62;')
  })

  it('should run no script but its own and name no framework', () => {
    const page = accessPage({ action: '/__dev_access', status: 403 })
    expect(page.headers['content-security-policy']).toMatch(/default-src 'none'/)
    expect(page.headers['content-security-policy']).not.toMatch(/unsafe-inline|unsafe-eval/)
    expect(page.headers['x-frame-options']).toBe('DENY')
    expect(page.headers['cache-control']).toBe('no-store')
    for (const step of ['request', 'verify', 'done'] as const) {
      const { body } = accessPage({
        action: '/__dev_access',
        status: 200,
        step,
        secret: 's',
        message: 'Message.',
      })
      expect(body!.match(/<script\b[^>]*>/gi) ?? [], step).toHaveLength(step === 'verify'
        ? 1
        : 0)
      expect(body, step).not.toMatch(/nuxt|nitro|vite|vue/i)
    }
  })

  it('should offer the address option before the code, and report a status after the form', () => {
    const { body } = accessPage({
      action: '/__dev_access',
      status: 403,
      step: 'verify',
      secret: 's',
      ip: '192.168.1.20',
      message: 'Wrong code. 4 tries left.',
    })
    expect(body!.indexOf('id="ip"')).toBeLessThan(body!.indexOf('id="code"'))
    expect(body!.indexOf('</form>')).toBeLessThan(body!.indexOf('id="status"'))
  })

  it('should only use what its content security policy allows', () => {
    const page = accessPage({
      action: '/__dev_access',
      status: 403,
      step: 'verify',
      secret: 's',
      ip: '192.168.1.20',
      message: 'Wrong code. 4 tries left.',
    })
    const styles = [
      ...page.body!.matchAll(/<style>([^<]*)<\/style>/g),
    ]
    const script = page.body!.slice(page.body!.indexOf('<script>') + '<script>'.length, page.body!.indexOf('</script>'))
    expect(styles).toHaveLength(1)
    expect(page.body!.match(/<script\b[^>]*>/gi)).toEqual(['<script>'])
    expect(page.headers['content-security-policy']).toBe([
      `default-src 'none'`,
      `style-src 'sha256-${createHash('sha256').update(styles[0]![1]!).digest('base64')}'`,
      `script-src 'sha256-${createHash('sha256').update(script).digest('base64')}'`,
      `form-action 'self'`,
      `base-uri 'none'`,
      `frame-ancestors 'none'`,
    ].join('; '))
    expect(page.body).not.toMatch(/ style=|<link|<img|url\(|data:/)
  })

  it('should label and describe the code field', () => {
    const options = {
      action: '/__dev_access',
      status: 403,
      step: 'verify' as const,
      secret: 's',
    }
    const initial = accessPage(options)
    expect(initial.body).toContain('<label for="code">')
    expect(initial.body).toContain('aria-describedby="hint"')
    expect(initial.body).not.toContain('id="status"')

    const page = accessPage({ ...options, message: 'Wrong code. 4 tries left.' })
    expect(page.body).toContain('aria-describedby="status hint"')
    expect(page.body).toContain('<p id="status" role="status">Wrong code. 4 tries left.</p>')
  })

  it('should only offer to approve an address it can approve', () => {
    expect(accessPage({
      action: '/a',
      status: 200,
      step: 'verify',
      secret: 's',
    }).body).not.toContain('name="ip"')
    expect(accessPage({
      action: '/a',
      status: 200,
      step: 'verify',
      secret: 's',
      ip: '192.168.1.20',
      approveIP: true,
    }).body).toContain('type="checkbox" checked')
  })
})

describe('terminal notices', () => {
  it('should describe clients from their user agents', () => {
    expect(describeClient('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1')).toBe('Safari, iPhone')
    expect(describeClient('Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36')).toBe('Chrome, Android')
    expect(describeClient('curl/8.7.1')).toBe('curl/8.7.1')
    expect(describeClient(undefined)).toBe('unknown client')
  })

  it('should keep control characters from the request out of the terminal', () => {
    expect(printable('evil\u001B[2J\u0007name\n')).toBe('evil[2Jname')
    expect(describeClient('\u001B]0;pwned\u0007')).toBe(']0;pwned')
    expect(printable('a'.repeat(100), 10)).toHaveLength(10)
  })

  it('should box the code', () => {
    expect(boxed('K7FQ')).toContain('K7FQ')
  })

  it('should only ring an interactive terminal', () => {
    const write = vi.fn()
    expect(ringTerminal('hello', { isTTY: false, write })).toBe(false)
    expect(ringTerminal('hello; there', { isTTY: true, write })).toBe(true)
    expect(write).toHaveBeenCalledWith('\u0007\u001B]9;hello, there\u0007')
  })
})
