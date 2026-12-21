import type { ParsedArgs } from 'citty'
import type { HTTPSOptions } from '../dev/cert'
import type { DevListenOverrides } from '../dev/listen'
import type { ActiveFork } from '../dev/pool'
import type { DevRestartReason } from '../dev/reason'
import type { DevUIController } from '../dev/tui/controller'
import type { NuxtDevContext } from '../dev/utils'
import type { ProgramStatus } from '../utils/program-status'
import type { ProgressSnapshot } from '../utils/progress-snapshot'

import process from 'node:process'

import { defineCommand } from 'citty'

import { isBun, isTest } from 'std-env'
import { satisfies } from 'verkit'

import { retireAccessNotices, showAccessNotice } from '../dev/access/notify'
import { closeInspector, openInspector, resolveInspectOptions } from '../dev/inspect'
import { isReusePortSupported, parsePort } from '../dev/listen'
import { ForkPool } from '../dev/pool'
import { preflight } from '../dev/preflight'
import { formatRestartReason } from '../dev/reason'
import { devShortcutContext } from '../dev/shortcut-context'
import { handleShutdownSignals } from '../dev/shutdown'
import { formatTakeoverRefusal, takeOverServer } from '../dev/takeover'
import { beginDevUI, setupDevUI, teardownDevUI } from '../dev/tui/controller'
import { replaceCwdArg } from '../utils/args'
import { resolveLockDir } from '../utils/dev-server'
import { debug, logger } from '../utils/logger'
import { resolveRootDir } from '../utils/paths'
import { firstErrorLine, reportProgramStatus } from '../utils/program-status'
import { READY_MESSAGE } from '../utils/progress-snapshot'
import { startupElapsedMs } from '../utils/startup-clock'
import { dotEnvArgs, envNameArgs, extendsArgs, logLevelArgs, profileArgs, rootDirArgs } from './_shared'

const startTime: number | undefined = Date.now()

const forkSupported = !isTest && (!isBun || isBunForkSupported())

