/* eslint-disable perfectionist/sort-imports -- `./force-tty` must be evaluated before anything that loads `std-env` or `consola` */
import type { NuxtConfig } from '@nuxt/schema'
import type { DevListenOverrides, Listener, ListenURL } from './listen'
import type { ProgressSnapshot } from '../utils/progress-snapshot'
import type { DevRestartReason } from './reason'
import type { DevReportSummary } from './error-channel'
import type { ServerLogEvent } from './log-channel'
import type { DevRequestSpan } from './span-channel'
import type { DevRequestEvent, DevRoutes, DevStack, NuxtDevContext, NuxtDevIPCMessage, NuxtParentIPCMessage } from './utils'

import process from 'node:process'

import './force-tty'

import { formatWithOptions } from 'node:util'
import { consola } from 'consola'
import defu from 'defu'
import { resolveDotenvFileNames } from '../utils/args'
import { configureProjectConsola, routeProcessWarnings } from '../utils/console'
import { overrideEnv } from '../utils/env.ts'
import { isRemotePeerError, isReportedError, KEEPS_PROCESS_ALIVE } from '../utils/errors'
import { debug } from '../utils/logger'
import { blankLineBefore, writeDirect } from '../utils/stdout'
import { startCpuProfile, stopCpuProfile } from '../utils/profile.ts'
import { openInspector } from './inspect'
import { closeErrorChannel, formatReportForTerminal } from './error-channel'
import { currentRequest } from './serving-state'
import { createPhaseReporter } from '../utils/phase-reporter'
import { NuxtDevServer } from './utils'

const start = Date.now()

const REQUEST_FLUSH_MS = 100
const REQUEST_BATCH_LIMIT = 200
/** A cold page load compiles hundreds of modules, each reported as a span. */
const SPAN_BATCH_LIMIT = 5000
const PENDING_REQUEST_BATCHES = 20
const PENDING_LOG_LIMIT = 500
const PENDING_REPORTS = 20

/**
 * How often a piped startup repeats the phase it is on, and the shortest gap
 * between two narration lines within one phase. A single phase can hold a
 * startup for tens of seconds, which is a long silence in a log file.
 */
const STARTUP_HEARTBEAT_MS = 2500

/**
 * A fan-out that replays to the first subscriber, keeping at most `limit`
 * values.
 *
 * The server logs, serves and reports routes while it loads, which is before
 * the caller of {@link initialize} has had a chance to subscribe.
 */
function createFeed<T>(limit: number) {
  const callbacks = new Set<(value: T) => void>()
  const pending: T[] = []
  return {
    emit(value: T): void {
      if (!callbacks.size) {
        pending.push(value)
        pending.splice(0, Math.max(0, pending.length - limit))
        return
      }
      for (const callback of callbacks) {
        callback(value)
      }
    },
    /** Forget values that are still waiting for a subscriber. */
    discard(match: (value: T) => boolean): void {
      pending.splice(0, pending.length, ...pending.filter(value => !match(value)))
    },
    subscribe(callback: (value: T) => void): void {
      callbacks.add(callback)
      for (const value of pending.splice(0)) {
        callback(value)
      }
    },
  }
}

function formatErrorMessage(error: unknown): string {
  if (isReportedError(error)) {
    return ''
  }
  return error instanceof Error
    ? error.toString()
    : 'Unhandled Rejection'
}

/**
 * Hand an unhandled rejection to the parent process and stop this one, unless
 * it is only a client that went away. That is traffic, not a crash, and the
 * session has to survive it.
 */
export function createRejectionHandler(report: (message: string) => void, stop: () => void): (reason: unknown) => void {
  return (reason: unknown) => {
    if (isRemotePeerError(reason)) {
      debug('Ignoring remote peer error:', reason)
      return
    }
    report(formatErrorMessage(reason))
    stop()
  }
}

interface InitializeOptions {
  data?: {
    overrides?: NuxtConfig
  }
  listenOverrides?: DevListenOverrides
  showBanner?: boolean
  /** Feed logs and request events to the interactive dev UI. */
  captureUIEvents?: boolean
  /**
   * Called with every startup progress snapshot, from before the first load
   * begins, so a UI can narrate startup as it happens rather than after.
   */
  onProgress?: (snapshot: ProgressSnapshot) => void
  /**
   * Called as soon as a socket is bound, milliseconds into startup, and again
   * with `confirmed` once the resolved config has agreed with the address.
   */
  onListening?: (info: { url: string, urls: ListenURL[], confirmed: boolean }) => void
}

