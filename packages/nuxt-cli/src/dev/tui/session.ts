import type { ProgramStatus } from '../../utils/program-status'
import type { ProgressSnapshot } from '../../utils/progress-snapshot'
import type { ListenURL } from '../listen'
import type { DevLogEvent, PrintedLog } from './events'
import type { PanelStart, PanelStartOptions } from './first-frame'
import type { DevStatus, PanelState } from './panel'

import process from 'node:process'
import { formatWithOptions, styleText } from 'node:util'

import { consola } from 'consola'

import { KEEPS_PROCESS_ALIVE } from '../../utils/errors'
import { stripAnsi } from '../../utils/formatting'
import { debug, isEmittingCliLog, setLoggerImpl } from '../../utils/logger'
import { clearProgramStatus, firstErrorLine, reportProgramStatus } from '../../utils/program-status'
import { READY_MESSAGE } from '../../utils/progress-snapshot'
import { registerUnseenOutput } from '../../utils/screen'
import { startupElapsedMs } from '../../utils/startup-clock'
import { registerTerminalHost } from '../../utils/terminal-host'
import { currentRequest } from '../serving-state'
import { isShutdownAdopted } from '../shutdown'
import { queryBackground } from './background'
import { DevEventLog, isBoxedNotice, normaliseMessage, noteRoute } from './events'
import { createPanelState, renderPanelState, resolveNuxtVersion } from './first-frame'
import { LOGO_FRAME_MS } from './logo'
import { describeListenURLs } from './panel'
import { resolveDevUISupport } from './support'
import { PanelSurface } from './surface'

const SHOW_CURSOR = '\u001B[?25h'

const PANEL_HINT_SUFFIX_RE = / · press \S+ to .+$/i
const AUTH_NOTICE_RE = /\b(?:auth|login|sign\s*in|token|code|password|credential)\b/i

const DEFAULT_STATUS_MESSAGES: Record<DevStatus, string> = {
  starting: 'Starting Nuxt',
  building: 'Compiling changes',
  warming: 'Compiling the first request',
  restarting: 'Restarting dev server',
  ready: 'Ready',
  error: 'Error',
}

/** Map the dev panel's current state to an OSC 7501 program status report. */
export function panelStateToProgramStatus(state: PanelState): ProgramStatus {
  if (state.notice?.label && state.notice.label !== 'WARNING') {
    const hint = `${state.notice.label} ${state.notice.text}`
    return {
      state: 'blocked',
      kind: AUTH_NOTICE_RE.test(hint)
        ? 'auth'
        : 'permission',
      message: state.notice.text,
    }
  }
  if (state.task) {
    return {
      state: 'working',
      message: state.task.label,
    }
  }
  if (state.status === 'error') {
    const cleaned = state.note?.replace(PANEL_HINT_SUFFIX_RE, '').trim()
    return {
      state: 'error',
      message: cleaned || DEFAULT_STATUS_MESSAGES.error,
    }
  }
  if (state.status !== 'ready') {
    return {
      state: 'working',
      progress: state.progress !== undefined
        ? Math.round(state.progress * 100)
        : undefined,
      message: state.note || DEFAULT_STATUS_MESSAGES[state.status],
    }
  }
  if (state.rendering) {
    return {
      state: 'working',
      message: `Rendering ${state.rendering.label}`,
    }
  }
  const url = state.urls?.find(entry => !entry.pending)?.url ?? state.urls?.[0]?.url
  return {
    state: 'idle',
    message: url ?? DEFAULT_STATUS_MESSAGES.ready,
  }
}

/** Long enough for a forwarded log to be paired with its printed output. */
const ERROR_SURFACE_DELAY_MS = 60

