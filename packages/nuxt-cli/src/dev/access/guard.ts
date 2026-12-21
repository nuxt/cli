import type { Server as HttpServer, IncomingMessage, ServerResponse } from 'node:http'
import type { Http2SecureServer } from 'node:http2'
import type { Duplex } from 'node:stream'
import type { AccessNotice } from './notify'
import type { ResolvedAccessControl } from './options'
import type { AccessResponse } from './page'
import type { Grant } from './store'
import type { AccessRequest } from './trust'

import { Buffer } from 'node:buffer'

import { join } from 'pathe'

import { debug, logger } from '../../utils/logger'
import { onResponseClose } from '../response-close'
import { AccessCodes } from './codes'
import { clientKey, isLoopbackIP, matchesCIDR, normalizeIP, refuseIPGrant } from './ip'
import { AccessNotices, describeClient, printable } from './notify'
import { resolveAccessControl } from './options'
import { accessPage, forbiddenResponse, redirectResponse, securityHeaders, sendResponse, sendSocketResponse } from './page'
import { readCredentials, readForm, stripCredentials, toAccessRequest, TOKEN_HEADER } from './request'
import { ACCESS_DIR, accessDir, GRANT_TTL_MS, Grants, hashSecret } from './store'
import { ipApprovalApplies, isCrossSiteRequest, isForwardedRequest, isLocalRequest, isNavigationRequest, isPageRequest, parseHostname } from './trust'

/** The access page, and where its forms post to. */
export const ACCESS_PATH = '/__dev_access'

/** Query parameter of a page that starts with the option to approve the client's address checked. */
const IP_PARAM = 'ip'

interface DevAccessGuardOptions {
  rootDir: string
  /** Show an access code in the terminal, or withdraw it. */
  notice: (notice: AccessNotice) => void
  /** Log a line for whoever watches the terminal. */
  log?: (message: string) => void
  /**
   * The address the server is bound to. Only this machine can reach a server
   * bound to a loopback address, so that address is the peer of a request
   * whose runtime reports none (WebSocket upgrades on Deno before 2.7.13).
   */
  boundAddress?: () => string | undefined
}

interface AccessState {
  grants: Grants
  codes: AccessCodes
  notices: AccessNotices
}

/** The outcome of an access check: the client may go on, or `response` is what it gets. */
interface AccessDecision {
  response?: AccessResponse
  /** The approval the request was allowed with, whose revocation closes the connection. */
  grant?: Grant
}

const ALLOW: AccessDecision = {}

/**
 * The access guard of the dev server: only this machine and approved clients
 * reach the app, its bundler and the dev server's own endpoints.
 *
 * Local requests pass. Others pass when `authorize` allows them or the client
 * was approved, with an access code typed on the device or with
 * `nuxt approve`; page loads get a page to request access instead. Cross-site
 * browser requests are refused, local or not, apart from navigations and
 * trusted origins.
 */
export class DevAccessGuard {
  readonly cookieName: string
  readonly dir: string
  #options: ResolvedAccessControl
  #state?: AccessState
  #notice: (notice: AccessNotice) => void
  #log: (message: string) => void
  #boundAddress?: () => string | undefined
  #closed = false

  constructor(options: DevAccessGuardOptions, resolved: ResolvedAccessControl = resolveAccessControl({})) {
    this.dir = accessDir(options.rootDir)
    this.cookieName = `dev_access_${hashSecret(options.rootDir).slice(0, 8)}`
    this.#notice = options.notice
    this.#log = options.log ?? (message => logger.info(message))
    this.#boundAddress = options.boundAddress
    this.#options = resolved
  }

  get enabled(): boolean {
    return this.#options.enabled
  }

  get options(): ResolvedAccessControl {
    return this.#options
  }

  configure(options: ResolvedAccessControl): void {
    this.#options = options
  }