class IPC {
  enabled = !!process.send && !process.title?.includes('vitest') && process.env.__NUXT__FORK
  #shutdown?: () => Promise<void>
  #closing?: Promise<void>

  constructor() {
    // only kill process if it is a fork
    if (this.enabled) {
      // The terminal delivers Ctrl-C to the whole process group, so this fork has to
      // run its own shutdown rather than being terminated mid-request.
      for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        process.once(signal, () => void this.close())
      }
      // Without a parent there is nobody to reap this process, and it may be
      // holding the dev server port or the inspector port. A shutdown that is
      // already running exits on its own once the `close` hooks have finished.
      process.once('disconnect', () => {
        if (!this.#closing) {
          process.exit(0)
        }
      })
      process.on('unhandledRejection', createRejectionHandler(
        message => this.send({ type: 'nuxt:internal:dev:rejection', message }),
        () => process.exit(),
      ))
    }
    process.on('message', async (message: NuxtParentIPCMessage) => {
      if (message.type === 'nuxt:internal:dev:context') {
        if (message.inspect) {
          await openInspector(message.inspect)
        }
        await initialize(message.context, { listenOverrides: message.listenOverrides })
      }
      else if (message.type === 'nuxt:internal:dev:shutdown') {
        await this.close()
      }
      else if (message.type === 'nuxt:internal:dev:resize') {
        process.env.__NUXT_DEV_COLUMNS__ = String(message.columns)
      }
    })
    this.send({ type: 'nuxt:internal:dev:fork-ready' })
  }

  /** Register the shutdown routine to run before this fork exits. */
  onShutdown(handler: () => Promise<void>): void {
    this.#shutdown = handler
  }

  /**
   * Run the dev server's `close` hooks to completion before exiting, so user code
   * (nitro plugins, database connections) can tear itself down.
   */
  close(): Promise<void> {
    this.#closing ??= (async () => {
      try {
        await this.#shutdown?.()
      }
      catch (error) {
        debug('Could not shut the dev server down cleanly:', error)
      }
      finally {
        process.exit(0)
      }
    })()
    return this.#closing
  }

  send<T extends NuxtDevIPCMessage>(message: T) {
    if (this.enabled) {
      process.send?.(message)
    }
  }
}

const ipc = new IPC()

// The parent's UI needs structured log events for the error badge and the log
// history, not just the formatted text it gets from the piped stdio. Forks
// never run `setupGlobalConsole`, so the date column and `console.*` wrapping
// are set up here to match what the parent does while it serves. The app's
// stdout is piped in here too, so a line it logs arrives this way as well as
// over the log channel; `raw` is what lets the UI pair the two.
if (ipc.enabled && process.env.__NUXT_DEV_PIPED_TTY__) {
  consola.options.formatOptions.date = false
  routeProcessWarnings(consola)
  consola.wrapAll()
  consola.addReporter({
    log(logObj) {
      const request = currentRequest()
      ipc.send({
        type: 'nuxt:internal:dev:log',
        level: logObj.level,
        logType: logObj.type,
        tag: logObj.tag || undefined,
        message: formatWithOptions({ colors: false }, ...logObj.args),
        origin: request ? 'runtime' : 'build',
        request: request?.label,
        requestId: request?.id,
        raw: true,
      })
    },
  })
}

interface InitializeReturn {
  listener: Listener
  close: () => Promise<void>
  /** Reload Nuxt in place, keeping the current listener. */
  reload: (reason?: DevRestartReason) => Promise<void>
  onReady: (callback: (address: string) => void) => void
  /** Called whenever the server starts loading Nuxt (initial load and in-place reloads). */
  onLoading: (callback: (message: string) => void) => void
  /** Called on every `ready`, unlike {@link onReady} which fires once. */
  onEachReady: (callback: () => void) => void
  /** Called with structured logs captured from the project's consola. */
  onLog: (callback: (log: ServerLogEvent) => void) => void
  /** Called with batches of served requests. */
  onRequests: (callback: (requests: DevRequestEvent[]) => void) => void
  /** Called with batches of spans the app timed while serving requests. */
  onSpans: (callback: (spans: DevRequestSpan[]) => void) => void
  /** Called with reports the app forwarded, rendered for a terminal. */
  onReport: (callback: (report: DevReportSummary) => void) => void
  /** Called when the app reports that its error has gone. */
  onReportClear: (callback: (id?: string) => void) => void
  /** Called when a server-side rebuild starts and finishes. */
  onBuilding: (callback: (building: boolean) => void) => void
  /** Called whenever the app's routes are (re)discovered. */
  onRoutes: (callback: (routes: DevRoutes) => void) => void
  /** Called with the builders the app uses, each time Nuxt loads. */
  onStack: (callback: (stack: DevStack) => void) => void
  /** Called the first time a watched file changes, before Nuxt reloads. */
  onFileChange: (callback: () => void) => void
  onRestart: (callback: (reason?: DevRestartReason) => void) => void
}

