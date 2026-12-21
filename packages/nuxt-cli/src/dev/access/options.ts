import type { IncomingMessage } from 'node:http'
import type { TrustOptions } from './trust'

import process from 'node:process'

import { parseHostname } from './trust'

/** Who can reach the dev server besides this machine (`devServer.accessControl`). */
interface DevAccessControlOptions {
  /**
   * Hostnames that count as this machine, besides `localhost`, `*.localhost`
   * and its own addresses: a domain in your hosts file, for example. A leading
   * dot also matches subdomains (`.myapp.test`).
   */
  trustedHosts?: string[]
  /**
   * IP addresses or ranges (`192.168.1.0/24`) that are always allowed, like
   * devices approved with `nuxt approve --ip`.
   */
  trustedIPs?: string[]
  /**
   * Origins allowed to send cross-site requests. They grant no access by
   * themselves. The origins of `devServer.cors` are allowed too.
   */
  trustedOrigins?: string[]
  /**
   * Trust requests from this machine without approval. Set it to `false` when
   * a tunnel or forwarder on this machine sends no proxy headers, so its
   * clients would look local.
   * @default true
   */
  trustLocal?: boolean
  /**
   * Ring the terminal bell and show a desktop notification when a device
   * requests access. The code is shown either way.
   * @default true
   */
  notify?: boolean
  /**
   * Called for every request and WebSocket upgrade that is not local, before
   * approved clients are checked: `true` allows it, `false` refuses it and
   * anything else carries on with the approved clients. A thrown error refuses it.
   */
  authorize?: (req: IncomingMessage) => boolean | undefined | void | Promise<boolean | undefined | void>
}

export interface ResolvedAccessControl extends TrustOptions {
  /** Whether clients other than this machine have to be approved. */
  enabled: boolean
  /** Whether browser requests another site sends are refused. Always on when `enabled` is. */
  blockCrossSite: boolean
  trustedHosts: string[]
  trustedIPs: string[]
  trustLocal: boolean
  notify: boolean
  authorize?: DevAccessControlOptions['authorize']
  /** Where the app is mounted, to return to once approved. */
  baseURL: string
}

interface ResolveInput {
  /** `devServer.accessControl`. */
  option?: unknown
  /** `devServer.cors`, whose origins may send cross-site requests. */
  cors?: unknown
  /** `--public`, or a sandbox that fronts the server. */
  public?: boolean
  /** Hostnames the server was asked to listen on, which count as this machine. */
  localHosts?: string[]
  baseURL?: string
  env?: NodeJS.ProcessEnv
  provider?: string
}

/**
 * Resolve the access control of the dev server. On unless turned off with
 * `NUXT_DEV_ACCESS_CONTROL=false` or `devServer.accessControl: false`, which
 * still refuse cross-site browser requests. `--public` turns both off, as do
 * StackBlitz and CodeSandbox, which front the server with access control of
 * their own. `NUXT_DEV_ACCESS_CONTROL=true` turns it on whatever else says.
 */
export function resolveAccessControl(input: ResolveInput): ResolvedAccessControl {
  const env = (input.env ?? process.env).NUXT_DEV_ACCESS_CONTROL?.trim().toLowerCase()
  const option = input.option
  const forced = env === 'true' || env === '1'
  const open = !!input.public
    || input.provider === 'stackblitz'
    || input.provider === 'codesandbox'
    || !!process.versions.webcontainer
  const disabled = open || env === 'false' || env === '0' || option === false
  const options = typeof option === 'object' && option
    ? option as DevAccessControlOptions
    : {}
  const strings = (value: unknown) => Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string' && !!entry)
    : []
  const trustedHosts = [
    ...strings(options.trustedHosts),
    ...strings(input.localHosts).filter(host => !!parseHostname(host)),
  ].map(host => host.toLowerCase())
  return {
    enabled: forced || !disabled,
    blockCrossSite: forced || !open,
    trustedHosts: [
      ...new Set(trustedHosts),
    ],
    trustedIPs: strings(options.trustedIPs),
    isTrustedOrigin: createOriginMatcher(strings(options.trustedOrigins), input.cors),
    trustLocal: options.trustLocal !== false,
    notify: options.notify !== false,
    authorize: typeof options.authorize === 'function'
      ? options.authorize
      : undefined,
    baseURL: input.baseURL || '/',
  }
}

/** What of `devServer.accessControl` can be written down, for the next run to use before its config loads. */
export type SerializedAccessControl = false | Pick<DevAccessControlOptions, 'trustedHosts' | 'trustedIPs' | 'trustedOrigins' | 'trustLocal'>

export function serializeAccessControl(option: unknown): SerializedAccessControl | undefined {
  if (option === false) {
    return false
  }
  if (typeof option !== 'object' || !option) {
    return undefined
  }
  const source = option as Record<string, unknown>
  const serialized: Exclude<SerializedAccessControl, false> = {}
  for (const key of ['trustedHosts', 'trustedIPs', 'trustedOrigins'] as const) {
    const value = source[key]
    if (Array.isArray(value)) {
      serialized[key] = value.filter((entry): entry is string => typeof entry === 'string')
    }
  }
  if (source.trustLocal === false) {
    serialized.trustLocal = false
  }
  return serialized
}

/**
 * Whether an origin may send cross-site requests: listed in `trustedOrigins`,
 * or allowed by `devServer.cors.origin` (`*`, a string, a `RegExp`, a list of
 * these, or a function).
 */
function createOriginMatcher(trustedOrigins: string[], cors: unknown): (origin: string) => boolean {
  const normalize = (value: string) => value.toLowerCase().replace(/\/+$/, '')
  const listed = new Set(trustedOrigins.map(normalize))
  const corsOrigin = typeof cors === 'object' && cors
    ? (cors as { origin?: unknown }).origin
    : undefined
  const entries = Array.isArray(corsOrigin)
    ? corsOrigin
    : [corsOrigin]
  return (origin) => {
    if (listed.has(normalize(origin))) {
      return true
    }
    for (const entry of entries) {
      if (entry === '*') {
        return true
      }
      if (typeof entry === 'string' && entry !== 'null' && normalize(entry) === normalize(origin)) {
        return true
      }
      if (entry instanceof RegExp && entry.test(origin)) {
        return true
      }
      if (typeof entry === 'function') {
        try {
          if (entry(origin) === true) {
            return true
          }
        }
        catch {
          // an origin the project's own check cannot handle is not trusted
        }
      }
    }
    return false
  }
}
