import type { Stats } from 'node:fs'

import { Buffer } from 'node:buffer'
import { hash } from 'node:crypto'
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync, watch } from 'node:fs'

import { join, resolve } from 'pathe'

const RESTART_RE = /^(?:nuxt\.config\.[a-z0-9]+|\.nuxtignore|\.nuxtrc|\.config\/nuxt(?:\.config)?\.[a-z0-9]+)$/

/** Files above this size are tracked by mtime alone. */
const MAX_HASHED_FILE_SIZE = 256 * 1024

interface TrackedFile {
  mtimeMs: number
  /** Absent for directories and for files too large to hash. */
  contentHash?: string
}

function hashFileContents(path: string, size: number): string | undefined {
  if (size > MAX_HASHED_FILE_SIZE) {
    return undefined
  }
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    // The stat size may be stale; reading one extra byte detects a file that outgrew the limit.
    const buffer = Buffer.allocUnsafe(MAX_HASHED_FILE_SIZE + 1)
    let read = 0
    while (read < buffer.length) {
      const bytes = readSync(fd, buffer, read, buffer.length - read, read)
      if (bytes === 0) {
        break
      }
      read += bytes
    }
    if (read > MAX_HASHED_FILE_SIZE) {
      return undefined
    }
    return hash('sha1', buffer.subarray(0, read), 'hex')
  }
  catch {
    return undefined
  }
  finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      }
      catch {}
    }
  }
}

function trackFile(path: string, stats: Stats): TrackedFile {
  if (stats.isDirectory()) {
    return { mtimeMs: stats.mtimeMs }
  }
  return {
    mtimeMs: stats.mtimeMs,
    contentHash: hashFileContents(path, stats.size),
  }
}

export class FileChangeTracker {
  private entries = new Map<string, TrackedFile>()

  /** Whether `filePath` changed: by content for regular files, by mtime otherwise. */
  shouldEmitChange(filePath: string): boolean {
    const resolved = resolve(filePath)
    try {
      const stats = statSync(resolved)
      const previous = this.entries.get(resolved)
      const current = trackFile(resolved, stats)

      this.entries.set(resolved, current)

      if (previous === undefined) {
        return true
      }
      if (previous.contentHash !== undefined && current.contentHash !== undefined) {
        return previous.contentHash !== current.contentHash
      }
      return previous.mtimeMs !== current.mtimeMs
    }
    catch {
      this.entries.delete(resolved)
      return true
    }
  }

  /** The optional filter applies to directory entry names at each depth. */
  prime(filePath: string, recursive: boolean = false, filter?: (name: string) => boolean): void {
    const resolved = resolve(filePath)
    const stat = statSync(resolved)
    this.entries.set(resolved, trackFile(resolved, stat))
    if (!stat.isDirectory()) {
      return
    }

    const primeEntries = (dir: string, entries: string[]) => {
      for (const entry of entries) {
        if (filter && !filter(entry)) {
          continue
        }
        const fullPath = resolve(dir, entry)
        let stats: Stats
        try {
          stats = statSync(fullPath)
        }
        catch {
          continue
        }
        this.entries.set(fullPath, trackFile(fullPath, stats))
        if (recursive && stats.isDirectory()) {
          let children: string[]
          try {
            children = readdirSync(fullPath)
          }
          catch {
            continue
          }
          primeEntries(fullPath, children)
        }
      }
    }
    primeEntries(resolved, readdirSync(resolved))
  }
}

/** Local layer directories to watch, excluding the root and layers in `node_modules` or outside it. */
export function getLocalLayerDirs(layers: ReadonlyArray<{ cwd?: string, config?: { rootDir?: string } | null }>, cwd: string): string[] {
  const root = resolve(cwd)
  const dirs = new Set<string>()
  for (const layer of layers) {
    const dir = layer.cwd || layer.config?.rootDir
    const resolved = dir && resolve(dir)
    if (resolved && resolved !== root && resolved.startsWith(`${root}/`) && !resolved.includes('/node_modules/')) {
      dirs.add(resolved)
    }
  }
  return [...dirs]
}

export function createConfigWatcher(cwd: string, dotenvFileName: string | string[] = '.env', onRestart: (file: string) => void, onReload: (file: string) => void, layerDirs: string[] = []) {
  const dotenvFileNames = new Set(Array.isArray(dotenvFileName)
    ? dotenvFileName
    : [dotenvFileName])

  // Only the root restarts on dotenv changes.
  const closers = [
    watchConfigDir(cwd, onReload, { fileNames: dotenvFileNames, onRestart }),
    ...layerDirs.map(dir => watchConfigDir(dir, onReload)),
  ]

  return () => {
    for (const close of closers) {
      close()
    }
  }
}

/** Collapse the events of a single save into one call per file, so a half-written file is never evaluated. */
export function perFile(handler: (file: string) => void, delay = 30): { listener: (event: unknown, file: string | null) => void, cancel: () => void } {
  const timers = new Map<string, NodeJS.Timeout>()
  return {
    listener: (_event, file) => {
      if (!file) {
        return
      }
      clearTimeout(timers.get(file))
      const timer = setTimeout(() => {
        timers.delete(file)
        handler(file)
      }, delay)
      timer.unref?.()
      timers.set(file, timer)
    },
    cancel: () => {
      for (const timer of timers.values()) {
        clearTimeout(timer)
      }
      timers.clear()
    },
  }
}

function watchConfigDir(dir: string, onReload: (path: string) => void, dotenv?: { fileNames: Set<string>, onRestart: (path: string) => void }) {
  const filter = (file: string) => RESTART_RE.test(file) || file === '.config' || !!dotenv?.fileNames.has(file)
  let configDirWatcher: (() => void) | undefined
  const close = watchFiles(dir, filter, (file, path) => {
    if (dotenv?.fileNames.has(file)) {
      dotenv.onRestart(path)
    }

    if (RESTART_RE.test(file)) {
      onReload(path)
    }

    if (file === '.config') {
      configDirWatcher ||= createConfigDirWatcher(dir, onReload)
    }
  })
  if (existsSync(join(dir, '.config'))) {
    configDirWatcher = createConfigDirWatcher(dir, onReload)
  }

  return () => {
    close()
    configDirWatcher?.()
  }
}

function createConfigDirWatcher(cwd: string, onReload: (path: string) => void) {
  return watchFiles(join(cwd, '.config'), file => RESTART_RE.test(file), (_, path) => onReload(path))
}

function watchFiles(dir: string, filter: (name: string) => boolean, onChange: (file: string, path: string) => void) {
  const fileWatcher = new FileChangeTracker()
  // Opening and closing unrelated files can release process-wide POSIX locks (e.g. SQLite).
  fileWatcher.prime(dir, false, filter)
  const watcher = watch(dir)
  const { listener, cancel } = perFile((file) => {
    const path = resolve(dir, file)
    if (fileWatcher.shouldEmitChange(path)) {
      onChange(file, path)
    }
  })
  watcher.on('change', (event, file) => {
    if (typeof file !== 'string' || !filter(file)) {
      return
    }
    listener(event, file)
  })

  return () => {
    cancel()
    watcher.close()
  }
}