export async function initialize(devContext: NuxtDevContext, ctx: InitializeOptions = {}): Promise<InitializeReturn> {
  overrideEnv('development')

  await configureProjectConsola(devContext.cwd)

  const profileArg = devContext.args.profile
  const profiling = profileArg !== undefined
  const perfValue = profileArg === 'verbose'
    ? true
    : profiling ? 'quiet' : undefined
  const perfOverrides = perfValue
    ? {
        debug: { perf: perfValue },
      } as NuxtConfig
    : {}

  if (profiling) {
    await startCpuProfile()
  }

  // A piped fork captures for the parent's UI; otherwise the caller decides.
  const captureUIEvents = ipc.enabled
    ? !!process.env.__NUXT_DEV_PIPED_TTY__
    : !!ctx.captureUIEvents

  const devServer = new NuxtDevServer({
    cwd: devContext.cwd,
    overrides: defu(
      ctx.data?.overrides,
      // defu lets an empty array win over a string `extends` from nuxt.config, which drops the layer
      (devContext.args.extends?.length
        ? { extends: devContext.args.extends } satisfies NuxtConfig
        : {}) as NuxtConfig,
      perfOverrides,
    ),
    logLevel: devContext.args.logLevel as 'silent' | 'info' | 'verbose',
    clear: devContext.args.clear,
    dotenv: {
      cwd: devContext.cwd,
      fileName: resolveDotenvFileNames(devContext.args.dotenv),
    },
    envName: devContext.args.envName,
    showBanner: ctx.showBanner !== false && !ipc.enabled,
    listenOverrides: ctx.listenOverrides,
    handoverFrom: devContext.handoverFrom,
    captureUIEvents,
    // The process that forked this one owns the terminal.
    accessNotice: ipc.enabled
      ? notice => ipc.send({ type: 'nuxt:internal:dev:access', notice })
      : undefined,
  })

  let address: string

  if (ipc.enabled) {
    devServer.on('loading:error', (_error) => {
      ipc.send({
        type: 'nuxt:internal:dev:loading:error',
        error: {
          message: _error.message,
          stack: _error.stack,
          name: _error.name,
          code: 'code' in _error
            ? _error.code
            : undefined,
        },
      })
    })
    devServer.on('loading', (message) => {
      ipc.send({ type: 'nuxt:internal:dev:loading', message })
    })
    devServer.on('restart', (reason) => {
      ipc.send({ type: 'nuxt:internal:dev:restart', reason })
    })
    devServer.on('ready', (payload) => {
      ipc.send({ type: 'nuxt:internal:dev:ready', address: payload })
    })
  }
  else {
    devServer.on('ready', (payload) => {
      address = payload
    })
  }

  const logs = createFeed<ServerLogEvent>(PENDING_LOG_LIMIT)
  const requests = createFeed<DevRequestEvent[]>(PENDING_REQUEST_BATCHES)
  const spans = createFeed<DevRequestSpan[]>(PENDING_REQUEST_BATCHES)
  const routes = createFeed<DevRoutes>(1)
  const stack = createFeed<DevStack>(1)
  const building = createFeed<boolean>(0)
  const reports = createFeed<DevReportSummary>(PENDING_REPORTS)
  const reportsCleared = createFeed<string | undefined>(0)

  // The app stops printing once the CLI owns the channel, so exactly one of
  // these shows the report.
  devServer.on('report', (report) => {
    if (ipc.enabled) {
      ipc.send({ type: 'nuxt:internal:dev:report', report })
    }
    else {
      reports.emit(report)
    }
    // Verbatim: the rendering carries its own marker and colours.
    if (!captureUIEvents) {
      writeDirect(`${blankLineBefore()}${formatReportForTerminal(report)}\n`)
    }
  })
  devServer.on('report:clear', (id) => {
    if (ipc.enabled) {
      ipc.send({ type: 'nuxt:internal:dev:report:clear', id })
    }
    else {
      reports.discard(report => id === undefined || report.id === id)
      reportsCleared.emit(id)
    }
  })

  let closeLogChannel: (() => void) | undefined
  let closeSpanChannel: (() => void) | undefined
  if (captureUIEvents) {
    const { openDevLogChannel } = await import('./log-channel')
    closeLogChannel = openDevLogChannel((log) => {
      if (ipc.enabled) {
        ipc.send({ type: 'nuxt:internal:dev:log', ...log })
        return
      }
      logs.emit(log)
    })

    const { openDevSpanChannel } = await import('./span-channel')
    let spanBatch: DevRequestSpan[] = []
    let spanTimer: NodeJS.Timeout | undefined
    const pushSpan = (span: DevRequestSpan) => {
      spanBatch.push(span)
      if (spanBatch.length > SPAN_BATCH_LIMIT) {
        spanBatch.shift()
      }
      spanTimer ??= setTimeout(() => {
        spanTimer = undefined
        const flushed = spanBatch
        spanBatch = []
        if (ipc.enabled) {
          ipc.send({ type: 'nuxt:internal:dev:spans', spans: flushed })
          return
        }
        spans.emit(flushed)
      }, REQUEST_FLUSH_MS)
      spanTimer.unref?.()
    }
    closeSpanChannel = openDevSpanChannel(pushSpan)
    devServer.on('span', pushSpan)

    devServer.on('building', (value) => {
      if (ipc.enabled) {
        ipc.send({ type: 'nuxt:internal:dev:building', building: value })
        return
      }
      building.emit(value)
    })

    devServer.on('stack', (payload) => {
      if (ipc.enabled) {
        ipc.send({ type: 'nuxt:internal:dev:stack', payload })
        return
      }
      stack.emit(payload)
    })

    devServer.on('routes', (payload) => {
      if (ipc.enabled) {
        ipc.send({ type: 'nuxt:internal:dev:routes', payload })
        return
      }
      routes.emit(payload)
    })

    // A dev server serves a request per module on a cold page load, so requests
    // are batched rather than sent one IPC message at a time.
    let batch: DevRequestEvent[] = []
    let flushTimer: NodeJS.Timeout | undefined
    devServer.on('request', (event) => {
      batch.push(event)
      if (batch.length > REQUEST_BATCH_LIMIT) {
        batch.shift()
      }
      flushTimer ??= setTimeout(() => {
        flushTimer = undefined
        const flushed = batch
        batch = []
        if (!flushed.length) {
          return
        }
        if (ipc.enabled) {
          ipc.send({ type: 'nuxt:internal:dev:requests', requests: flushed })
          return
        }
        requests.emit(flushed)
      }, REQUEST_FLUSH_MS)
      flushTimer.unref?.()
    })
  }
  // The parent reports progress, and a render in flight is all this fork has
  // to report between being ready and having answered.
  if (ipc.enabled) {
    let reported: string | undefined
    devServer.progress.onUpdate(({ status, pending, serving }) => {
      const rendering = status === 'ready'
        ? pending
        : undefined
      if (rendering?.label === reported) {
        return
      }
      reported = rendering?.label
      // Whether this is the render everything is waiting for is the fork's to
      // know: the parent only sees that a request is in flight.
      ipc.send({ type: 'nuxt:internal:dev:rendering', pending: rendering, awaiting: !serving })
    })
  }
  if (ctx.onProgress) {
    devServer.progress.onUpdate(ctx.onProgress)
  }
  if (ctx.onListening) {
    devServer.on('listening', info => ctx.onListening!(info))
  }

  // With the interactive UI the panel owns the terminal and reports startup
  // itself, so the transient reporter line would only fight it for the screen.
  const reporter = devContext.args.logLevel === 'silent' || ipc.enabled || ctx.captureUIEvents
    ? undefined
    : createPhaseReporter({ heartbeat: STARTUP_HEARTBEAT_MS })
  const unsubscribeProgress = reporter && devServer.progress.onUpdate(reporter.update)
  if (reporter) {
    // The URL block is printed as soon as the socket is bound, which on a large
    // project is a screenful of build output above the summary.
    devServer.on('listening', ({ url }) => reporter.setURL(url))
  }
  const stopReporting = () => {
    unsubscribeProgress?.()
    reporter?.stop()
  }

  let closePromise: Promise<void> | undefined

  const close = () => {
    closePromise ??= (async () => {
      closeLogChannel?.()
      closeSpanChannel?.()
      devServer.shutdown()
      try {
        await Promise.all([
          devServer.listener?.close(),
          devServer.close(),
        ])
      }
      finally {
        devServer.progress.close()
        await closeErrorChannel()
        devServer.releaseLock()
      }
    })()
    return closePromise
  }

  try {
    await devServer.init()
  }
  catch (error) {
    await close().catch(closeError => debug('Could not close the dev server after a failed start:', closeError))
    throw error
  }
  finally {
    // Nuxt being ready ends startup for this process but not for whoever is
    // waiting on the first page, so the reporter stays subscribed to narrate
    // it. Any state other than ready-but-not-serving has nothing left to wait
    // for.
    const snapshot = devServer.progress.snapshot
    if (!reporter || snapshot?.status !== 'ready' || snapshot.serving) {
      stopReporting()
    }
    else {
      const unsubscribeServing = devServer.progress.onUpdate((snapshot) => {
        if (snapshot.serving || snapshot.status === 'error') {
          unsubscribeServing()
          stopReporting()
        }
      })
    }
  }

  if (process.env.DEBUG) {
    // eslint-disable-next-line no-console
    console.debug(`Dev server (internal) initialized in ${Date.now() - start}ms`)
  }

  if (profiling) {
    for (const signal of [
      'exit',
      'SIGTERM' /* Graceful shutdown */,
      'SIGINT' /* Ctrl-C */,
      'SIGQUIT' /* Ctrl-\ */,
    ] as const) {
      process.once(signal, () => stopCpuProfile(devContext.cwd, 'dev'))
    }
  }

  const armRestart = createRestartHook(devServer)

  ipc.onShutdown(close)

  return {
    listener: devServer.listener,
    reload: (reason?: DevRestartReason) => devServer.load(true, reason),
    close,
    onReady: (callback: (address: string) => void) => {
      if (address) {
        callback(address)
      }
      else {
        devServer.once('ready', payload => callback(payload))
      }
    },
    onLoading: (callback: (message: string) => void) => {
      devServer.on('loading', callback)
    },
    onEachReady: (callback: () => void) => {
      devServer.on('ready', () => callback())
    },
    onLog: logs.subscribe,
    onRequests: requests.subscribe,
    onSpans: spans.subscribe,
    onBuilding: building.subscribe,
    onReport: reports.subscribe,
    onReportClear: reportsCleared.subscribe,
    onRoutes: routes.subscribe,
    onStack: stack.subscribe,
    onFileChange: (callback: () => void) => {
      devServer.once('change', callback)
    },
    onRestart: armRestart,
  }
}