const command = defineCommand({
  meta: {
    name: 'dev',
    description: 'Run Nuxt development server',
  },
  args: {
    ...rootDirArgs,
    ...logLevelArgs,
    ...dotEnvArgs,
    ...envNameArgs,
    ...extendsArgs,
    'inspect': {
      type: 'boolean',
      description: 'Enable the Node.js inspector for server code (`--inspect=[host:]port`), and for the CLI process on the next port',
    },
    'inspect-brk': {
      type: 'boolean',
      description: 'Like `--inspect`, and wait for a debugger to attach to the CLI process before loading Nuxt (`--inspect-brk=[host:]port`)',
    },
    'tui': {
      type: 'boolean',
      description: 'Interactive terminal UI (pinned status panel, folded logs and single-key shortcuts)',
      negativeDescription: 'Disable the interactive terminal UI and stream logs instead',
      default: true,
    },
    'clear': {
      type: 'boolean',
      description: 'Clear console on restart',
      default: false,
    },
    'fork': {
      type: 'boolean',
      description: 'Serve the app from a forked child process (on by default wherever the runtime supports it)',
      negativeDescription: 'Disable forked mode',
      default: forkSupported,
      alias: ['f'],
    },
    'port': {
      type: 'string',
      description: 'Port to listen on (default: `NUXT_PORT || NITRO_PORT || PORT || nuxtOptions.devServer.port`)',
      valueHint: 'port',
      alias: ['p'],
    },
    'takeover': {
      type: 'boolean',
      description: 'Stop a dev server already running on this project and take its place',
      negativeDescription: 'Never stop a dev server already running on this project',
    },
    'strictPort': {
      type: 'boolean',
      description: 'Exit if the requested port is unavailable instead of using another one',
      default: false,
    },
    'host': {
      type: 'string',
      description: 'Host to listen on (default: `NUXT_HOST || NITRO_HOST || HOST || nuxtOptions.devServer?.host`)',
      valueHint: 'host',
      alias: ['h'],
    },
    'open': {
      type: 'boolean',
      description: 'Open the URL in the browser',
      alias: ['o'],
      default: false,
    },
    'open.url': {
      type: 'string',
      description: 'Path or URL to open instead of the dev server root',
      valueHint: 'url|path',
    },
    'clipboard': {
      type: 'boolean',
      description: 'Copy the URL to the clipboard',
      default: false,
    },
    'qr': {
      type: 'boolean',
      description: 'Print a QR code for the public URL (enabled by default when one is available)',
    },
    'tunnel': {
      type: 'boolean',
      description: 'Expose the server via a Cloudflare quick tunnel',
    },
    'public': {
      type: 'boolean',
      description: 'Listen on all network interfaces and let any host and any client connect, without access control',
    },
    'publicURL': {
      type: 'string',
      description: 'Public URL to display (used for QR code and clipboard)',
      valueHint: 'url',
    },
    'https': {
      type: 'boolean',
      description: 'Enable HTTPS with a locally-trusted development certificate',
    },
    'https.cert': {
      type: 'string',
      description: 'Path to TLS certificate',
      valueHint: 'path',
    },
    'https.key': {
      type: 'string',
      description: 'Path to TLS key',
      valueHint: 'path',
    },
    'https.pfx': {
      type: 'string',
      description: 'Path to PKCS#12 (.p12/.pfx) keystore',
      valueHint: 'path',
    },
    'https.passphrase': {
      type: 'string',
      description: 'Passphrase for the TLS key or keystore',
      valueHint: 'passphrase',
    },
    'https.validityDays': {
      type: 'string',
      description: 'Validity in days for a generated self-signed certificate',
      valueHint: 'days',
    },
    'https.domains': {
      type: 'string',
      description: 'Domain for a generated certificate. Can be repeated, or given as a comma-separated list.',
      valueHint: 'domain',
      multiple: true,
    },
    ...profileArgs,
    'sslCert': {
      type: 'string',
      description: '(DEPRECATED) Use `--https.cert` instead.',
      hidden: true,
    },
    'sslKey': {
      type: 'string',
      description: '(DEPRECATED) Use `--https.key` instead.',
      hidden: true,
    },
  },
  async run(ctx) {
    const requestedCwd = resolveRootDir(ctx.args)
    const cwd = await beforeServing(() => preflight({ cwd: requestedCwd }))
    if (cwd !== requestedCwd) {
      replaceCwdArg(ctx.rawArgs, cwd, requestedCwd)
    }

    const listenOverrides = resolveListenOverrides(ctx.args)

    const buildDir = await beforeServing(() => resolveLockDir(cwd))

    const takeover = await beforeServing(() => takeOverServer(buildDir, {
      requestedPort: parsePort(listenOverrides.port),
      takeover: ctx.args.takeover,
      open: listenOverrides.open,
      openURL: listenOverrides.openURL,
    }))
    if (takeover.action === 'refused') {
      const refusal = formatTakeoverRefusal(takeover.existing, takeover.reason)
      await teardownDevUI()
      reportProgramStatus({ state: 'error', message: refusal })
      logger.error(refusal)
      process.exit(1)
    }
    if (takeover.action === 'opened') {
      await teardownDevUI()
      process.exit(0)
    }
    if (takeover.action === 'start-anyway') {
      process.env.NUXT_IGNORE_LOCK = '1'
    }
    if (takeover.action === 'taken') {
      listenOverrides.port = takeover.port
    }

    // `--profile` takes an optional value, so its presence rather than its
    // truthiness is what says the profiler was asked for.
    const profiling = ctx.args.profile !== undefined

    // With `SO_REUSEPORT` an incoming fork can bind the port before this process
    // releases it, so a hard restart never leaves the port unserved.
    const reusePort = ctx.args.fork && !profiling && await isReusePortSupported()
    listenOverrides.reusePort = reusePort

    // The inspector belongs to whichever process is currently serving the app:
    // this one until a hard restart hands over to a fork.
    const inspect = resolveInspectOptions(ctx.rawArgs)
    if (inspect) {
      await openInspector(inspect)
    }

    const clearCaches = async () => {
      const { clearDevCaches } = await import('../utils/nuxt')
      return clearDevCaches(cwd, buildDir)
    }

    // Nuxt, Nitro and Vite all print while they load, so the panel takes the
    // terminal before any of them get the chance.
    const uiOptions = {
      flag: ctx.args.tui,
      inspect: !!inspect,
      cwd,
      startTime,
    }
    const session = await beginDevUI(uiOptions)
    const ui = !!session
    const plainStatus = ui
      ? undefined
      : createPlainDevStatus()
    if (ui) {
      // The panel carries the URL block and the banner itself.
      listenOverrides.showURL = false
    }

    const { context: shortcutContext, attach: attachServer, provide } = devShortcutContext()
    provide({ clearCaches })
    const startingUI = ui
      ? await setupDevUI(shortcutContext, { ...uiOptions, enabled: true })
      : undefined
    handleShutdownSignals(() => shortcutContext.close())

    // Evaluating the dev server's graph blocks the loop; let the panel answer
    // anything already typed first.
    await new Promise(resolve => setImmediate(resolve))
    const { initialize } = await import('../dev')

    const started = await initialize({
      cwd,
      args: ctx.args,
      handoverFrom: takeover.action === 'taken'
        ? takeover.pid
        : undefined,
    }, {
      data: ctx.data,
      listenOverrides,
      showBanner: !ui,
      captureUIEvents: ui,
      onProgress: session
        ? snapshot => session.reportProgress(snapshot)
        : snapshot => plainStatus?.reportProgress(snapshot),
      onListening: session
        ? info => session.reportListening(info)
        : info => plainStatus?.reportListening(info),
    }).catch((error: unknown) => {
      // The panel is mid-startup and holding the terminal, so it has to give it
      // back before the error is printed under it.
      session?.teardown()
      reportProgramStatus({
        state: 'error',
        message: firstErrorLine(error, 'Failed to start dev server'),
      })
      throw error
    })

    const { listener, close, reload, onRestart, onReady, onLoading, onEachReady, onLog, onRequests, onSpans, onRoutes, onStack, onBuilding, onReport, onReportClear, onFileChange } = started

    /** Feed the dev UI from the server running in this process. */
    function attachDevUI(devUI: DevUIController): DevUIController {
      onLoading(message => devUI.setStatus('building', message))
      onEachReady(() => devUI.setStatus('ready'))
      onBuilding(building => devUI.setStatus(building ? 'building' : 'ready'))
      onLog(log => devUI.pushServerLog(log))
      onRequests(requests => devUI.pushRequests(requests))
      onSpans(spans => devUI.pushSpans(spans))
      onReport(report => devUI.pushReport(report))
      onReportClear(id => devUI.clearReport(id))
      onRoutes(payload => devUI.setRoutes(payload))
      onStack(payload => devUI.setStack(payload))
      return devUI
    }

    // Disable forking when profiling to capture all activity in one process
    if (!ctx.args.fork || profiling) {
      attachServer({
        listener,
        close,
        onReady,
        restart: () => reload({ type: 'shortcut' }),
      })
      const baseUI = startingUI ?? await setupDevUI(shortcutContext, { ...uiOptions, enabled: ui })
      attachDevUI(plainStatus
        ? plainStatus.wrap(baseUI)
        : baseUI)
      return {
        listener,
        close,
      }
    }

    const pool = new ForkPool({
      rawArgs: ctx.rawArgs,
      poolSize: resolveForkPoolSize(),
      // This process has already opened the browser; a fork taking over must not.
      listenOverrides: { ...listenOverrides, open: false, openURL: undefined },
      inspect,
      pipeOutput: ui,
    })

    onReady((_address) => {
      if (startTime) {
        debug(`Dev server ready for connections in ${startupElapsedMs(startTime)}ms`)
      }
    })

    // Warming costs a whole extra Node process, so wait until the user shows
    // signs of editing the project rather than paying for it on every `nuxt dev`.
    onFileChange(() => {
      pool.startWarming()
    })

    attachServer({
      listener,
      close: () => closeAll(),
      onReady,
      restart: () => restart({ type: 'shortcut' }),
    })
    const baseUI = startingUI ?? await setupDevUI(shortcutContext, { ...uiOptions, enabled: ui })
    const devUI = attachDevUI(plainStatus
      ? plainStatus.wrap(baseUI)
      : baseUI)
    // Whatever is serving the app right now: this process, then each fork in turn.
    let closeCurrent = close
    let currentPid = process.pid
    let forks = 0
    let currentNoticeSource: string | undefined

    // A hard restart can be asked for from several places at once (the config
    // watcher, the `r` shortcut, and the fork that is currently serving), and two
    // overlapping handovers would both bind the port and then race over which one
    // is recorded as current.
    let inFlight: Promise<void> | undefined
    let pendingReason: { reason?: DevRestartReason } | undefined

    function restartWithFork(reason?: DevRestartReason): Promise<void> {
      if (inFlight) {
        pendingReason = { reason }
        return inFlight
      }
      inFlight = replaceWithFork(reason).finally(() => {
        inFlight = undefined
        const pending = pendingReason
        pendingReason = undefined
        if (pending) {
          void restartWithFork(pending.reason)
        }
      })
      return inFlight
    }

    async function replaceWithFork(reason?: DevRestartReason) {
      const explanation = formatRestartReason(reason, { rootDir: cwd, hard: true })
      logger.info(explanation)
      devUI.setStatus('restarting', explanation)
      // The process that was rendering is about to be replaced, and it may not
      // live long enough to say that its request has gone.
      devUI.setRendering(undefined)

      // The inspector port cannot be shared, so the handover has to stay
      // serialised whenever the inspector is open.
      const handover = reusePort && !inspect

      const context: NuxtDevContext = {
        cwd,
        args: ctx.args,
        handoverFrom: handover ? currentPid : undefined,
      }

      if (!handover) {
        await Promise.all([
          closeCurrent(),
          inspect
            ? closeInspector()
            : undefined,
        ])
      }

      let serving = false
      let fork: ActiveFork | undefined
      const noticeSource = String(++forks)
      try {
        fork = await pool.getFork(context, {
          listenOverrides: handover
            ? { port: listener.address.port, handover: true }
            : undefined,
          onMessage: (message) => {
            if (message.type === 'nuxt:internal:dev:log') {
              devUI.pushServerLog(message)
            }
            else if (message.type === 'nuxt:internal:dev:requests') {
              devUI.pushRequests(message.requests)
            }
            else if (message.type === 'nuxt:internal:dev:spans') {
              devUI.pushSpans(message.spans)
            }
            else if (message.type === 'nuxt:internal:dev:report') {
              devUI.pushReport(message.report)
            }
            else if (message.type === 'nuxt:internal:dev:report:clear') {
              devUI.clearReport(message.id)
            }
            else if (message.type === 'nuxt:internal:dev:routes') {
              devUI.setRoutes(message.payload)
            }
            else if (message.type === 'nuxt:internal:dev:stack') {
              devUI.setStack(message.payload)
            }
            else if (message.type === 'nuxt:internal:dev:building') {
              devUI.setStatus(message.building ? 'building' : 'ready')
            }
            else if (message.type === 'nuxt:internal:dev:rendering') {
              devUI.setRendering(message.pending, message.awaiting)
            }
            else if (message.type === 'nuxt:internal:dev:access') {
              showAccessNotice(message.notice, noticeSource)
            }
            else if (message.type === 'nuxt:internal:dev:ready' || message.type === 'nuxt:internal:dev:loading:error') {
              serving = true
              if (message.type === 'nuxt:internal:dev:ready' && startTime) {
                debug(`Dev server ready for connections in ${startupElapsedMs(startTime)}ms`)
              }
              if (message.type === 'nuxt:internal:dev:ready') {
                devUI.setStatus('ready')
              }
            }
            else if (message.type === 'nuxt:internal:dev:loading' && serving) {
              devUI.setStatus('building')
            }
            else if (!serving) {
              // Failures before the fork serves anything are handled below, which
              // leaves the outgoing server in place.
            }
            else if (message.type === 'nuxt:internal:dev:restart') {
              void restartWithFork(message.reason)
            }
            else if (message.type === 'nuxt:internal:dev:rejection') {
              void restartWithFork({ type: 'error', message: message.message })
            }
          },
        })
        await fork.serving
      }
      catch (error) {
        retireAccessNotices(noticeSource)
        await fork?.close()
        const detail = error instanceof Error
          ? error.message
          : String(error)
        if (!handover) {
          // The outgoing server is already closed, so there is nothing left to
          // serve the app and no watcher left to trigger another attempt.
          session?.teardown()
          reportProgramStatus({ state: 'error', message: `Could not restart the dev server: ${detail}` })
          logger.error(`Could not restart the dev server: ${detail}`)
          process.exit(1)
        }
        logger.error(`Could not restart the dev server, keeping the current one: ${detail}`)
        devUI.settleRestart()
        onRestart(restart)
        return
      }

      serving = true
      devUI.setStatus('ready')
      fork.promote()
      retireAccessNotices(currentNoticeSource)
      currentNoticeSource = noticeSource
      const closePrevious = handover ? closeCurrent : undefined
      closeCurrent = fork.close
      currentPid = fork.pid ?? currentPid
      await closePrevious?.()
    }

    async function restart(reason?: DevRestartReason) {
      await restartWithFork(reason)
    }

    onRestart(restart)

    async function closeAll() {
      if (closeCurrent !== close) {
        await closeCurrent()
      }
      await close()
    }

    return {
      close: closeAll,
    }
  },
})

