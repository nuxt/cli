import { isIP } from 'node:net'

import { isLoopbackIP, isOwnAddress, isUnspecifiedIP, normalizeIP } from './ip'

/** What the access rules read from a request. */
export interface AccessRequest {
  /** Address of the connected peer, `undefined` when unknown. */
  peer?: string
  /** `Host` header (`:authority` over HTTP/2). */
  host?: string
  /** Value of a request header by lowercase name, repeated values joined with `, `. */
  header: (name: string) => string | undefined
  method: string
  /** Path and query, as received. */
  url: string
  /** A WebSocket upgrade. */
  upgrade: boolean
  /** Received over TLS. */
  secure?: boolean
}

export interface TrustOptions {
  /** Hostnames served to this machine only, besides `localhost` and its own addresses. */
  trustedHosts?: string[]
  /** Whether an `Origin` may send cross-site requests. */
  isTrustedOrigin?: (origin: string) => boolean
}

/** Headers proxies use to pass on the address of the client a request came from. */
const FORWARDED_FOR_HEADERS = [
  'x-forwarded-for',
  'x-real-ip',
  'cf-connecting-ip',
  'true-client-ip',
  'x-client-ip',
  'x-cluster-client-ip',
  'fastly-client-ip',
  'fly-client-ip',
  'x-original-forwarded-for',
  'x-envoy-external-address',
  'x-appengine-user-ip',
]

/** Whether the request carries a proxy's forwarding headers, so its peer may stand for many clients. */
export function isForwardedRequest(req: AccessRequest): boolean {
  return [...FORWARDED_FOR_HEADERS, 'forwarded', 'x-forwarded-host'].some(name => req.header(name) !== undefined)
}

/**
 * Whether a request comes from this machine:
 *
 * 1. The peer is a loopback address or an address of this machine.
 * 2. `Host` names `localhost`, a `*.localhost` name, an address of this machine or a trusted host,
 *    or is missing, which no browser does.
 * 3. Proxy headers name no client other than a loopback one, and no other host.
 * 4. A WebSocket upgrade comes from no page (no `Origin`) or from a page of such a host.
 *
 * Headers only ever lower trust.
 */
export function isLocalRequest(req: AccessRequest, options: TrustOptions = {}): boolean {
  if (!isLoopbackIP(req.peer) && !isOwnAddress(req.peer)) {
    return false
  }
  if (req.host !== undefined && !isLocalHost(req.host, options.trustedHosts)) {
    return false
  }
  for (const name of FORWARDED_FOR_HEADERS) {
    const value = req.header(name)
    if (value !== undefined && !value.split(',').every(item => isLoopbackForwardedAddress(item))) {
      return false
    }
  }
  const forwardedHost = req.header('x-forwarded-host')
  if (forwardedHost !== undefined && !forwardedHost.split(',').every(host => isLocalHost(host.trim(), options.trustedHosts))) {
    return false
  }
  const forwarded = req.header('forwarded')
  if (forwarded !== undefined && !isLocalForwarded(forwarded, options)) {
    return false
  }
  if (req.upgrade) {
    const origin = req.header('origin')
    if (origin !== undefined && !isLocalHost(originHost(origin), options.trustedHosts)) {
      return false
    }
  }
  return true
}

/** Whether a `Host` value names this machine or a trusted host. */
function isLocalHost(host: string | undefined, trustedHosts: string[] = []): boolean {
  const hostname = parseHostname(host)
  if (!hostname) {
    return false
  }
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    return true
  }
  if (isLoopbackIP(hostname) || isUnspecifiedIP(hostname) || isOwnAddress(hostname)) {
    return true
  }
  return isTrustedHost(hostname, trustedHosts)
}

/** Whether a hostname is listed (`myapp.test`), or is under a listed domain (`.myapp.test`). */
function isTrustedHost(hostname: string, trustedHosts: string[] = []): boolean {
  return trustedHosts.some((entry) => {
    const trusted = entry.toLowerCase().replace(/\.$/, '')
    return trusted.startsWith('.')
      ? hostname === trusted.slice(1) || hostname.endsWith(trusted)
      : hostname === trusted
  })
}