interface RestartSource {
  once: (event: 'restart', handler: (reason?: DevRestartReason) => void) => void
  off: (event: 'restart', handler: (reason?: DevRestartReason) => void) => void
}

/**
 * Connect the triggers for a hard restart (an explicit `restart` event, and
 * errors that leave this process unable to serve) to a single callback, which
 * fires at most once per arming. Re-arming after a restart that could not be
 * completed swaps the callback in without stacking another set of listeners.
 */
export function createRestartHook(source: RestartSource): (callback: (reason?: DevRestartReason) => void) => void {
  let callback: ((reason?: DevRestartReason) => void) | undefined
  let fired = false
  let armed = false

  function restart(reason?: DevRestartReason) {
    if (fired) {
      return
    }
    fired = true
    armed = false
    // An error-triggered restart leaves the `restart` listener in place, since
    // `once` only removes it when the event itself fires.
    source.off('restart', restart)
    process.off('uncaughtException', restartOnError)
    process.off('unhandledRejection', restartOnError)
    callback?.(reason)
  }

  function restartOnError(error: unknown) {
    if (isRemotePeerError(error)) {
      debug('Ignoring remote peer error:', error)
      return
    }
    restart({
      type: 'error',
      message: formatErrorMessage(error),
    })
  }
  restartOnError[KEEPS_PROCESS_ALIVE] = true

  return (next: (reason?: DevRestartReason) => void) => {
    callback = next
    fired = false
    if (armed) {
      return
    }
    armed = true
    source.once('restart', restart)
    process.on('uncaughtException', restartOnError)
    process.on('unhandledRejection', restartOnError)
  }
}