  /** The grants and codes, read from disk on first use. */
  get state(): AccessState {
    if (!this.#state) {
      this.#state = {
        grants: new Grants(this.dir),
        codes: new AccessCodes({
          failuresFile: join(this.dir, 'failures.json'),
        }),
        notices: new AccessNotices(this.#log),
      }
      if (this.#closed) {
        this.#state.grants.close()
      }
    }
    return this.#state
  }

  /** Stop reading approvals in the background. Requests are still checked. */
  close(): void {
    this.#closed = true
    this.#state?.grants.close()
  }

  /**
   * Check an HTTP request before it is passed on. Returns `true` when it is
   * allowed (synchronously for local requests), or sends a response and
   * resolves `false`. The access credentials are removed from it either way.
   */
  handleRequest(req: IncomingMessage, res: ServerResponse): true | Promise<boolean> {
    const decision = this.#decide(req)
    if (decision === ALLOW) {
      return true
    }
    return Promise.resolve(decision).then((result) => {
      if (result.response) {
        sendResponse(res, result.response, req.method === 'HEAD')
        return false
      }
      if (result.grant) {
        this.#trackResponse(result.grant, res)
      }
      return true
    })
  }

  /**
   * Check a WebSocket upgrade. A refused upgrade gets a response and its
   * socket is closed. Socket errors are handled from here on.
   */
  handleUpgrade(req: IncomingMessage, socket: Duplex): true | Promise<boolean> {
    if (socket.listenerCount('error') === 0) {
      socket.on('error', error => debug('WebSocket upgrade socket error:', error))
    }
    const decision = this.#decide(req)
    if (decision === ALLOW) {
      return true
    }
    return Promise.resolve(decision).then((result) => {
      if (socket.destroyed) {
        return false
      }
      if (result.response) {
        sendSocketResponse(socket, result.response)
        return false
      }
      if (result.grant) {
        const untrack = this.state.grants.track(result.grant, () => socket.destroy())
        socket.once('close', untrack)
      }
      return true
    }, () => {
      socket.destroy()
      return false
    })
  }

