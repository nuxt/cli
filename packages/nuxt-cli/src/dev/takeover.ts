import type { LockInfo } from '../utils/lockfile'

import process from 'node:process'

import { styleText } from 'node:util'
import { cancel, isCancel, select, spinner } from '@clack/prompts'
import { checkPort } from 'get-port-please'
import { isCI } from 'std-env'

import { askQuestion, restoreRawMode, withDirectStdout } from '../utils/console'
import { lockAppURL } from '../utils/dev-server'
import { clearStaleLock, clearTakeover, isLockEnabled, isProcessAlive, markTakenOver, readLock } from '../utils/lockfile'
import { logger } from '../utils/logger'
import { withUserAttention } from '../utils/startup-clock'
import { isInteractiveSession } from '../utils/stdout'
import { canOpenBrowser, openBrowser, resolveOpenURL } from './listen'
import { DEV_SHUTDOWN_TIMEOUT_MS } from './shutdown'

/** How long a `SIGKILL`ed process has to disappear before we give up. */
const TAKEOVER_KILL_TIMEOUT_MS = 1000
const TAKEOVER_POLL_INTERVAL_MS = 100

export type TakeoverRefusalReason
  /** The holder was started in a terminal and we cannot ask this user. */
  = | 'holder-interactive'
  /** The user declined at the prompt. */
    | 'declined'
  /** `--no-takeover` was passed. */
    | 'disabled'
  /** The holder ignored both signals, or something else still has the port. */
    | 'timeout'

export type TakeoverResult
  /** Nothing to take over, or nothing we are willing to touch. */
  = | { action: 'none' }
  /** A lock was found but its owner is gone, so it has been removed. */
    | { action: 'stale' }
  /** The previous server is gone and its port is ours. */
    | { action: 'taken', port: number, pid: number }
  /** The caller should print `formatTakeoverRefusal` and exit non-zero. */
    | { action: 'refused', existing: LockInfo, reason: TakeoverRefusalReason }
  /** The user chose to run a second server anyway, without the lock. */
    | { action: 'start-anyway', existing: LockInfo }
  /** The user opened the running server in a browser; the caller should exit cleanly. */
    | { action: 'opened', existing: LockInfo }

export type TakeoverChoice = 'takeover' | 'abort' | 'open' | 'start-anyway'

type ServerCommand = 'dev' | 'preview'

const SERVER_KINDS: Record<ServerCommand, { label: string, startAnywayHint: string, secondServer: string }> = {
  dev: {
    label: 'dev server',
    startAnywayHint: 'unsupported: both servers share the build directory',
    secondServer: '`NUXT_IGNORE_LOCK=1` to run a second server (unsupported)',
  },
  preview: {
    label: 'preview server',
    startAnywayHint: 'on another free port',
    secondServer: '`--port` to run a second one alongside it',
  },
}

export interface TakeoverOptions {
  /** Which kind of server to take over. Defaults to `dev`. */
  command?: ServerCommand
  /** Port this invocation was explicitly asked to use, if any. */
  requestedPort?: number
  /** `--takeover` / `--no-takeover`; either skips the prompt. */
  takeover?: boolean
  /** Whether this invocation can prompt. Defaults to the current terminal. */
  interactive?: boolean
  /** `--open`; offers to open the running server instead of starting. */
  open?: boolean
  /** `--open.url`; resolved against the running server's URL. */
  openURL?: string
  /**
   * Overridable so the decision table can be tested without a TTY. `openURL` is
   * what the `open` choice would open, and is absent when it is unavailable.
   */
  prompt?: (existing: LockInfo, defaultChoice: TakeoverChoice, openURL: string | undefined) => Promise<TakeoverChoice>
  /** How long to wait for the outgoing server, in ms. Overridable for tests. */
  timeouts?: { graceful?: number, force?: number }
}

/**
 * Decide what to do about an existing server of the same kind recorded in
 * `lockDir`, and carry out a takeover if that is the answer.
 *
 * Must be called before anything binds a port or writes to the build directory,
 * because a takeover adopts the port the outgoing server was using.
 */
export function takeOverServer(lockDir: string, options: TakeoverOptions = {}): Promise<TakeoverResult> {
  // The prompt and the spinner below both redraw by moving the cursor, so they
  // need stdout back from consola for the duration.
  return withDirectStdout(() => resolveTakeover(lockDir, options))
}