export default command

// --- Internal ---

type ArgsT = Exclude<
  Awaited<typeof command.args>,
  undefined | ((...args: unknown[]) => unknown)
>

/** Run work that must succeed before there is a server, freeing the terminal if it does not. */
async function beforeServing<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  }
  catch (error) {
    await teardownDevUI()
    reportProgramStatus({
      state: 'error',
      message: firstErrorLine(error, 'Failed to start dev server'),
    })
    throw error
  }
}

/** Report the dev server's state to the terminal while the panel is not running. */
export function createPlainDevStatus() {
  let localURL: string | undefined
  /** The state of the server's last load, with `idle` standing for the local URL. */
  let load: ProgramStatus | undefined
  let restarting: string | undefined
  let reported: { id?: string, message: string } | undefined
  let rendering: string | undefined

  function resolveStatus(): ProgramStatus | undefined {
    if (restarting !== undefined) {
      return { state: 'working', message: restarting }
    }
    if (reported) {
      return { state: 'error', message: reported.message }
    }
    if (load?.state !== 'idle') {
      return load
    }
    if (rendering) {
      return { state: 'working', message: `Rendering ${rendering}` }
    }
    return { state: 'idle', message: localURL ?? 'Ready' }
  }

  function sync(): void {
    const status = resolveStatus()
    if (status) {
      reportProgramStatus(status)
    }
  }

  return {
    reportListening(info: { urls: Array<{ url: string }> }) {
      localURL = info.urls[0]?.url ?? localURL
      sync()
    },
    reportProgress(snapshot: ProgressSnapshot) {
      if (snapshot.status === 'error') {
        load = { state: 'error', message: snapshot.error?.message || 'Error' }
      }
      else if (snapshot.status !== 'loading' && snapshot.pending) {
        load = { state: 'working', message: `Rendering ${snapshot.pending.label}` }
      }
      else if (snapshot.status === 'loading' || (!snapshot.serving && snapshot.message !== READY_MESSAGE)) {
        load = {
          state: 'working',
          progress: Math.round(snapshot.progress * 100),
          message: snapshot.message,
        }
      }
      else {
        load = { state: 'idle' }
      }
      sync()
    },
    wrap(controller: DevUIController): DevUIController {
      return {
        ...controller,
        setStatus(next, note) {
          controller.setStatus(next, note)
          restarting = next === 'restarting'
            ? note || 'Restarting dev server'
            : undefined
          if (next === 'ready') {
            reported = undefined
            load = { state: 'idle' }
          }
          else if (next === 'error') {
            load = { state: 'error', message: note || 'Error' }
          }
          else if (next !== 'restarting') {
            load = { state: 'working', message: note || 'Compiling changes' }
          }
          sync()
        },
        settleRestart() {
          controller.settleRestart()
          restarting = undefined
          sync()
        },
        pushReport(report) {
          controller.pushReport(report)
          reported = {
            id: report.id,
            message: firstErrorLine(report.message, 'Error'),
          }
          sync()
        },
        clearReport(id) {
          controller.clearReport(id)
          if (id !== undefined && id !== reported?.id) {
            return
          }
          reported = undefined
          sync()
        },
        setRendering(pending, awaiting) {
          controller.setRendering(pending, awaiting)
          rendering = pending?.label
          sync()
        },
      }
    },
  }
}