  #decide(req: IncomingMessage): AccessDecision | Promise<AccessDecision> {
    const ctx = toAccessRequest(req)
    if (!ctx.peer) {
      const bound = this.#boundAddress?.()
      if (isLoopbackIP(bound)) {
        ctx.peer = bound
      }
    }
    if (isAccessDirPath(ctx.url)) {
      return {
        response: {
          status: 404,
          headers: securityHeaders('not-found'),
          body: 'Not Found',
        },
      }
    }
    const credentials = readCredentials(ctx, this.cookieName)
    stripCredentials(req, this.cookieName)
    const options = this.#options
    if (!options.enabled && !options.blockCrossSite) {
      return ALLOW
    }
    try {
      const crossSite = isCrossSiteRequest(ctx, options)
      if (options.enabled && pathOf(ctx.url) === ACCESS_PATH) {
        const local = options.trustLocal && isLocalRequest(ctx, options)
        return this.#authorizedAccessRoute(req, ctx, credentials, { local, crossSite }).catch(error => this.#failed(error))
      }
      if (crossSite && !isNavigationRequest(ctx)) {
        return this.#refuse(ctx, 'cross-site', 'Cross-site requests are not allowed.')
      }
      if (!options.enabled || (options.trustLocal && isLocalRequest(ctx, options))) {
        return ALLOW
      }
      return this.#checkRemote(req, ctx, credentials).catch(error => this.#failed(error))
    }
    catch (error) {
      return this.#failed(error)
    }
  }

  #failed(error: unknown): AccessDecision {
    debug('Dev server access check failed:', error)
    this.state.notices.notify('failed', `Refused a request because its access check failed: ${(error as Error)?.message ?? String(error)}`)
    return {
      response: forbiddenResponse({ reason: 'error', json: true, message: 'Refused.' }),
    }
  }

  async #authorize(req: IncomingMessage): Promise<boolean | undefined> {
    const authorize = this.#options.authorize
    if (!authorize) {
      return undefined
    }
    try {
      const result = await authorize(req)
      return typeof result === 'boolean'
        ? result
        : undefined
    }
    catch (error) {
      logger.error(`\`devServer.accessControl.authorize\` failed: ${(error as Error)?.message ?? String(error)}`)
      return false
    }
  }

  async #authorizedAccessRoute(req: IncomingMessage, ctx: AccessRequest, credentials: { sessions: string[], token?: string }, info: { local: boolean, crossSite: boolean }): Promise<AccessDecision> {
    const authorized = info.local
      ? undefined
      : await this.#authorize(req)
    if (authorized === false) {
      return this.#refuse(ctx, 'denied', 'Access denied.')
    }
    return this.#accessRoute(req, ctx, credentials, { ...info, local: info.local || authorized === true })
  }

  async #checkRemote(req: IncomingMessage, ctx: AccessRequest, credentials: { sessions: string[], token?: string }): Promise<AccessDecision> {
    const authorized = await this.#authorize(req)
    if (authorized === true) {
      return ALLOW
    }
    if (authorized === false) {
      return this.#refuse(ctx, 'denied', 'Access denied.')
    }
    const approval = await this.#approval(ctx, credentials)
    if (approval) {
      return approval === true
        ? ALLOW
        : { grant: approval }
    }
    return this.#blocked(ctx)
  }

  /** The approval a request that is not local is allowed with, if any. */
  async #approval(ctx: AccessRequest, credentials: { sessions: string[], token?: string }): Promise<Grant | true | undefined> {
    const { grants } = this.state
    await grants.ready
    for (const session of credentials.sessions.slice(0, 4)) {
      const grant = session && await grants.find('session', session)
      if (grant) {
        return grant
      }
    }
    const token = credentials.token && await grants.find('token', credentials.token)
    if (token) {
      return token
    }
    // An IP approval vouches for everything on that device, websites in its browser included.
    const ip = normalizeIP(ctx.peer)
    if (!ip || !ipApprovalApplies(ctx, this.#options)) {
      return undefined
    }
    if (this.#options.trustedIPs.some(range => matchesCIDR(ip, range))) {
      return true
    }
    // An approved address may turn out to be a proxy, which then stands for every client behind it.
    if (isForwardedRequest(ctx)) {
      return undefined
    }
    return await grants.find('ip', ip)
  }

  async #blocked(ctx: AccessRequest): Promise<AccessDecision> {
    const ip = normalizeIP(ctx.peer)
    if (isPageRequest(ctx)) {
      const back = ctx.method === 'GET' || ctx.method === 'HEAD'
        ? pageReturn(ctx.url)
        : { approveIP: false }
      return {
        response: accessPage({ action: ACCESS_PATH, status: 403, ...back }),
      }
    }
    const client = describeClient(ctx.header('user-agent'))
    const address = printable(ip || ctx.peer || 'an unknown address', 64)
    const approvable = !!ip && !isForwardedRequest(ctx) && !(await refuseIPGrant(ip))
    this.state.notices.notify(
      `blocked:${address}`,
      approvable
        ? `Blocked a request from ${address} (${client}). If this is your device, run \`nuxt approve --ip ${address}\`, or \`nuxt approve --token\` for a token.`
        : `Blocked a request from ${address} (${client}). To let a client in without a browser, run \`nuxt approve --token\`.`,
    )
    return this.#refuse(ctx, 'blocked', 'This development server is protected.', [
      'To get access:',
      approvable
        ? `- Run \`nuxt approve --ip ${ip}\` in the project of the development server.`
        : `- Run \`nuxt approve --token\` in the project of the development server, and send the token in the \`${TOKEN_HEADER}\` header.`,
      `- Or open ${this.#approveLink(ctx)} in a browser on this device and type the access code shown in the terminal of the development server.`,
    ])
  }

  #refuse(ctx: AccessRequest, reason: string, message: string, hint?: string[]): AccessDecision {
    const json = !isPageRequest(ctx) && /json/.test(ctx.header('accept') || 'json')
    return {
      response: forbiddenResponse({ reason, json, message, hint }),
    }
  }

  #approveLink(ctx: AccessRequest): string {
    const path = `${this.#options.baseURL}?${IP_PARAM}`
    const host = parseHostname(ctx.host)
      ? ctx.host
      : undefined
    return host
      ? `${ctx.secure ? 'https' : 'http'}://${host}${path}`
      : path
  }

  /**
   * The access route: the page of a client that is not approved yet (`GET`),
   * and its forms (`POST`). `request` shows an access code in the terminal,
   * and `verify` checks the code typed on the device and sets the session cookie.
   */
  async #accessRoute(req: IncomingMessage, ctx: AccessRequest, credentials: { sessions: string[], token?: string }, info: { local: boolean, crossSite: boolean }): Promise<AccessDecision> {
    const baseURL = this.#options.baseURL
    const allowed = info.local || !!(await this.#approval(ctx, credentials))
    if (ctx.method === 'GET' || ctx.method === 'HEAD') {
      const query = URL.parse(ctx.url, 'http://localhost')?.searchParams ?? new URLSearchParams()
      const back = query.get('return')
      if (allowed) {
        return {
          response: redirectResponse(isSitePath(back)
            ? back
            : baseURL),
        }
      }
      return {
        response: accessPage({
          action: ACCESS_PATH,
          status: 200,
          returnTo: isSitePath(back)
            ? back
            : undefined,
          approveIP: query.has(IP_PARAM),
        }),
      }
    }
    const form = ctx.method === 'POST' && !info.crossSite
      ? await readForm(req)
      : undefined
    const action = form?.get('action')
    if (!form || (action !== 'request' && action !== 'verify')) {
      return {
        response: forbiddenResponse({ reason: 'access', json: false, message: 'Invalid request.' }),
      }
    }
    const back = form.get('return')
    const returnTo = isSitePath(back)
      ? back
      : undefined
    if (allowed) {
      return {
        response: redirectResponse(returnTo || baseURL),
      }
    }
    const { codes, notices } = this.state
    const peer = normalizeIP(ctx.peer)
    const ip = printable(peer || 'an unknown address', 64)
    const approveIP = form.get('ip') === '1'
    const ipOption = peer && !isForwardedRequest(ctx) && ipApprovalApplies(ctx, this.#options) && !(await refuseIPGrant(peer))
      ? peer
      : undefined

    if (action === 'request') {
      const label = describeClient(ctx.header('user-agent'))
      const created = codes.create(ip, label)
      // The code only ever appears in the terminal, so a request whose code cannot be shown is refused.
      const shown = !!created && notices.take(`code:${created.request.id}`, { interval: 0, channel: 'codes' })
      if (!created || !shown) {
        if (created) {
          codes.delete(created.secret)
        }
        this.#notifyPaused(ip)
        return {
          response: accessPage({
            action: ACCESS_PATH,
            returnTo,
            status: 429,
            message: 'Access cannot be requested right now. Try again later.',
          }),
        }
      }
      this.#notice({
        kind: 'code',
        id: created.request.id,
        ip,
        label,
        code: created.request.code,
        expires: created.request.expires,
        ring: this.#options.notify,
      })
      return {
        response: accessPage({
          action: ACCESS_PATH,
          returnTo,
          status: 200,
          step: 'verify',
          secret: created.secret,
          ip: ipOption,
          approveIP,
        }),
      }
    }

    const secret = (form.get('secret') || '').slice(0, 128)
    const code = (form.get('code') || '').slice(0, 32)
    const result = secret
      ? codes.verify(secret, code)
      : { status: 'unknown' as const }
    if (result.status === 'wrong') {
      if (result.paused) {
        this.#notifyPaused(result.request.ip)
      }
      const left = result.remaining
      if (left > 0) {
        return {
          response: accessPage({
            action: ACCESS_PATH,
            returnTo,
            status: 403,
            step: 'verify',
            secret,
            ip: ipOption,
            approveIP,
            message: `Wrong code. ${left} ${left === 1
              ? 'try'
              : 'tries'} left.`,
          }),
        }
      }
      this.#notice({ kind: 'dismiss', id: result.request.id })
      return {
        response: accessPage({
          action: ACCESS_PATH,
          returnTo,
          status: 403,
          message: result.paused
            ? 'Wrong code. Too many were typed: try again later.'
            : 'Wrong code. Request a new one.',
        }),
      }
    }
    if (result.status !== 'approved') {
      if (result.status === 'paused') {
        this.#notifyPaused(result.request.ip)
      }
      return {
        response: accessPage({
          action: ACCESS_PATH,
          returnTo,
          status: 410,
          message: 'This request has ended. Request access again.',
        }),
      }
    }
    this.#notice({ kind: 'dismiss', id: result.request.id })

    let session: string
    try {
      session = await this.state.grants.add('session')
    }
    catch (error) {
      return this.#notSaved(ip, error, returnTo)
    }
    let ipApproved = false
    let ipRefused = false
    if (approveIP) {
      if (!ipOption) {
        ipRefused = true
        const reason = !peer
          ? 'it is unknown.'
          : isForwardedRequest(ctx)
            ? 'it belongs to a proxy that forwards requests from other clients.'
            : (await refuseIPGrant(peer)) ?? 'it cannot vouch for requests to this host.'
        this.#log(`Not approving the IP address ${ip}: ${reason}`)
      }
      else if (ipOption !== result.request.ip) {
        ipRefused = true
        this.#log(`Not approving the IP address ${ip}: the code was requested from ${result.request.ip}.`)
      }
      else {
        try {
          await this.state.grants.add('ip', ipOption)
        }
        catch (error) {
          await this.state.grants.remove('session', session).catch(() => {})
          return this.#notSaved(ip, error, returnTo)
        }
        ipApproved = true
      }
    }
    this.#log(`Approved ${ip} (${result.request.label})${ipApproved ? ' and its IP address' : ''} for 24 hours. Revoke with \`nuxt approve --reset\`.`)
    const cookie = [
      `${this.cookieName}=${session}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${GRANT_TTL_MS / 1000}`,
      ...ctx.secure
        ? ['Secure']
        : [],
    ].join('; ')
    const location = returnTo || baseURL
    if (ipRefused) {
      return {
        response: accessPage({
          action: ACCESS_PATH,
          status: 200,
          step: 'done',
          location,
          headers: { 'set-cookie': cookie },
          message: 'This browser is approved. Other requests from this address are not: it cannot be approved.',
        }),
      }
    }
    return {
      response: redirectResponse(location, { 'set-cookie': cookie }),
    }
  }

  #notifyPaused(ip: string): void {
    const { codes, notices } = this.state
    const until = codes.pausedUntil(ip)
    if (!until) {
      return
    }
    const minutes = Math.ceil((until - Date.now()) / 60_000)
    if (codes.pausedUntil()) {
      notices.notify(
        'codes-paused',
        `Access codes are paused for ${minutes} minutes: too many wrong codes were typed. Approve clients with \`nuxt approve --ip <address>\` or \`nuxt approve --token\` meanwhile.`,
        { interval: 5 * 60_000, channel: 'codes' },
      )
      return
    }
    notices.notify(
      `codes-paused:${clientKey(ip)}`,
      `Access codes from ${ip} are paused for ${minutes} minutes: too many wrong codes were typed there. Approve clients with \`nuxt approve --ip <address>\` or \`nuxt approve --token\` meanwhile.`,
      { interval: 5 * 60_000, channel: 'codes' },
    )
  }

  #notSaved(ip: string, error: unknown, returnTo?: string): AccessDecision {
    this.#log(`Cannot approve ${ip}: the approval cannot be written to \`${ACCESS_DIR}\` (${(error as Error)?.message}).`)
    return {
      response: accessPage({
        action: ACCESS_PATH,
        returnTo,
        status: 503,
        message: 'The development server cannot save approvals. Check its terminal.',
      }),
    }
  }

  #trackResponse(grant: Grant, res: ServerResponse): void {
    if (res.destroyed || res.writableEnded) {
      return
    }
    const untrack = this.state.grants.track(grant, () => res.destroy())
    onResponseClose(res, untrack)
  }
}

