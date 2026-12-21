import type { LoadNuxtOptions } from '@nuxt/kit'
import type { Nuxt, NuxtConfig, NuxtOptions, ViteConfig } from '@nuxt/schema'
import type { ErrorReport } from 'my-bad'
import type { createDevServer } from 'nitro/builder'
import type { NitroDevServer } from 'nitropack'
import type { FSWatcher } from 'node:fs'
import type { Server as HttpServer, IncomingMessage, RequestListener, ServerResponse } from 'node:http'
import type { Http2SecureServer } from 'node:http2'
import type { PendingRender } from '../utils/progress-snapshot'

import type { AccessNotice } from './access/notify'
import type { ResolvedCertificate } from './cert'
import type { InflightAppRequest } from './compile-timing'
import type { DevReportSummary } from './error-channel'
import type { InspectOptions } from './inspect'
import type { BoundServer, DevListenOverrides, Listener, ListenOptions, ListenURL } from './listen'
import type { ServerLogEvent } from './log-channel'
import type { DevRestartReason } from './reason'
import type { DevRequestSpan } from './span-channel'
import EventEmitter from 'node:events'
import { existsSync, watch } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import process from 'node:process'

import { styleText } from 'node:util'
import defu from 'defu'
import { toNodeListener } from 'h3'
import { join, resolve } from 'pathe'
import { debounce } from 'perfect-debounce'
import { toNodeHandler } from 'srvx/node'
import { isCI, provider } from 'std-env'

import { showBanner } from '../utils/banner'
import { loadDevServerHint, saveDevServerHint } from '../utils/dev-hint'
import { ActionableError } from '../utils/errors'
import { clearBuildDir } from '../utils/fs'
import { loadKit } from '../utils/kit'
import { acquireLock, formatLockError, getTakeoverPid, updateLock } from '../utils/lockfile'
import { debug, logger, writeNotice } from '../utils/logger'
import { readNitroMajor, supportsHttp2 } from '../utils/nitro'
import { loadNuxtManifest, resolveNuxtManifest, writeNuxtManifest } from '../utils/nuxt'
import { getServerBuilderId, resolveServerBuild } from '../utils/server-build'
import { DevAccessGuard, guardUpgrades } from './access/guard'
import { showAccessNotice } from './access/notify'
import { resolveAccessControl } from './access/options'
import { createConfigWatcher, FileChangeTracker, getLocalLayerDirs } from './config-watcher'
import { createCliReport, DEFAULT_ERROR_CHANNEL, ERROR_CHANNEL_ENV, handleErrorChannelRequest, isErrorChannelRequest, isLocalPeer, isThreadRunner, openErrorBridge, publishCliProgress, renderErrorPage, resolveChannelPath, summariseReport, useErrorChannel, withErrorChannel } from './error-channel'
import { sendErrorResponse } from './error-response'
import { isAllowedHost, resolveConfiguredAllowedHosts, resolveNuxtAllowedHosts } from './host-check'
import { bindListener, createListener, matchesBoundTarget, openBrowser, resolveOpenURL } from './listen'
import { RECOVERY_SCRIPT, withProgress } from './loading-page'
import { resolveDefaultLoadingTemplate } from './loading-template'
import { resolvePortlessURLs } from './portless'
import { DEV_INTERNAL_PREFIX, DevProgress } from './progress'
import { formatChangedKeys, formatRestartReason, formatSkippedReload, mergeRestartReasons, withConfigKeys } from './reason'
import { isBundlerRequest, isDocumentRequest } from './request-kind'
import { onResponseClose } from './response-close'
import { registerDevPlugins } from './runtime-plugins'
import { attachRequest, currentRequest, runWithRequest } from './serving-state'
import { DEV_SHUTDOWN_TIMEOUT_MS, settlesWithin } from './shutdown'
import { WarmupGate } from './warmup-gate'

export type NuxtParentIPCMessage
  = | { type: 'nuxt:internal:dev:context', context: NuxtDevContext, listenOverrides: DevListenOverrides, inspect?: InspectOptions }
    | { type: 'nuxt:internal:dev:shutdown' }
    | { type: 'nuxt:internal:dev:resize', columns: number }

export type NuxtDevIPCMessage
  = | { type: 'nuxt:internal:dev:fork-ready' }
    | { type: 'nuxt:internal:dev:ready', address: string }
    | { type: 'nuxt:internal:dev:loading', message: string }
    | { type: 'nuxt:internal:dev:restart', reason?: DevRestartReason }
    | { type: 'nuxt:internal:dev:rejection', message: string }
    | { type: 'nuxt:internal:dev:loading:error', error: Error }
    | ({ type: 'nuxt:internal:dev:log' } & ServerLogEvent)
    | { type: 'nuxt:internal:dev:requests', requests: DevRequestEvent[] }
    | { type: 'nuxt:internal:dev:spans', spans: DevRequestSpan[] }
    | { type: 'nuxt:internal:dev:routes', payload: DevRoutes }
    | { type: 'nuxt:internal:dev:stack', payload: DevStack }
    | { type: 'nuxt:internal:dev:building', building: boolean }
    | { type: 'nuxt:internal:dev:rendering', pending?: PendingRender, awaiting?: boolean }
    | { type: 'nuxt:internal:dev:report', report: DevReportSummary }
    | { type: 'nuxt:internal:dev:report:clear', id?: string }
    | { type: 'nuxt:internal:dev:access', notice: AccessNotice }

export interface NuxtDevContext {
  cwd: string
  /** PID of the dev server this process is taking over from, if any. */
  handoverFrom?: number
  args: {
    clear?: boolean
    logLevel?: string
    dotenv?: string[]
    envName?: string
    extends?: string[]
    profile?: string | boolean
  }
}

interface DotenvOptions {
  cwd?: string
  fileName?: string | string[]
}

interface NuxtDevServerOptions {
  cwd: string
  logLevel?: 'silent' | 'info' | 'verbose'
  dotenv: DotenvOptions
  envName?: string
  clear?: boolean
  overrides: NuxtConfig
  loadingTemplate?: (data: { loading?: string }) => string
  showBanner?: boolean
  listenOverrides?: DevListenOverrides
  handoverFrom?: number
  /** Emit `request` and `routes` events for the interactive dev UI. */
  captureUIEvents?: boolean
  /** Show access codes on a terminal this process does not own. */
  accessNotice?: (notice: AccessNotice) => void
}

/**
 * PID of the process supervising this one, when this is a dev fork. Recorded in
 * the lock so a takeover stops the supervisor too, rather than leaving it
 * running with nothing to serve.
 */
function devForkParentPid(): number | undefined {
  if (!process.env.__NUXT__FORK || !process.send) {
    return undefined
  }
  // A supervisor that already exited leaves us reparented to init, which must
  // never be signalled.
  return process.ppid > 1
    ? process.ppid
    : undefined
}

const TRAILING_SLASH_RE = /\/$/