/** Cursor movement and erasure: output that repaints rather than appends. */
// eslint-disable-next-line no-control-regex
const REWRITE_RE = /\r(?!\n)|\u001B\[[0-9;]*[A-GJK]/

/** Sequences a settled line no longer needs: movement, erasure, visibility. */
// eslint-disable-next-line no-control-regex
const CURSOR_RE = /\u001B\[[0-9;]*[A-GJK]|\u001B\[\?25[hl]/g

/**
 * What a run of self-rewriting output leaves on screen: each line keeps only
 * what follows its last carriage return, and the cursor control goes.
 */
function settleRewrites(plain: string): string {
  return plain
    .replaceAll(CURSOR_RE, '')
    .split('\n')
    .map(line => line.slice(line.lastIndexOf('\r') + 1))
    .join('\n')
}

/** How a printed log opens: a `[tag]`, a consola badge, or a consola icon or its non-unicode fallback. */
const LOG_START_RE = /^(?:\[[^\]\s]+\]\s| (?:FATAL|ERROR|WARN) {2}|[\u2139\u2714\u2716\u26A0\u2699\u2192\u25D0\u221A\u00D7\u203C] )/

/** A badge, which consola prints with a blank line on either side. */
const FRAMED_RE = /^(?:\[[^\]\s]+\] )? (?:FATAL|ERROR|WARN) {2}/

/**
 * Split printed output into logs. A line that does not open a log, such as a
 * stack frame, continues the one above. The `rendered` parts concatenate back
 * to `chunk`.
 */
function splitLogs(chunk: string): PrintedLog[] {
  const logs: Array<{ plain: string[], rendered: string }> = []
  let blanks: string[] = []
  for (const line of chunk.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const plain = stripAnsi(line).replace(/\n$/, '')
    if (!plain.trim()) {
      blanks.push(line)
      continue
    }
    const last = logs.at(-1)
    if (last && !LOG_START_RE.test(plain)) {
      if (blanks.length) {
        last.plain.push('')
      }
      last.plain.push(plain)
      last.rendered += blanks.join('') + line
    }
    else {
      const own = !last
        ? blanks.length
        : FRAMED_RE.test(plain)
          ? Math.min(1, blanks.length)
          : 0
      if (last) {
        last.rendered += blanks.slice(0, blanks.length - own).join('')
      }
      logs.push({
        plain: [plain],
        rendered: blanks.slice(blanks.length - own).join('') + line,
      })
    }
    blanks = []
  }
  const last = logs.at(-1)
  if (last) {
    last.rendered += blanks.join('')
  }
  return logs.map(log => ({
    message: log.plain.join('\n'),
    rendered: log.rendered,
  }))
}

export interface DevUISession {
  surface: PanelSurface
  events: DevEventLog
  state: PanelState
  /** Redraw the panel from {@link state}. Replaced once the controller owns it. */
  render: () => void
  /** Put text into scrollback above the panel, once the current write unwinds. */
  surfaceText: (text: string) => void
  /**
   * Record that a log event has been emitted and its printed form has not
   * arrived yet, so the next captured chunk is recognised as its output rather
   * than as a tool writing to the stream directly.
   */
  expectRender: (event: DevLogEvent) => void
  /** Stop the session's own startup animation, once the controller drives it. */
  stopStartupTicker: () => void
  /** Narrate the current startup phase while the server is loading. */
  reportProgress: (snapshot: ProgressSnapshot) => void
  /**
   * Repaint through the controller instead of {@link render} whenever progress
   * changes what is on the panel, so the controller can re-arm the animation it
   * owns: a render in flight is work, and a still panel reads as a hung one.
   */
  onProgressChange: (listener: () => void) => void
  /**
   * Show the bound address the moment the socket answers, spinning until the
   * resolved config confirms it. The full URL block replaces it on ready.
   */
  reportListening: (info: { urls: ListenURL[], confirmed: boolean }) => void
  /** Give the terminal back. Idempotent; extended by the controller. */
  teardown: (options?: { keep?: boolean, clearStatus?: boolean }) => void
  /** Additional work to run inside {@link teardown}, in reverse order. */
  onTeardown: (task: () => void) => void
}

let current: DevUISession | undefined

/** Point the running session at the project the resolved arguments name. */
let retargetCurrent: ((options: { cwd?: string, version?: string }) => void) | undefined

/** Give the terminal back, if this process has taken it. */
export function teardownDevUI(options?: { keep?: boolean, clearStatus?: boolean }): void {
  current?.teardown(options)
}

/**
 * Take over the terminal before anything is loaded.
 *
 * Nuxt, Nitro and Vite all print during startup, so the panel has to be in
 * place and capturing before the dev server is initialised or the calm default
 * view would begin with a screen of build output.
 */
export function beginDevUI(options: PanelStartOptions & { start?: PanelStart } = {}): DevUISession | undefined {
  const support = resolveDevUISupport(options)
  if (current) {
    // Only the arguments can refuse a panel that is already up; the terminal
    // it was started in has not changed.
    if (support.reason === 'flag' || support.reason === 'inspector') {
      debug(`Interactive dev UI disabled: ${support.reason}`)
      current.teardown()
      return undefined
    }
    retargetCurrent?.(options)
    return current
  }
  if (!support.enabled) {
    debug(`Interactive dev UI disabled: ${support.reason}`)
    return undefined
  }

  const cwd = options.cwd || process.cwd()
  const state = options.start?.state ?? createPanelState(options)

  const events = new DevEventLog()
  const surface = options.start?.surface ?? new PanelSurface()
  surface.onResize(() => render())

  // Nothing waits on the answer: the mark is painted in colours that are safe
  // on either background and repainted in the exact ones if a reply arrives.
  void queryBackground({
    write: chunk => surface.writeRaw(chunk),
  }).then((background) => {
    if (background === 'unknown' || background === state.background) {
      return
    }
    state.background = background
    render()
  })

  let awaiting: DevLogEvent | undefined
  /** The entry the current run of self-rewriting frames is folded into. */
  let transient: DevLogEvent | undefined
  let buffered = ''
  let flushTimer: NodeJS.Immediate | undefined
  let surfacing: string[] = []
  let lastSurfacedError: string | undefined
  let torn = false
  let handlers: Array<[NodeJS.Signals | 'exit' | 'uncaughtException', (...args: any[]) => void]> = []
  const teardownTasks: Array<() => void> = []
  /** Text whose surface delay has not fired yet, keyed by that timer. */
  const pendingSurfaces = new Map<NodeJS.Timeout, () => string>()

  // Nothing else repaints while Nuxt is loading, so the session drives the
  // shimmer and the elapsed time itself until the controller takes over.
  const startupTicker = setInterval(() => {
    if (state.status === 'ready' || state.status === 'error') {
      return
    }
    state.frame = (state.frame ?? 0) + 1
    state.elapsedMs = startupElapsedMs(state.loadStartedAt ?? Date.now())
    state.phaseElapsedMs = state.phaseStartedAt === undefined
      ? undefined
      : Date.now() - state.phaseStartedAt
    render()
  }, LOGO_FRAME_MS)
  startupTicker.unref?.()
  function stopStartupTicker(): void {
    clearInterval(startupTicker)
  }

  function render(): void {
    if (torn) {
      return
    }
    renderPanelState(surface, state)
    reportProgramStatus(panelStateToProgramStatus(state))
  }

  // Startup questions are asked before the controller exists, so the terminal
  // is lent from here too.
  const tasks: Array<{ label: string, startedAt: number }> = []
  const releaseHost = registerTerminalHost({
    version: 1,
    withTerminal: async (work) => {
      const resume = surface.suspend()
      try {
        return await work()
      }
      finally {
        if (!torn) {
          resume()
        }
      }
    },
    startTask: (label) => {
      const task = {
        label,
        startedAt: Date.now(),
      }
      tasks.push(task)
      state.task = tasks.at(-1)
      repaint()
      const forget = () => {
        const index = tasks.indexOf(task)
        if (index !== -1) {
          tasks.splice(index, 1)
        }
        state.task = tasks.at(-1)
        repaint()
      }
      return {
        update: (next) => {
          task.label = next
          repaint()
        },
        stop: forget,
      }
    },
  })
  teardownTasks.push(releaseHost)
  teardownTasks.push(registerUnseenOutput(() => surface.takeUnseenOutput()))

  let progressListener: (() => void) | undefined

  /** Repaint through the controller where one is attached, so it sees the change. */
  function repaint(): void {
    if (progressListener) {
      progressListener()
      return
    }
    render()
  }

  function reportProgress(snapshot: ProgressSnapshot): void {
    if (snapshot.status === 'ready') {
      // Between the server accepting requests and answering one there is
      // nothing to watch but a badge, so it says which of the two has happened.
      // Something already waiting for a page is a state of the load; the request
      // being rendered is not, and is held separately so that a load reporting
      // itself ready again cannot take it off the panel.
      const waiting = !snapshot.serving && snapshot.message !== READY_MESSAGE
      state.awaitingFirstRender = !snapshot.serving
      state.note = waiting ? snapshot.message : undefined
      state.progress = waiting ? snapshot.progress : undefined
      state.rendering = snapshot.pending && { label: snapshot.pending.label, startedAt: snapshot.pending.startedAt }
      state.renderingMs = snapshot.pending && Date.now() - snapshot.pending.startedAt
      state.phaseStartedAt = undefined
      state.phaseElapsedMs = undefined
      if (state.status === 'ready' || state.status === 'warming') {
        state.status = waiting ? 'warming' : 'ready'
      }
      repaint()
      return
    }
    if (snapshot.status !== 'loading') {
      return
    }
    Object.assign(state, {
      status: snapshot.reload ? 'building' : 'starting',
      note: snapshot.message,
      // A load starting voids whatever was being rendered against the last one.
      rendering: undefined,
      renderingMs: undefined,
      loadStartedAt: Date.now() - snapshot.elapsed,
      elapsedMs: snapshot.elapsed,
      phaseStartedAt: Date.now() - snapshot.phaseElapsed,
      phaseElapsedMs: snapshot.phaseElapsed,
      progress: snapshot.progress,
    } satisfies Partial<PanelState>)
    render()
  }

  function reportListening(info: { urls: ListenURL[], confirmed: boolean }): void {
    if (state.readyMs !== undefined) {
      return
    }
    state.urls = describeListenURLs(info.urls, { pending: !info.confirmed })
    render()
  }

  function surfaceText(text: string): void {
    surfacing.push(text)
    if (surfacing.length > 1) {
      return
    }
    queueMicrotask(() => {
      const pending = surfacing
      surfacing = []
      if (!pending.length) {
        return
      }
      for (const chunk of pending) {
        surface.writeAbove(chunk)
      }
    })
  }

  function expectRender(event: DevLogEvent): void {
    flushCapture()
    awaiting = event
  }

  /**
   * Record everything captured since the last log event.
   *
   * A single log can reach the stream as several writes, so chunks are
   * accumulated until a new log event begins or the tick ends, and only then
   * split into logs.
   */
  function flushCapture(): void {
    const chunk = buffered
    const owner = awaiting
    buffered = ''
    awaiting = undefined
    if (!chunk) {
      return
    }
    const rewriting = REWRITE_RE.test(chunk)
    if (owner) {
      transient = undefined
      const rest = events.attachRendered(rewriting
        ? []
        : splitLogs(chunk), owner)
      if (owner.rendered === undefined) {
        owner.rendered = chunk
        noteRoute(owner, 'output')
        return
      }
      for (const log of rest) {
        record(log.message, log.rendered)
      }
      return
    }
    const plain = stripAnsi(chunk)
    const message = (rewriting
      ? settleRewrites(plain)
      : plain).replace(/\n+$/, '')
    if (!message.trim()) {
      return
    }
    // A spinner or progress bar redraws one line hundreds of times; each frame
    // rewrites the last, so together they are one entry that keeps up, not a
    // flood. The first plain line that follows ends the run.
    if (rewriting && transient) {
      Object.assign(transient, {
        time: Date.now(),
        message,
        rendered: chunk,
      })
      return
    }
    if (rewriting) {
      // Only an entry of this run's own may be rewritten by its later frames:
      // `push` can merge into an existing structured event, whose message is a
      // real log that has to survive.
      transient = record(message, chunk)
      return
    }
    transient = undefined
    for (const log of events.attachRendered(splitLogs(chunk))) {
      record(log.message, log.rendered)
    }
  }

  /** Record printed output, returning the entry unless it merged into another. */
  function record(message: string, rendered: string): DevLogEvent | undefined {
    const request = currentRequest()
    const event: DevLogEvent = {
      time: Date.now(),
      level: 2,
      type: 'log',
      message,
      rendered,
      source: request ? 'runtime' : 'build',
      request: request?.label,
      requestId: request?.id,
    }
    return events.push(event, { route: 'output' }) === event
      ? event
      : undefined
  }

  // Deferred: a forwarded log arrives before its printed form.
  function surfaceLater(event: DevLogEvent, fallback: string): void {
    event.surfaced = true
    const render = () => event.rendered ?? fallback
    const timer: NodeJS.Timeout = setTimeout(() => {
      pendingSurfaces.delete(timer)
      surfaceText(render())
    }, ERROR_SURFACE_DELAY_MS)
    timer.unref?.()
    pendingSurfaces.set(timer, render)
  }

  // Boxed notices always reach scrollback; errors and CLI warnings only before first ready.
  function surfaceEvent(event: DevLogEvent): void {
    const text = normaliseMessage(event.message)
    if (event.surfaced || !text) {
      return
    }
    if (isBoxedNotice(event)) {
      return surfaceLater(event, `${event.message}\n`)
    }
    if (state.readyMs !== undefined) {
      return
    }
    // A watcher that keeps failing the same way should say so once.
    if (event.level <= 0 && text !== lastSurfacedError) {
      lastSurfacedError = text
      surfaceLater(event, `${styleText(['red', 'bold'], 'ERROR')} ${event.message}`)
    }
    else if (event.level === 1 && event.source === 'cli') {
      surfaceLater(event, `${styleText(['yellow', 'bold'], 'WARN')} ${event.message}`)
    }
  }

  const reporter = {
    log(logObj: { level: number, type: string, tag?: string, args: unknown[] }) {
      const cli = isEmittingCliLog()
      const request = cli
        ? undefined
        : currentRequest()
      expectRender(events.push({
        time: Date.now(),
        level: logObj.level,
        type: logObj.type,
        tag: logObj.tag || undefined,
        message: formatWithOptions({ colors: false }, ...logObj.args),
        // The app, the build and the CLI share this consola instance on one
        // thread, so origin is inferred: the CLI marks its own calls, and
        // anything logged while a request is open belongs to the runtime.
        source: cli
          ? 'cli'
          : request ? 'runtime' : 'build',
        request: request?.label,
        requestId: request?.id,
      }, {
        // A log the CLI wrote itself reaches the UI no other way.
        route: cli ? undefined : 'reporter',
      }))
    },
  }

  function teardown(teardownOptions: { keep?: boolean, clearStatus?: boolean } = {}): void {
    if (torn) {
      return
    }
    torn = true
    current = undefined
    retargetCurrent = undefined
    stopStartupTicker()
    clearImmediate(flushTimer)
    // A fatal startup error tears down and exits before the surface delay can
    // fire, and a dev server that dies without a trace is undebuggable.
    const unsurfaced = [
      ...pendingSurfaces.entries(),
    ]
    for (const [timer] of unsurfaced) {
      clearTimeout(timer)
    }
    flushCapture()
    for (const task of teardownTasks.toReversed()) {
      task()
    }
    surface.externalOutput = 'passthrough'
    surface.writeRaw(SHOW_CURSOR)
    for (const [, render] of unsurfaced) {
      surface.writeRaw(`${render()}\n`)
    }
    surface.close({ keep: teardownOptions.keep })
    if (teardownOptions.clearStatus !== false) {
      clearProgramStatus()
    }
    consola.removeReporter(reporter)
    setLoggerImpl()
    for (const [event, handler] of handlers) {
      process.off(event, handler)
    }
  }

  const session: DevUISession = {
    surface,
    events,
    state,
    render,
    surfaceText,
    expectRender,
    stopStartupTicker,
    reportProgress,
    onProgressChange: (listener) => {
      progressListener = listener
    },
    reportListening,
    teardown,
    onTeardown: task => void teardownTasks.push(task),
  }

  events.onEvent(surfaceEvent)

  consola.addReporter(reporter)

  // clack's connecting `│` guideline reads as a stray artefact when there is
  // a persistent panel, so CLI logs use plain consola styling instead.
  setLoggerImpl({
    info: message => consola.info(message),
    warn: message => consola.warn(message),
    error: message => consola.error(message),
    success: message => consola.success(message),
    step: message => consola.log(message),
    message: message => consola.log(message ?? ''),
  })

  surface.onExternalOutput((chunk) => {
    buffered += chunk
    if (flushTimer) {
      return
    }
    flushTimer = setImmediate(() => {
      flushTimer = undefined
      flushCapture()
    })
    flushTimer.unref?.()
  })
  surface.externalOutput = 'capture'

  const onSignal = () => teardown({ keep: true })
  const onInterrupt = (code: number) => () => {
    teardown({ keep: true })
    if (!isShutdownAdopted()) {
      process.exit(code)
    }
  }
  // Merely listening for SIGHUP suppresses its default exit, and nothing else in
  // `nuxt dev` handles it, so a closed terminal would leave the server running
  // headless. 129 is the exit code the default disposition would have produced.
  const onHangup = () => {
    teardown({ keep: true })
    process.exit(129)
  }
  const onFatal = (error: unknown) => {
    // A handler that replaces the crashed server with a fork keeps this process
    // alive, so the panel stays with it.
    if (process.listeners('uncaughtException').some(listener => (listener as { [KEEPS_PROCESS_ALIVE]?: boolean })[KEEPS_PROCESS_ALIVE])) {
      return
    }
    teardown({ clearStatus: false })
    reportProgramStatus({
      state: 'error',
      message: firstErrorLine(error, 'Dev server crashed'),
    })
    console.error(error)
    process.exit(1)
  }
  handlers = [
    ['exit', onSignal],
    [
      'SIGINT',
      onInterrupt(130),
    ],
    [
      'SIGTERM',
      onInterrupt(143),
    ],
    [
      'SIGQUIT',
      onInterrupt(131),
    ],
    ['SIGHUP', onHangup],
    // Raw mode and a pinned panel would otherwise outlive the crash: node
    // prints the error and exits without unwinding through `exit` first.
    ['uncaughtException', onFatal],
  ]
  for (const [event, handler] of handlers) {
    process.on(event, handler)
  }

  current = session
  retargetCurrent = (next) => {
    const version = resolveNuxtVersion({ version: next.version, cwd: next.cwd || cwd })
    if (version === state.version) {
      return
    }
    state.version = version
    render()
  }
  if (!options.start) {
    render()
    surface.padToBottom()
  }
  else {
    reportProgramStatus(panelStateToProgramStatus(state))
  }
  return session
}