const guardedServers = new WeakSet<object>()

/**
 * Run `check` on every WebSocket upgrade `server` receives before the
 * `upgrade` event is emitted, so that no listener, including those Vite,
 * Nitro or a module add later, is called for a refused one.
 */
export function guardUpgrades(server: HttpServer | Http2SecureServer, check: (req: IncomingMessage, socket: Duplex) => true | Promise<boolean>): void {
  if (guardedServers.has(server)) {
    return
  }
  guardedServers.add(server)
  const emit = server.emit as (this: unknown, event: string | symbol, ...args: unknown[]) => boolean
  server.emit = function (this: typeof server, event: string | symbol, ...args: unknown[]): boolean {
    if (event !== 'upgrade') {
      return emit.call(this, event, ...args)
    }
    const [req, socket] = args as [IncomingMessage, Duplex]
    const forward = (): boolean => {
      if (socket.destroyed) {
        return false
      }
      if (!emit.call(this, event, ...args)) {
        socket.destroy()
        return false
      }
      return true
    }
    let verdict: true | Promise<boolean>
    try {
      verdict = check(req, socket)
    }
    catch {
      socket.destroy()
      return true
    }
    if (verdict === true) {
      return forward()
    }
    verdict.then((allowed) => {
      if (allowed) {
        forward()
      }
    }, () => socket.destroy())
    return true
  } as typeof server.emit
}