/** Nuxt's own `devServer.cors.origin` default, which an injected `origin` array replaces. */
const LOCALHOST_ORIGIN_RE = /^https?:\/\/(?:(?:[^:]+\.)?localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/

/**
 * `built` distinguishes a builder that declared it has no dev server from one
 * that built without leaving a server behind.
 */
function noDevServerMessage(builder: string, built: boolean): string {
  return `The ${styleText('cyan', builder)} server builder ${built ? 'did not provide' : 'does not provide'} a dev server.\n`
    + `       A ${styleText('cyan', 'server.builder')} must expose a \`handler\`, \`fetch\` or \`app\` on \`nuxt.server\` to be served by ${styleText('cyan', 'nuxt dev')}.`
}

type NuxtWithServer = Omit<Nuxt, 'server'> & { server?: NitroDevServer | ReturnType<typeof createDevServer> }

type ViteServerOptions = NonNullable<ViteConfig['server']>
type HmrOptions = Exclude<ViteServerOptions['hmr'], boolean>

/**
 * Pin Vite's HMR websocket to the main dev server so no separate HMR port is allocated.
 * vite >= 8.1 reads `server.ws`; older versions only read `server.hmr`.
 * Returns the websocket path, which is set on both.
 */
export function attachViteHmrServer(server: ViteServerOptions, hmrServer: HttpServer | Http2SecureServer): string | undefined {
  const target = server as Omit<ViteServerOptions, 'ws'> & { ws?: HmrOptions | boolean }
  const path = (target.ws as HmrOptions | undefined)?.path ?? (target.hmr as HmrOptions | undefined)?.path
  target.ws = {
    protocol: undefined,
    ...(target.ws as HmrOptions),
    path,
    port: undefined,
    host: undefined,
    server: hmrServer,
  }
  target.hmr = {
    protocol: undefined,
    ...(target.hmr as HmrOptions),
    path,
    port: undefined,
    host: undefined,
    server: hmrServer,
  }
  return path
}

/**
 * `@nuxt/kit` is resolved from the user's project, so `diffNuxtConfig` (and the matching
 * `onConfigResolved` load option) may be missing. Older kits pass the unknown option
 * through to `c12`, which ignores it.
 */
function resolveConfigDiffer(kit: Awaited<ReturnType<typeof loadKit>>) {
  const differ = (kit as Partial<typeof kit>).diffNuxtConfig
  return typeof differ === 'function'
    ? differ
    : undefined
}

/** The app's routes, plus the component that renders its errors. */
export interface DevRoutes {
  routes: DevRoute[]
  /** Component rendering error responses, linked from failed requests. */
  errorComponent?: string
}

/** What the loaded app is built with, for the versions the dev UI lists. */
export interface DevStack {
  /** The configured app builder, e.g. `vite` or `@nuxt/webpack-builder`. */
  builder?: string
  /** The server builder's short name, e.g. `nitro` or `vite`, when Nuxt has one. */
  server?: string
  /** The Nitro major Nuxt resolved, when the installed Nuxt has `_nitroMajor`. */
  nitroMajor?: 2 | 3
}

/** A page or server route the app defines, as listed in the dev UI. */
export interface DevRoute {
  kind: 'page' | 'server'
  route: string
  method?: string
  file?: string
}

/** The Nitro build hooks the dev server subscribes to when reporting rebuilds. */
type NitroBuildHookName = 'dev:start' | 'rollup:before' | 'build:config' | 'compiled' | 'dev:reload' | 'dev:error'

/**
 * The subset of a Nitro instance the rebuild watcher registers on. Typed apart
 * from `Nitro` because Nitro v3's `build:config` is not in nitropack's hook map.
 */
interface NitroBuildHooks {
  hooks: {
    hook: (name: NitroBuildHookName, fn: () => void) => () => void
  }
}

/** A request served by the dev server, as shown in the dev UI. */
export interface DevRequestEvent {
  /** Identity shared with the logs attributed to this request. */
  id?: string
  method: string
  url: string
  status: number
  /** Epoch milliseconds at which the request was received, fractional. */
  start?: number
  /** Milliseconds from receiving the request to the response closing. */
  duration: number
  /** Served by the bundler (module graph, HMR plumbing) rather than the app. */
  internal?: boolean
}

interface DevServerEventMap {
  'loading:error': [error: Error]
  'loading': [loadingMessage: string]
  /** The socket is bound; `confirmed` once the resolved config agrees. */
  'listening': [info: { url: string, urls: ListenURL[], confirmed: boolean }]
  'ready': [address: string]
  'restart': [reason?: DevRestartReason]
  'change': []
  'request': [event: DevRequestEvent]
  /** Time spent serving a request that the app did not publish itself. */
  'span': [span: DevRequestSpan]
  'routes': [payload: DevRoutes]
  'stack': [payload: DevStack]
  'building': [building: boolean]
  /** A report the app forwarded, rendered for a terminal. */
  'report': [report: DevReportSummary]
  'report:clear': [id?: string]
}

export class NuxtDevServer extends EventEmitter<DevServerEventMap> {
  #handler?: RequestListener
  /** Whether the app can reach this process, and so whether the CLI serves the channel. */
  #ownsChannel = isThreadRunner(process.env.NITRO_DEV_RUNNER)
  #errorChannel = DEFAULT_ERROR_CHANNEL
  #closeErrorBridge?: () => void
  /** The load that failed, served in place of the app until the next one succeeds. */
  #loadingFailure?: { error: Error, report?: ErrorReport }
  #distWatcher?: FSWatcher
  #configWatcher?: () => void
  #currentNuxt?: NuxtWithServer
  #loadingMessage?: string
  #fileChangeTracker = new FileChangeTracker()
  #cwd: string
  #websocketConnections = new Set<any>()
  #inflightResponses = new Set<ServerResponse>()
  /** Responses the CLI answered itself, kept out of the dev UI's request feed. */
  #internalResponses = new Set<ServerResponse>()
  /** Requests being served, which the compile time Vite reports is charged to. */
  #inflight = new Map<string, InflightAppRequest>()
  #unsubscribeCompileTiming?: () => void
  #lockCleanup?: () => void
  #lockedBuildDir?: string
  #pendingReason?: DevRestartReason
  #rawConfig?: NuxtConfig
  #changedConfigKeys?: string[]
  #bound?: BoundServer
  #allowedHosts = new Set<string>()
  #allowAnyHost = false
  /** Options of the bound listener, so a reload can rebuild the `Host` allowlist without a rebind. */
  #listenOptions: ListenOptions = {}
  /** Allowed hosts of the previous run's config, for the `Host` check before the config loads. */
  #hintedAllowedHosts?: true | string[]
  /** Whether the previous run's config refused to trust this machine, which holds until the config loads. */
  #hintedTrustLocal?: false
  #access: DevAccessGuard
  #openedEagerly = false
  #progress = new DevProgress()
  #warmup = new WarmupGate()
  #closed = false

  loadDebounced: ReturnType<typeof debounce<[], void>>
  handler: RequestListener
  /** Live startup progress, streamed to the loading page and the terminal. */
  progress: DevProgress = this.#progress
  listener!: Listener

  private options: NuxtDevServerOptions

  constructor(options: NuxtDevServerOptions) {
    super()

    this.options = options

    this.loadDebounced = debounce(async () => {
      const reason = this.#pendingReason
      this.#pendingReason = undefined

      if (reason?.type === 'config' && !this.#loadingFailure && await this.#isConfigUnchanged()) {
        // eslint-disable-next-line no-console
        console.info(formatSkippedReload(reason, { rootDir: this.#cwd }))
        return
      }

      return this.load(true, reason)
    })

    this.#cwd = options.cwd
    this.#access = new DevAccessGuard({
      rootDir: options.cwd,
      notice: options.accessNotice ?? showAccessNotice,
      boundAddress: () => this.#bound?.address.address,
    }, resolveAccessControl({ public: options.listenOverrides?.public, provider }))

    this.#announceErrorChannel()
    this.#progress.onUpdate((snapshot) => {
      void publishCliProgress(snapshot)
    })

    this.handler = async (req, res) => {
      const allowed = this.#access.handleRequest(req, res)
      if (allowed !== true && !await allowed) {
        return
      }
      // Internal endpoints answer before Nuxt exists, so they are matched ahead
      // of anything that waits on the first successful load, and they stay out
      // of the request feed.
      const path = (req.url || '').split('?')[0] || '/'
      if (path.startsWith(DEV_INTERNAL_PREFIX)) {
        if (this.#rejectDisallowedHost(req, res)) {
          return
        }
        if (this.#progress.handleRequest(req, res)) {
          return
        }
      }
      // The default path answers alongside a configured one, for pages served
      // before the config was known.
      if (this.#ownsChannel && (isErrorChannelRequest(path, this.#errorChannel) || isErrorChannelRequest(path, DEFAULT_ERROR_CHANNEL))) {
        if (this.#rejectDisallowedHost(req, res)) {
          return
        }
        if (options.captureUIEvents) {
          this.#internalResponses.add(res)
        }
        await handleErrorChannelRequest(req, res, this.#errorChannelOptions()).catch((error) => {
          debug('Could not answer an error channel request:', error)
          if (!res.writableEnded) {
            res.end()
          }
        })
        return
      }
      const request = attachRequest(req)
      if (!options.captureUIEvents) {
        return this.#serve(req, res)
      }
      const method = req.method || 'GET'
      const url = req.url || '/'
      const start = performance.now()
      const fetchDest = String(req.headers['sec-fetch-dest'] || '') || undefined
      this.#inflight.set(request.id, {
        id: request.id,
        internal: isBundlerRequest(url, fetchDest),
      })
      return runWithRequest(request, () => {
        onResponseClose(res, () => {
          this.#inflight.delete(request.id)
          if (this.#internalResponses.delete(res)) {
            return
          }
          this.emit('request', {
            id: request.id,
            method,
            url,
            status: res.statusCode,
            start: performance.timeOrigin + start,
            duration: Math.round(performance.now() - start),
            internal: isBundlerRequest(url, fetchDest) || undefined,
          })
        })
        return this.#serve(req, res)
      })
    }
  }

  /**
   * Answer a request whose `Host` header does not name this server, so pages
   * loaded from a rebinding hostname cannot read the CLI's own endpoints.
   * Returns `true` when the request was rejected. Requests the app itself
   * serves are not gated here: Vite applies its own `allowedHosts` check.
   */
  #rejectDisallowedHost(req: IncomingMessage, res: ServerResponse): boolean {
    if (this.#allowAnyHost || isAllowedHost(req.headers.host, this.#allowedHosts)) {
      return false
    }
    if (this.options.captureUIEvents) {
      this.#internalResponses.add(res)
    }
    if (!res.headersSent) {
      res.statusCode = 403
      res.setHeader('Content-Type', 'text/plain')
    }
    res.end('Forbidden: this host is not allowed. Pass it to `--host`, add it to `devServer.allowedHosts` or `vite.server.allowedHosts` in `nuxt.config`, or use `--public` to allow any host.')
    return true
  }

  /**
   * Record the hostnames this server answers on and the loaded config's
   * `devServer.allowedHosts` and `vite.server.allowedHosts`, for the `Host` check
   * on the CLI's own endpoints. `--public` or `allowedHosts: true` in either opts
   * out of the check entirely.
   */
  #syncAllowedHosts(options: ListenOptions): void {
    this.#listenOptions = options
    this.#configureAccess(options)
    const configured = this.#currentNuxt
      ? resolveNuxtAllowedHosts(this.#currentNuxt.options)
      : this.#hintedAllowedHosts
    this.#allowAnyHost = !!options.public || configured === true
    this.#allowedHosts.clear()
    if (this.#allowAnyHost) {
      return
    }
    if (typeof options.hostname === 'string' && options.hostname) {
      this.#allowedHosts.add(options.hostname.toLowerCase())
    }
    for (const { url } of this.listener?.getURLs() ?? []) {
      try {
        const hostname = new URL(url).hostname.toLowerCase()
        this.#allowedHosts.add(hostname.startsWith('[')
          ? hostname.slice(1, -1)
          : hostname)
      }
      catch {
        // a malformed display URL is not a hostname to allow
      }
    }
    if (Array.isArray(configured)) {
      for (const host of configured) {
        this.#allowedHosts.add(host.toLowerCase())
      }
    }
  }

  #configureAccess(options: ListenOptions): void {
    const devServer = this.#currentNuxt?.options.devServer as { accessControl?: unknown, cors?: unknown } | undefined
    this.#access.configure(resolveAccessControl({
      option: devServer
        ? devServer.accessControl
        : this.#hintedTrustLocal === false
          ? { trustLocal: false }
          : undefined,
      cors: devServer?.cors,
      public: options.public,
      localHosts: options.hostname
        ? [options.hostname]
        : [],
      baseURL: options.baseURL,
      provider,
    }))
  }

  async #bind(options: ListenOptions): Promise<BoundServer> {
    this.#configureAccess(options)
    const bound = await bindListener(this.handler, options)
    guardUpgrades(bound.server, (req, socket) => this.#access.handleUpgrade(req, socket))
    return bound
  }

  async #serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const failure = this.#loadingFailure
    if (failure) {
      if (this.#rejectDisallowedHost(req, res)) {
        return
      }
      if (failure.report && await this.#renderReport(req, res, failure.report)) {
        return
      }
      // The error page answers a request the client made, so it stays in the
      // request feed rather than counting as one the CLI answered itself.
      // The recovery script makes the page reload itself once the next load
      // starts, so a fixed file shows up without the reader touching anything.
      await sendErrorResponse(req, res, failure.error, { inject: RECOVERY_SCRIPT })
      return
    }
    if (!this.#handler) {
      if (this.#rejectDisallowedHost(req, res)) {
        return
      }
      if (this.options.captureUIEvents) {
        this.#internalResponses.add(res)
      }
      await this.#renderLoadingScreen(req, res).catch((error) => {
        debug('Could not render the loading screen:', error)
        if (res.headersSent) {
          res.end()
          return
        }
        res.statusCode = 503
        res.end('Dev server is loading...')
      })
      return
    }
    this.#inflightResponses.add(res)
    // A document that Nuxt itself answered is the first proof the app can be used.
    const document = isDocumentRequest(req)
    // Rendering a page compiles the module graph on demand, which is silent and
    // can take longer than the whole build did, so the request is reported for
    // as long as it is in flight.
    const pending = document
      ? this.#progress.startRequest(`${req.method || 'GET'} ${req.url || '/'}`)
      : undefined
    onResponseClose(res, () => {
      this.#inflightResponses.delete(res)
      if (pending !== undefined) {
        this.#progress.finishRequest(pending)
      }
      if (document && res.statusCode < 500) {
        this.#progress.setServing()
      }
    })
    if (!this.#warmup.warmed && document) {
      await this.#warmup.admit(res)
      if (res.destroyed || res.writableEnded) {
        return
      }
    }
    this.#handler(req, res)
  }

  /** Root the project's own paths are written relative to. */
  #rootDir(): string {
    return this.#currentNuxt?.options.rootDir || this.#cwd
  }

  #errorChannelOptions(): { cwd: string, buildDir?: string } {
    return { cwd: this.#cwd, buildDir: this.#currentNuxt?.options.buildDir }
  }

  /**
   * Tell the app that the CLI owns the channel. The dev worker inherits this
   * process's environment as it is when the worker starts, so this runs before
   * Nuxt loads.
   */
  #announceErrorChannel(): void {
    if (this.#ownsChannel) {
      process.env[ERROR_CHANNEL_ENV] = this.#errorChannel
    }
  }

  /** Start receiving the reports the app forwards. */
  #openErrorBridge(): void {
    if (!this.#ownsChannel) {
      return
    }
    this.#closeErrorBridge ??= openErrorBridge({
      onReport: (report, context) => {
        void summariseReport(report, context, this.#rootDir())
          .then(summary => this.emit('report', summary))
          .catch(error => debug('Could not summarise a forwarded report:', error))
      },
      onClear: id => this.emit('report:clear', id),
    }, this.#errorChannelOptions())
  }

  /** Move the channel to the path the config asks for, before the app is built. */
  #resolveErrorChannel(): void {
    if (!this.#ownsChannel || !this.#currentNuxt) {
      return
    }
    const devServer = this.#currentNuxt.options.devServer as { errorChannel?: unknown }
    const runner = (this.#currentNuxt.options.nitro?.devServer as { runner?: unknown } | undefined)?.runner
    if (!isThreadRunner(typeof runner === 'string'
      ? runner
      : undefined)) {
      this.#ownsChannel = false
      delete process.env[ERROR_CHANNEL_ENV]
      return
    }
    this.#errorChannel = resolveChannelPath(devServer.errorChannel) ?? DEFAULT_ERROR_CHANNEL
    process.env[ERROR_CHANNEL_ENV] = this.#errorChannel
  }

  /**
   * Serve `report` as a live error page, or `false` when it could not be
   * rendered. The page dismisses itself once the channel clears the error.
   * The report is build state broken for everyone, so any peer sees it; the
   * history spans other requests, so only a peer on this machine sees that.
   */
  async #renderReport(req: IncomingMessage, res: ServerResponse, report: ErrorReport): Promise<boolean> {
    if (!String(req.headers.accept || '').includes('text/html')) {
      return false
    }
    try {
      // Without a channel of our own there is nothing to subscribe to.
      const channel = this.#ownsChannel
        ? await useErrorChannel(this.#errorChannelOptions())
        : undefined
      const html = await renderErrorPage(report, {
        cwd: this.#rootDir(),
        channel: channel && this.#errorChannel,
        history: isLocalPeer(req)
          ? channel?.history
          : undefined,
      })
      res.statusCode = 500
      res.setHeader('Content-Type', 'text/html')
      res.setHeader('Cache-Control', 'no-store')
      res.end(html)
      return true
    }
    catch (error) {
      debug('Could not render the error page:', error)
      return false
    }
  }

  async #renderLoadingScreen(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (res.headersSent) {
      if (!res.writableEnded) {
        res.end()
      }
      return
    }

    const snapshot = this.#progress.snapshot
    res.statusCode = 503
    res.setHeader('Cache-Control', 'no-store')

    const accept = req.headers.accept
    if (accept && !accept.includes('text/html') && !accept.includes('*/*')) {
      res.setHeader('Content-Type', 'application/json')
      res.setHeader('Retry-After', '1')
      res.end(JSON.stringify({
        error: true,
        status: 503,
        message: this.#loadingMessage || 'Dev server is loading...',
        phase: snapshot.phase,
        progress: Number(snapshot.progress.toFixed(2)),
        elapsed: snapshot.elapsed,
        hint: 'Please retry once the dev server is ready.',
      }, null, 2))
      return
    }

    res.setHeader('Content-Type', 'text/html')

    const message = this.#loadingMessage || 'Loading...'
    const withMessage = { ...snapshot, message }

    // Every Nuxt this CLI supports ships a loading page, so the bare message is
    // only reached when the project cannot be resolved at all.
    const template = this.options.loadingTemplate
      || this.#currentNuxt?.options.devServer.loadingTemplate
      || await resolveDefaultLoadingTemplate(this.#cwd)
    if (!template) {
      res.setHeader('Refresh', '3')
      res.end(message)
      return
    }

    // Nuxt's own page carries this marker in the script it polls itself with, so
    // finding it says the page will update on its own and can take progress. A
    // page the project supplied is served untouched and keeps the reload header,
    // which is the only thing that would move it along.
    const html = template({ loading: message })
    if (!html.includes('__NUXT_LOADING__')) {
      res.setHeader('Refresh', '3')
      res.end(html)
      return
    }

    res.end(withProgress(html, withMessage))
  }

  /**
   * Load Nuxt, bind the listener and serve the app.
   *
   * Rejects if the first load fails, because there is no server to hand back;
   * a later {@link load} instead catches, emits `loading:error` and serves the
   * error page, so a caller that only listens for the event will never hear
   * about a failed startup.
   */
  async init(): Promise<void> {
    const action = 'Starting'
    this.#loadingMessage = `${action} Nuxt...`
    this.#handler = undefined
    this.#progress.start(this.#loadingMessage)
    this.emit('loading', this.#loadingMessage)

    this.#openErrorBridge()
    if (this.options.captureUIEvents && !this.#unsubscribeCompileTiming) {
      const { subscribeCompileTiming } = await import('./compile-timing')
      this.#unsubscribeCompileTiming = subscribeCompileTiming({
        rootDir: () => this.#rootDir(),
        current: currentRequest,
        inflight: () => [
          ...this.#inflight.values(),
        ],
        report: span => this.emit('span', span),
      })
    }
    await this.#bindEagerListener()

    try {
      await this.#startNuxt()
    }
    catch (error) {
      // A config that cannot be loaded is fixed in the editor, so keep the
      // socket and serve the error, where there is someone to serve it to.
      if (!this.#bound || isCI || !isInteractive()) {
        throw error
      }
      await this.#reportLoadFailure(error, false)
    }
    this.#watchConfig()
  }

  async #startNuxt(): Promise<void> {
    await this.#loadNuxtInstance(this.#bound && this.listener.getURLs().map(({ url }) => url))

    // Acquire lock before serving so parallel agent invocations
    // fail fast without starting a second server (agent-only).
    this.#acquireDevLock(this.#currentNuxt!.options.buildDir)

    if (this.options.showBanner) {
      showBanner(this.#currentNuxt!)
    }

    await this.#createListener()
    await this.#initializeNuxt(false)
  }

  closeWatchers(): void {
    this.#distWatcher?.close()
    this.#configWatcher?.()
  }

  /** Stop watching and reloading for good. Reloads use `closeWatchers` instead. */
  shutdown(): void {
    this.#closed = true
    this.loadDebounced.cancel()
    this.closeWatchers()
    this.#access.close()
    this.#closeErrorBridge?.()
    this.#closeErrorBridge = undefined
    this.#unsubscribeCompileTiming?.()
    this.#unsubscribeCompileTiming = undefined
  }

  /**
   * Queue a debounced in-place reload, accumulating the reasons for every
   * change that arrives within the debounce window.
   */
  scheduleReload(reason: DevRestartReason): void {
    this.#pendingReason = mergeRestartReasons(this.#pendingReason, reason)
    this.loadDebounced()
  }

  async load(reload?: boolean, reason?: DevRestartReason): Promise<void> {
    if (this.#closed) {
      return
    }
    try {
      this.closeWatchers()

      await this.#load(reload, reason)

      this.#loadingFailure = undefined
    }
    catch (error) {
      await this.#reportLoadFailure(error, !!reload)
    }
    if (!this.#closed) {
      this.#watchConfig()
    }
  }

  /** Serve and report a load that failed, in place of the app it would have served. */
  async #reportLoadFailure(error: unknown, reload: boolean): Promise<void> {
    this.#handler = undefined
    this.#loadingFailure = { error: error as Error }
    this.#loadingMessage = 'Error while loading Nuxt. Please check console and fix errors.'
    this.#progress.setError(error as Error)
    const report = await this.#publishError(error)
    // Reported rather than printed, so whoever owns the terminal renders it.
    const summary = report && await summariseReport(report, {}, this.#rootDir())
      .catch(reportError => void debug('Could not summarise the report:', reportError))
    if (summary) {
      this.emit('report', summary)
    }
    else {
      console.error(
        `Cannot ${reload ? 'restart' : 'start'} nuxt: `,
        (error as Error)?.stack ?? String(error),
      )
    }
    this.emit('loading:error', error as Error)
  }

  #createLoadOptions(urls?: string[]): LoadNuxtOptions {
    const captureUIEvents = this.options.captureUIEvents
    const loadOptions: LoadNuxtOptions = {
      cwd: this.options.cwd,
      dev: true,
      ready: false,
      envName: this.options.envName,
      dotenv: {
        cwd: this.options.cwd,
        fileName: this.options.dotenv.fileName,
      },
      overrides: {
        logLevel: this.options.logLevel as 'silent' | 'info' | 'verbose',
        ...this.options.overrides,
        vite: {
          clearScreen: this.options.clear,
          ...this.options.overrides.vite,
        },
        hooks: {
          ...this.options.overrides.hooks,
          'nitro:config': (nitro) => {
            registerDevPlugins(nitro, this.options.cwd, captureUIEvents)
            return this.options.overrides.hooks?.['nitro:config']?.(nitro)
          },
        } satisfies NuxtConfig['hooks'],
      },
    }

    if (urls) {
      const hostname = this.options.listenOverrides?.hostname
      loadOptions.defaults = resolveDevServerDefaults({ hostname }, urls)
    }

    // A default rather than an override, so a project can still opt out.
    if (captureUIEvents) {
      loadOptions.defaults = { ...loadOptions.defaults, tracingChannel: true } as NuxtConfig
    }

    return loadOptions
  }

  /**
   * Resolve the config without instantiating Nuxt, to find out which keys a watched
   * config file actually changed. Returns `undefined` when no comparison is possible
   * (no baseline, an older `@nuxt/kit`, or a config that failed to load), in which case
   * the caller should reload and let the normal path surface any error.
   */
  async #resolveConfigChange(urls?: string[]): Promise<string[] | undefined> {
    const previous = this.#rawConfig
    if (!previous) {
      return undefined
    }

    const kit = await loadKit(this.options.cwd)
    const diffNuxtConfig = resolveConfigDiffer(kit)
    if (!diffNuxtConfig || typeof kit.loadNuxtConfig !== 'function') {
      return undefined
    }

    let keys: string[] | undefined
    const loadOptions = this.#createLoadOptions(urls)
    loadOptions.onConfigResolved = ({ rawConfig }) => {
      try {
        keys = diffNuxtConfig(previous, rawConfig).map(entry => entry.label)
      }
      catch (error) {
        // `ohash`'s diff walks the config without a cycle guard
        debug('Could not diff nuxt config:', error)
      }
    }

    try {
      await kit.loadNuxtConfig(loadOptions)
    }
    catch (error) {
      debug('Could not resolve nuxt config:', error)
      return undefined
    }

    return keys
  }

  /**
   * Report a reload as a single console entry, so the changed keys stay attached to the
   * line they explain rather than being prefixed as a separate log message.
   */
  #reportReload(reason: DevRestartReason | undefined): void {
    const lines = [
      formatRestartReason(reason, { rootDir: this.#cwd }),
    ]

    const changedKeys = reason?.type === 'config' && formatChangedKeys(reason.keys ?? [])
    if (changedKeys) {
      lines.push(styleText('dim', `  ${changedKeys}`))
    }

    // eslint-disable-next-line no-console
    console.info(lines.join('\n'))
  }

  async #isConfigUnchanged(): Promise<boolean> {
    const urls = this.listener?.getURLs().map(({ url }) => url)
    return await this.#resolveConfigChange(urls).then(keys => keys?.length === 0)
  }

  async #loadNuxtInstance(urls?: string[]): Promise<void> {
    const kit = await loadKit(this.options.cwd)
    const loadOptions = this.#createLoadOptions(urls)

    const diffNuxtConfig = resolveConfigDiffer(kit)
    if (diffNuxtConfig) {
      this.#changedConfigKeys = undefined
      loadOptions.onConfigResolved = ({ rawConfig }) => {
        const previous = this.#rawConfig
        this.#rawConfig = rawConfig
        if (previous) {
          try {
            this.#changedConfigKeys = diffNuxtConfig(previous, rawConfig).map(entry => entry.label)
          }
          catch (error) {
            // `ohash`'s diff walks the config without a cycle guard
            debug('Could not diff nuxt config:', error)
          }
        }
      }
    }

    this.#currentNuxt = await kit.loadNuxt(loadOptions)

    if (this.options.captureUIEvents) {
      this.#emitStack(this.#currentNuxt)
      this.#collectRoutes(this.#currentNuxt)
      this.#watchServerBuilds(this.#currentNuxt)
    }
  }

  /**
   * Report Nitro rebuilds, which happen on every server-side change and are
   * otherwise invisible: only full Nuxt reloads emit `loading`.
   *
   * In dev the rebuild is driven by rollup's watcher, which reports `dev:start`
   * rather than the `rollup:before` of a one-shot build. Nitro v3 deprecated
   * `rollup:before` in favour of `build:config`, which every builder calls.
   */
  #watchServerBuilds(nuxt: Nuxt): void {
    nuxt.hook('nitro:init', (nitro) => {
      const hooks = (nitro as unknown as NitroBuildHooks).hooks
      const started: NitroBuildHookName[] = readNitroMajor(nuxt.options) === 3
        ? ['dev:start', 'build:config']
        : ['dev:start', 'rollup:before']
      for (const name of started) {
        hooks.hook(name, () => {
          this.emit('building', true)
        })
      }
      for (const name of ['compiled', 'dev:reload', 'dev:error'] as const) {
        hooks.hook(name, () => {
          this.emit('building', false)
        })
      }
    })
  }

  /** Report which builders the app uses, for the versions the dev UI lists. */
  #emitStack(nuxt: Nuxt): void {
    const builder = nuxt.options.builder
    this.emit('stack', {
      builder: typeof builder === 'string'
        ? builder
        : undefined,
      server: getServerBuilderId(nuxt),
      nitroMajor: readNitroMajor(nuxt.options),
    })
  }

  /**
   * Gather the app's routes.
   *
   * Every hook here is an optional capability: a project without the pages
   * module, or without a nitro server, simply contributes nothing.
   */
  #collectRoutes(nuxt: Nuxt): void {
    const routes: DevRoute[] = []
    let errorComponent: string | undefined
    const emit = () => this.emit('routes', {
      routes: [...routes],
      errorComponent,
    })

    // `errorComponent` is minified in Nuxt's published build, so the shipped
    // property name is checked as well as the source one.
    nuxt.hook('app:resolve', (app) => {
      const resolved = app as { errorComponent?: string | null, n?: string | null }
      errorComponent = resolved.errorComponent ?? resolved.n ?? undefined
      emit()
    })

    nuxt.hook('pages:extend', (pages: Array<{ path: string, file?: string, children?: unknown[] }>) => {
      const flatten = (list: typeof pages, prefix = '') => {
        for (const page of list) {
          const path = page.path.startsWith('/')
            ? page.path
            : `${prefix}/${page.path}`.replace(/\/+/g, '/')
          routes.push({ kind: 'page', route: path, file: page.file })
          flatten((page.children ?? []) as typeof pages, path)
        }
      }
      routes.splice(0, routes.length, ...routes.filter(route => route.kind !== 'page'))
      flatten(pages)
      emit()
    })

    nuxt.hook('nitro:build:before', (nitro: { scannedHandlers?: Array<{ route?: string, method?: string, handler?: string }> }) => {
      routes.splice(0, routes.length, ...routes.filter(route => route.kind !== 'server'))
      for (const handler of nitro.scannedHandlers ?? []) {
        if (handler.route) {
          routes.push({
            kind: 'server',
            route: handler.route,
            method: handler.method,
            file: handler.handler,
          })
        }
      }
      emit()
    })
  }

  /**
   * Bind a socket before the Nuxt config is known, so the port answers within
   * milliseconds of spawn and pre-ready requests get the loading screen instead
   * of hanging. The address is taken from the CLI/env, else from the address the
   * previous run resolved, else from the schema default.
   *
   * A guessed address is only a guess: `#createListener` rebinds if the resolved
   * config disagrees. Set `NUXT_DEV_EAGER_LISTEN=0` to bind after the config instead.
   */
  async #bindEagerListener(): Promise<void> {
    if (process.env.NUXT_DEV_EAGER_LISTEN === '0' || process.env.NUXT_DEV_EAGER_LISTEN === 'false') {
      return
    }

    const overrides = this.options.listenOverrides || {}
    const hint = loadDevServerHint(this.options.cwd)
    this.#hintedTrustLocal = hint?.trustLocal

    // Without `--https` only `nuxt.config` knows whether https is wanted, and the
    // certificate options that come with it are not in the hint.
    if (overrides.httpsEnabled === undefined && hint?.https) {
      return
    }
    const httpsEnabled = !!overrides.httpsEnabled

    const hasExplicitPort = overrides.port !== undefined && overrides.port !== ''
    const listenOptions: ListenOptions = {
      ...overrides,
      port: hasExplicitPort ? overrides.port : hint?.port,
      hostname: overrides.hostname ?? hint?.hostname,
      baseURL: hint?.baseURL,
      https: httpsEnabled ? overrides.https : undefined,
      http2: httpsEnabled && this.#supportsHttp2(),
      showURL: false,
      open: false,
      clipboard: false,
      tunnel: false,
    }

    try {
      this.#bound = await this.#bind(listenOptions)
    }
    catch (error) {
      // An explicit port is the user's instruction, so its failure is a real
      // error; a guessed one may simply disagree with the config.
      if (hasExplicitPort) {
        throw error
      }
      debug('Could not bind the dev server before loading Nuxt:', error)
      return
    }

    this.listener = await createListener(this.#bound, listenOptions, { announce: false })
    this.#hintedAllowedHosts = resolveConfiguredAllowedHosts(hint?.allowedHosts)
    this.#syncAllowedHosts(listenOptions)
    this.emit('listening', {
      url: this.listener.url,
      urls: this.listener.getURLs(),
      confirmed: false,
    })

    const knowsScheme = overrides.httpsEnabled !== undefined || hint?.https === false
    if (overrides.open && knowsScheme && (hasExplicitPort || hint?.port === this.#bound.address.port)) {
      this.#openedEagerly = true
      openBrowser(overrides.openURL
        ? resolveOpenURL(overrides.openURL, this.listener.url)
        : this.listener.url)
    }
  }

  async #createListener(): Promise<void> {
    if (!this.#currentNuxt) {
      throw new Error('Nuxt must be loaded before creating listener')
    }

    const listenOptions = this.#resolveListenOptions()
    this.#persistDevServerHint(listenOptions.baseURL)

    if (this.#bound && !matchesBoundTarget(this.#bound, listenOptions)) {
      // Only loading screens have been served so far, so rebinding is safe.
      await this.listener.close()
      this.#bound = undefined
      this.#openedEagerly = false
    }

    this.#bound ??= await this.#bind(listenOptions)
    this.#configureAccess(listenOptions)
    this.listener = await createListener(this.#bound, {
      ...listenOptions,
      open: listenOptions.open && !this.#openedEagerly,
      accessControl: this.#access.enabled,
    })
    this.#syncAllowedHosts(listenOptions)
    this.emit('listening', {
      url: this.listener.url,
      urls: this.listener.getURLs(),
      confirmed: true,
    })

    const devServer = this.#currentNuxt.options.devServer as NuxtOptions['devServer'] & DevServerAllowedHosts

    if (listenOptions.public) {
      devServer.cors = { origin: '*' }
      devServer.allowedHosts = true
      if (this.#currentNuxt.options.vite?.server) {
        this.#currentNuxt.options.vite.server.allowedHosts = true
      }
      return
    }

    const urls = this.listener.getURLs().map(({ url }) => url)
    if (urls.length > 0) {
      const hostnames = urls.map(u => new URL(u).hostname)
      devServer.allowedHosts = devServer.allowedHosts === true
        ? true
        : dedupe([
            ...Array.isArray(devServer.allowedHosts)
              ? devServer.allowedHosts
              : [],
            ...hostnames,
          ])
      this.#currentNuxt.options.vite = defu(this.#currentNuxt.options.vite, {
        server: {
          allowedHosts: hostnames,
        },
      })
      const allowedHosts = this.#currentNuxt.options.vite.server?.allowedHosts
      if (Array.isArray(allowedHosts)) {
        this.#currentNuxt.options.vite.server!.allowedHosts = dedupe(allowedHosts)
      }
      const cors = devServer.cors
      if (this.options.listenOverrides?.hostname && Array.isArray(cors?.origin)) {
        cors.origin = dedupe([
          ...cors.origin,
          ...urls.map(u => new URL(u).origin),
        ])
      }
    }
  }

  /**
   * Record the address `nuxt.config` resolves to, so the next run can bind it
   * before loading the config. CLI and env overrides are deliberately excluded:
   * a one-off `--port` should not change where the next plain run binds.
   */
  #persistDevServerHint(baseURL?: string): void {
    const devServer = this.#currentNuxt?.options.devServer
    if (!devServer) {
      return
    }
    saveDevServerHint(this.options.cwd, {
      port: Number(devServer.port) || undefined,
      hostname: typeof devServer.host === 'string'
        ? devServer.host
        : undefined,
      https: !!devServer.https,
      baseURL,
      allowedHosts: resolveNuxtAllowedHosts(this.#currentNuxt?.options),
      trustLocal: (devServer as { accessControl?: { trustLocal?: unknown } }).accessControl?.trustLocal === false
        ? false
        : undefined,
    })
  }

  #supportsHttp2(): boolean {
    return this.options.listenOverrides?.http2 !== false && supportsHttp2(this.options.cwd)
  }

  #resolveListenOptions(): ListenOptions {
    if (!this.#currentNuxt) {
      throw new Error('Nuxt must be loaded before resolving listen options')
    }

    const nuxtConfig = this.#currentNuxt.options
    const { httpsEnabled, ...overrides } = this.options.listenOverrides || {}

    const port = overrides.port ?? nuxtConfig.devServer?.port

    const devServerHost = typeof nuxtConfig.devServer?.host === 'string'
      ? nuxtConfig.devServer.host
      : undefined
    const hostname = overrides.hostname ?? devServerHost

    // Only `--public` (or a sandbox that fronts the server) drops both the `Host`
    // and CORS checks. A non-loopback `--host` widens who can reach the bind, not
    // which origins may read from it.
    const isPublic = provider === 'codesandbox' || overrides.public

    // `--https` (or its absence) wins over the config; `https.*` arguments and
    // `devServer.https` options only apply once https is enabled.
    const httpsFromConfig = typeof nuxtConfig.devServer?.https === 'object'
      ? nuxtConfig.devServer.https
      : {}
    const https = (httpsEnabled ?? !!nuxtConfig.devServer?.https)
      && defu(typeof overrides.https === 'object'
        ? overrides.https
        : {}, httpsFromConfig)

    const baseURL = resolveAppBaseURL(nuxtConfig.app?.baseURL)

    return {
      ...overrides,
      port,
      hostname,
      public: isPublic,
      https: https || undefined,
      http2: !!https && this.#supportsHttp2(),
      baseURL,
    }
  }

  async #initializeNuxt(reload: boolean): Promise<void> {
    if (!this.#currentNuxt) {
      throw new Error('Nuxt must be loaded before configuration')
    }

    this.#resolveErrorChannel()

    this.#progress.attachNuxt(this.#currentNuxt.hooks, {
      installedModules: () => this.#currentNuxt?.options._installedModules?.length ?? 0,
    })
    this.#progress.setPhase('modules')

    this.#currentNuxt.hooks.hook('builder:watch', () => {
      this.emit('change')
    })

    let viteHmrPinned = false
    let viteHmrAttached = false
    if (!process.env.NUXI_DISABLE_VITE_HMR) {
      this.#currentNuxt.hooks.hook('vite:extend', ({ config }) => {
        if (config.server) {
          attachViteHmrServer(config.server, this.listener.server)
          viteHmrPinned = true
        }
      })
      this.#currentNuxt.hooks.hook('vite:serverCreated', (_server, { isClient }) => {
        if (isClient && viteHmrPinned) {
          viteHmrAttached = true
        }
      })
    }

    if (!reload) {
      const previousManifest = await loadNuxtManifest(this.#currentNuxt.options.buildDir)
      const newManifest = resolveNuxtManifest(this.#currentNuxt)

      // we deliberately do not block initialising Nuxt on creation of the manifest
      const promise = writeNuxtManifest(this.#currentNuxt, newManifest)
      this.#currentNuxt.hooks.hookOnce('ready', async () => {
        await promise
      })

      if (
        previousManifest
        && newManifest
        && previousManifest._hash !== newManifest._hash
      ) {
        debug(`Clearing ${this.#currentNuxt.options.buildDir} (manifest hash ${previousManifest._hash} -> ${newManifest._hash}).`)
        await clearBuildDir(this.#currentNuxt.options.buildDir)
      }
    }

    await this.#currentNuxt.ready()

    this.#currentNuxt.hooks.hookOnce('restart', async (options) => {
      if (options?.hard) {
        this.emit('restart', { type: 'hook' })
        return
      }
      await this.load(true, { type: 'hook' })
    })

    const nuxt = this.#currentNuxt
    const baseURL = nuxt.options.app.baseURL.startsWith('./')
      ? nuxt.options.app.baseURL.slice(1)
      : nuxt.options.app.baseURL
    const buildAssetsPath = `${baseURL.replace(/\/$/, '')}/${nuxt.options.app.buildAssetsDir.replace(/^\//, '')}`
    const expectsViteHmr = !process.env.NUXI_DISABLE_VITE_HMR && (!nuxt.options.builder || String(nuxt.options.builder).includes('vite'))
    this.listener.server.on('upgrade', (req, socket, head) => {
      this.#websocketConnections.add(socket)
      socket.on('close', () => {
        this.#websocketConnections.delete(socket)
      })
      if (req.url?.startsWith(buildAssetsPath)) {
        const protocol = req.headers['sec-websocket-protocol']
        if (expectsViteHmr && !viteHmrAttached && (protocol === 'vite-hmr' || protocol === 'vite-ping')) {
          socket.destroy()
        }
        return
      }
      if (nuxt.server && 'upgrade' in nuxt.server) {
        nuxt.server.upgrade(req, socket as any, head)
      }
    })

    await this.#currentNuxt.hooks.callHook('listen', this.listener.server, this.listener)

    // Sync internal server info to the internals BEFORE building
    // This prevents Nitro from trying to create its own listener
    const addr = this.listener.address
    this.#currentNuxt.options.devServer.host = addr.address
    this.#currentNuxt.options.devServer.port = addr.port
    this.#currentNuxt.options.devServer.url = getAddressURL(addr, !!this.listener.https)
    this.#currentNuxt.options.devServer.https = resolveDevServerHTTPS(this.listener.https)

    if (this.listener.https && process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0' && !process.env.NODE_EXTRA_CA_CERTS) {
      const caRoot = this.listener.https.caRoot
      logger.warn(caRoot
        ? `Node does not read your system trust store, so requests to this server from Node will not trust its certificate.\n       Set \`NODE_EXTRA_CA_CERTS=${join(caRoot, 'rootCA.pem')}\` to fix that.`
        : 'Node does not read your system trust store, so requests to this server from Node will not trust its certificate.\n       Set `NODE_EXTRA_CA_CERTS` to the certificate authority that issued it, or install `mkcert` for a locally-trusted certificate.')
    }

    const kit = await loadKit(this.options.cwd)

    // Refusing a build-only builder before building beats reporting it after.
    const serverBuild = resolveServerBuild(kit, this.#currentNuxt)
    if (!serverBuild.hasDevServer) {
      throw new ActionableError(noDevServerMessage(serverBuild.label, false))
    }

    this.#progress.setPhase('types')
    // ensure tsconfigs exist before starting the dev server (vite relies on in the initialisation stage)
    const typesPromise = existsSync(join(this.#currentNuxt.options.buildDir, 'tsconfig.json'))
      ? kit.writeTypes(this.#currentNuxt).catch(console.error)
      : await kit.writeTypes(this.#currentNuxt).catch(console.error)

    await Promise.all([
      typesPromise,
      kit.buildNuxt(this.#currentNuxt),
    ])

    // A server builder defined inline describes itself only once it has built.
    if (this.options.captureUIEvents) {
      this.#emitStack(this.#currentNuxt)
    }

    if (!this.#currentNuxt.server) {
      throw new ActionableError(noDevServerMessage(serverBuild.label, true))
    }

    const distDir = join(this.#currentNuxt.options.buildDir, 'dist')
    await mkdir(distDir, { recursive: true })
    this.#fileChangeTracker.prime(distDir)
    this.#distWatcher = watch(distDir)
    this.#distWatcher.on('change', (_event, file: string) => {
      // do not restart if the directory has not been removed
      if (existsSync(distDir)) {
        return
      }
      if (!this.#fileChangeTracker.shouldEmitChange(resolve(distDir, file || ''))) {
        return
      }

      this.scheduleReload({ type: 'dist-removed' })
    })

    // A fresh instance compiles from cold again, so the first page render after
    // a reload is worth serialising just as much as the first one after startup.
    this.#warmup.rearm()

    if ('handler' in this.#currentNuxt.server) {
      this.#handler = this.#currentNuxt.server.handler as RequestListener
    }
    else if ('fetch' in this.#currentNuxt.server) {
      this.#handler = toNodeHandler(this.#currentNuxt.server.fetch) as RequestListener
    }
    else {
      this.#handler = toNodeListener(this.#currentNuxt.server.app)
    }

    const serverUrl = getAddressURL(addr, !!this.listener.https).replace(TRAILING_SLASH_RE, '')

    // Re-acquire if buildDir changed (nuxt.config edits can move it on reload);
    // otherwise just overwrite port/url in place.
    const currentBuildDir = this.#currentNuxt.options.buildDir
    if (this.#lockedBuildDir !== currentBuildDir) {
      this.#acquireDevLock(currentBuildDir)
    }
    updateLock(currentBuildDir, {
      command: 'dev',
      cwd: this.options.cwd,
      parentPid: devForkParentPid(),
      port: addr.port,
      hostname: addr.address,
      url: serverUrl,
      baseURL: resolveAppBaseURL(this.#currentNuxt.options.app?.baseURL),
    })

    this.#progress.setReady()
    void withErrorChannel(channel => channel.clearError())
    this.emit('ready', serverUrl)
  }

  async close(): Promise<void> {
    this.#closeWebSocketConnections()
    if (!this.#currentNuxt) {
      return
    }
    this.listener?.server.removeAllListeners('upgrade')
    if (!await settlesWithin(this.#currentNuxt.close(), DEV_SHUTDOWN_TIMEOUT_MS)) {
      logger.warn(`Nuxt \`close\` hooks did not finish within ${DEV_SHUTDOWN_TIMEOUT_MS / 1000}s. Continuing without waiting for them.`)
    }
  }

  /** Publish a startup or build failure to the channel. */
  async #publishError(error: unknown): Promise<ErrorReport | undefined> {
    let report: ErrorReport
    try {
      report = await createCliReport(error, {
        cwd: this.#rootDir(),
        workspaceDir: this.#currentNuxt?.options.workspaceDir,
      })
    }
    catch (reportError) {
      debug('Could not build a report for the error:', reportError)
      return undefined
    }
    if (this.#loadingFailure) {
      this.#loadingFailure.report = report
    }
    if (this.#ownsChannel) {
      try {
        const channel = await useErrorChannel(this.#errorChannelOptions())
        channel.setError(report)
      }
      catch (channelError) {
        debug('Could not publish the error to the channel:', channelError)
      }
    }
    return report
  }

  /** Release the lock file. Call only on final shutdown, not during reloads. */
  releaseLock(): void {
    const takenOverBy = this.#lockedBuildDir && getTakeoverPid(this.#lockedBuildDir)
    if (takenOverBy) {
      writeNotice(`Handed over to another \`nuxt dev\` (PID ${takenOverBy}).`)
    }
    this.#lockCleanup?.()
    this.#lockCleanup = undefined
    this.#lockedBuildDir = undefined
  }

  #acquireDevLock(buildDir: string): void {
    const lock = acquireLock(buildDir, {
      command: 'dev',
      cwd: this.options.cwd,
      parentPid: devForkParentPid(),
    }, {
      // During a handover the outgoing dev server still holds the lock until
      // this process is ready to serve.
      takeoverFrom: this.options.handoverFrom,
    })
    if (lock.existing) {
      throw new ActionableError(formatLockError(lock.existing))
    }
    // Swap atomically: install the new release before freeing the old one so
    // we're never unlocked in between.
    const previousRelease = this.#lockCleanup
    this.#lockCleanup = lock.release
    this.#lockedBuildDir = buildDir
    previousRelease?.()
  }

  /**
   * Requests handed to the outgoing Nitro handler are never answered once it is
   * torn down, so respond (or drop the socket) before swapping the handler out.
   */
  #settleInflightResponses(): void {
    const responses = [...this.#inflightResponses]
    this.#inflightResponses.clear()
    for (const res of responses) {
      if (res.writableEnded || res.destroyed) {
        continue
      }
      if (res.headersSent) {
        res.destroy()
        continue
      }
      void this.#renderLoadingScreen(res.req, res).catch(() => res.destroy())
    }
  }

  #closeWebSocketConnections(): void {
    for (const socket of this.#websocketConnections) {
      socket.destroy()
    }
    this.#websocketConnections.clear()
  }

  async #load(reload?: boolean, reason?: DevRestartReason): Promise<void> {
    // The previous dev process's dock and problem producers are gone with it.
    void withErrorChannel((channel) => {
      channel.setDevTools(false)
      channel.clearProblems()
    })
    this.#loadingMessage = reload
      ? formatRestartReason(reason, { rootDir: this.#cwd, link: false })
      : 'Starting Nuxt...'
    this.#handler = undefined
    this.#progress.start(this.#loadingMessage, !!reload)
    this.#settleInflightResponses()
    this.emit('loading', this.#loadingMessage)

    await this.close()

    const urls = this.listener.getURLs().map(({ url }) => url)

    try {
      // The changed config keys are only known once the config has been resolved,
      // so the reason is reported after loading rather than before.
      await this.#loadNuxtInstance(urls)
    }
    finally {
      if (reload) {
        this.#reportReload(withConfigKeys(reason, this.#changedConfigKeys))
      }
    }

    // A reload keeps the bound listener, so rebuild the `Host` allowlist from the new config.
    this.#syncAllowedHosts(this.#listenOptions)
    this.#persistDevServerHint(this.#resolveListenOptions().baseURL)

    await this.#initializeNuxt(!!reload)
  }

  #watchConfig(): void {
    this.#configWatcher = createConfigWatcher(
      this.#cwd,
      this.options.dotenv.fileName,
      file => this.emit('restart', {
        type: 'config',
        files: [file],
      }),
      (file) => {
        this.emit('change')
        this.scheduleReload({
          type: 'config',
          files: [file],
        })
      },
      getLocalLayerDirs(this.#currentNuxt?.options._layers ?? [], this.#cwd),
    )
  }
}

/** Whether anyone is watching this terminal, directly or through the panel. */
function isInteractive(): boolean {
  return !!process.stdout.isTTY || !!process.env.__NUXT_DEV_PIPED_TTY__
}

function resolveAppBaseURL(baseURL: string | undefined): string | undefined {
  return baseURL?.startsWith?.('./')
    ? baseURL.slice(1)
    : baseURL
}

function getAddressURL(addr: { address: string, port: number }, https: boolean) {
  const proto = https ? 'https' : 'http'
  let host = addr.address.includes(':')
    ? `[${addr.address}]`
    : addr.address
  if (host === '[::]') {
    host = 'localhost' // Fix issues with Docker networking
  }
  const port = addr.port || 3000
  return `${proto}://${host}:${port}/`
}

function resolveDevServerHTTPS(certificate: false | ResolvedCertificate): NuxtOptions['devServer']['https'] {
  if (!certificate) {
    return false
  }
  if (certificate.pfxPath) {
    return { pfx: certificate.pfxPath, passphrase: certificate.passphrase ?? '' }
  }
  return { key: certificate.key!, cert: certificate.cert! }
}

function dedupe<T>(values: T[]): T[] {
  return [
    ...new Set(values),
  ]
}

/** `devServer.allowedHosts`, which `@nuxt/schema` declares from Nuxt 4.7. */
interface DevServerAllowedHosts {
  allowedHosts?: true | string[]
}

/**
 * Config the CLI injects on behalf of the live listener.
 *
 * Everything returned here is confined to `vite.server` and `devServer`, which
 * Vite leaves out of its dependency optimiser hash. A port-derived or per-run
 * value anywhere else would re-optimise dependencies on every start.
 */
function resolveDevServerDefaults(listenOptions: { hostname?: string }, urls: string[] = []): Partial<NuxtConfig> {
  const defaultConfig: Partial<NuxtConfig> = {}

  if (urls && urls.length > 0) {
    defaultConfig.vite = {
      server: {
        allowedHosts: urls.map(u => new URL(u).hostname),
      },
    }
  }

  // defined hostname
  if (listenOptions.hostname) {
    defaultConfig.devServer = {
      cors: {
        origin: urls.map(u => new URL(u).origin),
      },
    }
    defaultConfig.vite = defu(defaultConfig.vite, {
      server: {
        allowedHosts: [listenOptions.hostname],
      },
    })
  }

  // Browser requests reach us through the portless proxy, so its origins have
  // to be allowed even when the server itself is bound to localhost.
  const portlessOrigins = resolvePortlessURLs().all
  if (portlessOrigins.length > 0) {
    defaultConfig.devServer = defu(defaultConfig.devServer, {
      cors: { origin: portlessOrigins },
    })
  }

  // `defu` concatenates arrays, so the hostname and the listener urls overlap.
  const allowedHosts = defaultConfig.vite?.server?.allowedHosts
  if (Array.isArray(allowedHosts)) {
    defaultConfig.vite!.server!.allowedHosts = dedupe(allowedHosts)
    defaultConfig.devServer = {
      ...defaultConfig.devServer,
      allowedHosts: dedupe(allowedHosts),
    } as NuxtConfig['devServer']
  }
  const corsOrigin = defaultConfig.devServer?.cors?.origin
  if (Array.isArray(corsOrigin)) {
    defaultConfig.devServer!.cors!.origin = [
      LOCALHOST_ORIGIN_RE,
      ...dedupe(corsOrigin),
    ]
  }

  return defaultConfig
}