async function resolveTakeover(lockDir: string, options: TakeoverOptions): Promise<TakeoverResult> {
  if (!isLockEnabled()) {
    return { action: 'none' }
  }

  const existing = readLock(lockDir)
  if (!existing || existing.pid === process.pid) {
    return { action: 'none' }
  }

  // Signalling a `build` is never on the table, and a server that has not
  // bound a port yet cannot be identified well enough to touch.
  if (existing.command !== (options.command ?? 'dev') || !existing.port) {
    return { action: 'none' }
  }

  const alive = isProcessAlive(existing.pid)
  const portFree = await isPortFree(existing.port, existing.hostname)

  // Either signal alone means the recorded server is gone: an exited process
  // cannot come back, and a free port means the PID was recycled inside the
  // lock's trust window, so it now belongs to a stranger we must not signal.
  // The lock is dropped here because `acquireLock` only judges liveness by PID
  // and would otherwise refuse to start on behalf of a server that is not there.
  if (!alive || portFree) {
    if (!alive && !portFree) {
      logger.warn(`The ${describeServer(existing)} that was using port ${existing.port} is gone, but something is still listening there.`)
    }
    clearStaleLock(lockDir, existing)
    return { action: 'stale' }
  }

  // A live server on a port we were not asked for is left alone: an explicit
  // `--port` that differs skips the takeover, and the ordinary lock check
  // decides whether starting is allowed.
  if (options.requestedPort !== undefined && options.requestedPort !== existing.port) {
    return { action: 'none' }
  }

  if (options.takeover === false) {
    return { action: 'refused', existing, reason: 'disabled' }
  }

  if (options.takeover !== true) {
    const interactive = options.interactive ?? isInteractiveSession()
    // The holder's flag can be stale: a server started in a terminal that has
    // since closed still claims to be interactive. That is deliberate. Such a
    // process is usually SIGHUPed (and then fails the checks above), and for a
    // `nohup`ed survivor refusing to kill it is the right default, with
    // `--takeover` as the way out.
    if (!interactive) {
      if (existing.interactive) {
        return { action: 'refused', existing, reason: 'holder-interactive' }
      }
    }
    else {
      const prompt = options.prompt ?? promptForTakeover
      const openURL = options.open
        ? resolveBrowserURL(existing, options.openURL)
        : undefined
      // Nothing ends an interactive session on a bare enter, so the default
      // depends on whether a person is watching the other server.
      const defaultChoice = !existing.interactive
        ? 'takeover'
        : openURL ? 'open' : 'abort'
      const choice = await askQuestion(
        () => prompt(existing, defaultChoice, openURL),
        { kind: 'question', message: `Another Nuxt ${options.command ?? 'dev'} server is running` },
      )
      if (choice === 'abort') {
        return { action: 'refused', existing, reason: 'declined' }
      }
      if (choice === 'open') {
        if (!openURL) {
          return { action: 'refused', existing, reason: 'declined' }
        }
        const gone = await checkHolderGone(lockDir, existing)
        if (gone) {
          return gone
        }
        await openBrowser(openURL)
        return { action: 'opened', existing }
      }
      if (choice === 'start-anyway') {
        if (existing.command === 'dev') {
          logger.warn(`Starting a second dev server: both will write to ${styleText('cyan', lockDir)}, which is unsupported and may corrupt the build.`)
        }
        return { action: 'start-anyway', existing }
      }
    }
  }

  return withUserAttention(() => performTakeover(lockDir, existing, options.timeouts))
}

async function performTakeover(lockDir: string, existing: LockInfo, timeouts: TakeoverOptions['timeouts'] = {}): Promise<TakeoverResult> {
  const gone = await checkHolderGone(lockDir, existing)
  if (gone) {
    return gone
  }

  const port = existing.port!
  const label = describeServer(existing)
  const startedAt = new Date(existing.startedAt).toLocaleTimeString()
  const progress = startProgress(`Taking over the ${label} on port ${port} (PID ${existing.pid}, started ${startedAt})`)

  markTakenOver(lockDir, process.pid)

  const pids = [
    ...new Set(existing.command === 'preview'
      ? [existing.serverPid, existing.pid]
      : [existing.pid, existing.parentPid]),
  ]
    .filter((pid): pid is number => !!pid)

  // On Windows `SIGTERM` terminates outright.
  const phases = [
    ['SIGTERM', timeouts.graceful ?? DEV_SHUTDOWN_TIMEOUT_MS],
    ['SIGKILL', timeouts.force ?? TAKEOVER_KILL_TIMEOUT_MS],
  ] as const
  for (const [signal, timeout] of phases) {
    if (signal === 'SIGKILL') {
      progress.update(`Waiting for the ${label} on port ${port} to exit`)
    }
    for (const pid of pids) {
      const current = readLock(lockDir)
      if (!matchesLock(current, existing)
        || (pid !== existing.pid && pid !== current?.parentPid && pid !== current?.serverPid)) {
        continue
      }
      try {
        process.kill(pid, signal)
      }
      catch {}
    }
    if (await waitForRelease(pids, port, existing.hostname, timeout)) {
      progress.stop(`Stopped the ${label} on port ${port} (PID ${existing.pid})`)
      return { action: 'taken', port, pid: existing.pid }
    }
  }

  progress.fail(`Could not stop the ${label} on port ${port}`)
  clearTakeover(lockDir, process.pid)
  return { action: 'refused', existing, reason: 'timeout' }
}

/**
 * Recheck a holder after waiting on the user: `none` if its lock has been
 * replaced, `stale` (with the lock dropped) if the server has gone.
 */