/** The path a blocked page request returns to once approved, and whether it asked for the address option. */
function pageReturn(url: string): { returnTo?: string, approveIP: boolean } {
  if (!isSitePath(url)) {
    return { approveIP: false }
  }
  const parsed = URL.parse(url, 'http://localhost')
  if (!parsed) {
    return { approveIP: false }
  }
  const approveIP = parsed.searchParams.has(IP_PARAM)
  parsed.searchParams.delete(IP_PARAM)
  return {
    returnTo: approveIP
      ? parsed.pathname + parsed.search
      : url,
    approveIP,
  }
}

/** Whether a value is a path on this site to send a client back to: no other origin, nothing to escape. */
export function isSitePath(path: string | null | undefined): path is string {
  return !!path
    && path.length <= 2048
    && /^\/(?![/\\])[\x21-\x5B\x5D-\x7E]*$/.test(path)
    && URL.parse(path, 'http://localhost')?.origin === 'http://localhost'
}

function pathOf(url: string): string {
  return percentDecode(url.split(/[?#]/)[0] || '/').replace(/\/{2,}/g, '/')
}

/** Decode the valid `%XX` sequences of a path, leaving malformed ones as they are. */
function percentDecode(path: string): string {
  if (!path.includes('%')) {
    return path
  }
  const bytes = Buffer.from(path.replace(/%([\da-f]{2})/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))), 'latin1')
  return bytes.toString('utf8')
}

/**
 * Whether a request path reaches into the approvals directory however it is
 * spelled: encoded, with backslashes, repeated slashes or dot segments.
 */
export function isAccessDirPath(url: string): boolean {
  let path = url.split(/[?#]/)[0] || ''
  for (let i = 0; i < 4; i++) {
    if (namesAccessDir(path)) {
      return true
    }
    const decoded = percentDecode(path)
    if (decoded === path) {
      return false
    }
    path = decoded
  }
  return false
}

const ACCESS_DIR_MARKER = `/${ACCESS_DIR.split('/').slice(1).join('/')}`

function namesAccessDir(path: string): boolean {
  const spelling = path.replace(/\\/g, '/').replace(/\/{2,}/g, '/').toLowerCase()
  if (spelling.includes(ACCESS_DIR_MARKER)) {
    return true
  }
  try {
    return new URL(spelling.startsWith('/')
      ? spelling
      : `/${spelling}`, 'http://localhost').pathname.includes(ACCESS_DIR_MARKER)
  }
  catch {
    return false
  }
}