function resolveForkPoolSize(): number | undefined {
  const raw = process.env.NUXT_DEV_FORK_POOL_SIZE
  if (!raw) {
    return undefined
  }
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 0) {
    logger.warn(`Ignoring invalid \`NUXT_DEV_FORK_POOL_SIZE=${raw}\`; expected a non-negative integer.`)
    return undefined
  }
  return parsed
}

export function parsePositiveInteger(value: string | undefined): number | undefined {
  const parsed = Number(value)
  if (!value || !Number.isInteger(parsed) || parsed <= 0) {
    if (value) {
      logger.warn(`Ignoring invalid \`--https.validityDays=${value}\`; expected a positive number of days.`)
    }
    return undefined
  }
  return parsed
}

export function resolveListenOverrides(args: ParsedArgs<ArgsT>): DevListenOverrides {
  const httpsOptions: HTTPSOptions = {
    cert: args['https.cert']
      || args.sslCert
      || process.env.NUXT_SSL_CERT
      || process.env.NITRO_SSL_CERT
      || undefined,
    key: args['https.key']
      || args.sslKey
      || process.env.NUXT_SSL_KEY
      || process.env.NITRO_SSL_KEY
      || undefined,
    pfx: args['https.pfx'] || undefined,
    passphrase: args['https.passphrase'] || undefined,
    validityDays: parsePositiveInteger(args['https.validityDays']),
    domains: args['https.domains']?.flatMap(value => value.split(',')).map(domain => domain.trim()).filter(Boolean),
  }

  const host = (args.host as string | boolean | undefined)
    ?? (process.env.NUXT_HOST
      || process.env.NITRO_HOST
      || process.env.HOST)

  return {
    port: args.port
      || process.env.NUXT_PORT
      || process.env.NITRO_PORT
      || process.env.PORT
      || undefined,
    strictPort: args.strictPort,
    hostname: host === true || host === ''
      ? ''
      : host || undefined,
    open: args.open || !!args['open.url'],
    openURL: args['open.url'] || undefined,
    clipboard: args.clipboard,
    qr: args.qr,
    tunnel: args.tunnel,
    public: args.public,
    publicURL: args.publicURL,
    httpsEnabled: args.https,
    https: httpsOptions,
  }
}

function isBunForkSupported() {
  const bunVersion: string = (globalThis as any).Bun.version
  return satisfies(bunVersion, '>=1.2')
}