async function checkHolderGone(lockDir: string, existing: LockInfo): Promise<TakeoverResult | undefined> {
  const portFree = await isPortFree(existing.port!, existing.hostname)
  if (!matchesLock(readLock(lockDir), existing)) {
    return { action: 'none' }
  }
  if (!isProcessAlive(existing.pid) || portFree) {
    clearStaleLock(lockDir, existing)
    return { action: 'stale' }
  }
}

function matchesLock(current: LockInfo | undefined, existing: LockInfo): boolean {
  return current?.pid === existing.pid
    && current.startedAt === existing.startedAt
    && current.command === existing.command
    && current.port === existing.port
    && current.hostname === existing.hostname
}

interface TakeoverProgress {
  update: (message: string) => void
  stop: (message: string) => void
  fail: (message: string) => void
}

/**
 * Stopping the outgoing server can take several seconds, so a terminal gets a
 * spinner. Anywhere else (CI, an agent, a piped log) the frames are noise, so
 * the same information is logged as plain lines.
 */
function startProgress(message: string): TakeoverProgress {
  if (!process.stdout.isTTY || isCI) {
    logger.info(`${message}.`)
    return {
      update: text => logger.info(`${text}.`),
      stop: text => logger.info(`${text}.`),
      fail: text => logger.error(`${text}.`),
    }
  }
  const indicator = spinner()
  indicator.start(message)
  const finish = (report: (text: string) => void) => (text: string) => {
    report(text)
    restoreRawMode()
  }
  return {
    update: text => indicator.message(text),
    stop: finish(text => indicator.stop(text)),
    fail: finish(text => indicator.error(text)),
  }
}

/** Human-readable explanation for a refusal, including how to override it. */
export function formatTakeoverRefusal(existing: LockInfo, reason: TakeoverRefusalReason): string {
  const location = describeLocation(existing)
  const lines = [
    '',
    reason === 'timeout'
      ? `The ${describeServer(existing)} on port ${existing.port} did not exit, so this one will not start.`
      : `Another Nuxt ${describeServer(existing)} is already running:`,
    '',
    `  URL:     ${location}`,
    `  PID:     ${existing.pid}`,
    `  Dir:     ${existing.cwd}`,
    `  Started: ${new Date(existing.startedAt).toLocaleString()}${existing.interactive ? ' (in a terminal)' : ''}`,
    '',
  ]

  if (reason === 'holder-interactive') {
    lines.push('It was started interactively, so it is not stopped automatically.')
  }
  if (reason !== 'timeout') {
    lines.push(`Pass \`--takeover\` to stop it and start this server in its place, or ${serverKind(existing).secondServer}.`)
  }
  lines.push('')

  return lines.join('\n')
}

function serverKind(existing: LockInfo) {
  return SERVER_KINDS[existing.command === 'preview'
    ? 'preview'
    : 'dev']
}

function describeServer(existing: LockInfo): string {
  return serverKind(existing).label
}

function describeLocation(existing: LockInfo): string {
  return existing.url || 'starting up (no URL yet)'
}

function resolveBrowserURL(existing: LockInfo, target: string | undefined): string | undefined {
  const url = canOpenBrowser()
    ? lockAppURL(existing)
    : undefined
  return url && target
    ? resolveOpenURL(target, url)
    : url
}

async function promptForTakeover(existing: LockInfo, defaultChoice: TakeoverChoice, openURL: string | undefined): Promise<TakeoverChoice> {
  logger.info(`A Nuxt ${describeServer(existing)} is already running here (PID ${existing.pid}, ${describeLocation(existing)}).`)
  const andOpen = openURL ? ' and open in browser' : ''
  const choice = await select<TakeoverChoice>({
    message: 'What would you like to do?',
    initialValue: defaultChoice,
    options: [
      { value: 'takeover', label: `Take over port ${existing.port}${andOpen}`, hint: 'stops the running server (--takeover)' },
      ...(openURL
        ? [
            { value: 'open' as const, label: `Do not start, open ${openURL} in browser`, hint: 'keeps the running server' },
          ]
        : []),
      { value: 'abort', label: 'Do not start', hint: '--no-takeover' },
      { value: 'start-anyway', label: `Start anyway${andOpen}`, hint: serverKind(existing).startAnywayHint },
    ],
  })
  // Ctrl-C must never be the thing that stops the other server.
  if (isCancel(choice)) {
    cancel(`Not starting a second ${describeServer(existing)}.`)
    return 'abort'
  }
  return choice
}

// A lock without a hostname was bound to every interface, and on macOS a
// `localhost` probe succeeds next to such a listener, so check them all.
async function isPortFree(port: number, hostname?: string): Promise<boolean> {
  return await checkPort(port, hostname || undefined) !== false
}

async function waitForRelease(pids: number[], port: number, hostname: string | undefined, timeout: number): Promise<boolean> {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (!pids.some(isProcessAlive) && await isPortFree(port, hostname)) {
      return true
    }
    await new Promise(resolve => setTimeout(resolve, TAKEOVER_POLL_INTERVAL_MS))
  }
  return false
}