/**
 * Whether a browser sends the request on behalf of another site:
 * `Sec-Fetch-Site: cross-site`, or an `Origin` naming another host. Pages on
 * other ports of the same host are the same site, and so are two hosts that
 * both name this machine. A trusted origin never is.
 */
export function isCrossSiteRequest(req: AccessRequest, options: TrustOptions = {}): boolean {
  const origin = req.header('origin')
  if (origin && options.isTrustedOrigin?.(origin)) {
    return false
  }
  const site = req.header('sec-fetch-site')
  if (site === 'cross-site') {
    return true
  }
  if (origin === undefined || site === 'same-origin' || site === 'same-site' || site === 'none') {
    return false
  }
  const from = originHost(origin)
  const to = parseHostname(req.host)
  if (!from || !to) {
    return true
  }
  return from !== to && !(isLocalHost(from, options.trustedHosts) && isLocalHost(to, options.trustedHosts))
}

/** Whether the request is a page navigation: a link, a form, a redirect or the address bar. */
export function isNavigationRequest(req: AccessRequest): boolean {
  return !req.upgrade && req.header('sec-fetch-mode') === 'navigate'
}

/** Whether a browser shows the response as a page: a navigation, else a `GET` accepting HTML. */
export function isPageRequest(req: AccessRequest): boolean {
  if (req.upgrade) {
    return false
  }
  const mode = req.header('sec-fetch-mode')
  if (mode) {
    return mode === 'navigate'
  }
  return (req.method === 'GET' || req.method === 'HEAD') && /\btext\/html\b/.test(req.header('accept') || '')
}

/**
 * Whether an approved IP address can vouch for the request: it is for an IP
 * address, a `localhost` name or a trusted host (none of which a website can
 * rebind), and was not sent by a page of another host.
 */
export function ipApprovalApplies(req: AccessRequest, options: TrustOptions = {}): boolean {
  const hostname = parseHostname(req.host)
  if (!hostname) {
    return false
  }
  if (!isIP(hostname) && hostname !== 'localhost' && !hostname.endsWith('.localhost') && !isTrustedHost(hostname, options.trustedHosts)) {
    return false
  }
  const origin = req.header('origin')
  if (origin === undefined || options.isTrustedOrigin?.(origin)) {
    return true
  }
  return originHost(origin) === hostname
}

/** Hostname of a `Host` value: lowercase, without port, brackets or trailing dot. */
export function parseHostname(host: string | undefined): string | undefined {
  const match = /^(?:\[([\w.:%~-]+)\]|([\w.%~-]+))(?::\d*)?$/.exec(host?.trim().toLowerCase() || '')
  if (match?.[1]) {
    return normalizeIP(match[1])
  }
  const hostname = match?.[2]
  return hostname && (normalizeIP(hostname) ?? (hostname.replace(/\.$/, '') || undefined))
}

function originHost(origin: string): string | undefined {
  if (!URL.canParse(origin)) {
    return undefined
  }
  return parseHostname(new URL(origin).host)
}

/** A forwarded client address: `127.0.0.1`, `127.0.0.1:1234`, `[::1]:1234`, `"[::1]"`. */
function isLoopbackForwardedAddress(value: string): boolean {
  let address = value.trim().replace(/^"(.*)"$/, '$1')
  if (address.startsWith('[')) {
    address = address.slice(1, address.indexOf(']'))
  }
  else if (/^[\d.]+:\d+$/.test(address)) {
    address = address.slice(0, address.lastIndexOf(':'))
  }
  return isLoopbackIP(address)
}

/** RFC 7239 `Forwarded`: every `for` must be a loopback address and every `host` a local one. */
function isLocalForwarded(value: string, options: TrustOptions): boolean {
  for (const element of value.split(',')) {
    let client = false
    for (const pair of element.split(';')) {
      const [key = '', ...rest] = pair.split('=')
      const param = key.trim().toLowerCase()
      const paramValue = rest.join('=').trim().replace(/^"(.*)"$/, '$1')
      if (param === 'for') {
        if (!isLoopbackForwardedAddress(paramValue)) {
          return false
        }
        client = true
      }
      if (param === 'host' && !isLocalHost(paramValue, options.trustedHosts)) {
        return false
      }
    }
    if (!client) {
      return false
    }
  }
  return true
}
