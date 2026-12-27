import type { FSWatcher } from 'node:fs'
import { Buffer } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, openSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import process from 'node:process'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'pathe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createConfigWatcher, FileChangeTracker, getLocalLayerDirs } from '../../src/dev/config-watcher'

const watchers = new Map<string, FSWatcher>()

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    openSync: vi.fn(fs.openSync),
    statSync: vi.fn(fs.statSync),
    watch: (dir: string) => {
      const watcher = fs.watch(dir)
      watchers.set(dir, watcher)
      return watcher
    },
  }
})

describe('fileWatcher', () => {
  let tempDir: string
  let tempSubdir: string
  let testFile: string
  let testSubdirFile: string
  let fileWatcher: FileChangeTracker

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'nuxt-cli-test-'))
    tempSubdir = join(tempDir, 'subdir')
    await mkdir(tempSubdir)
    testFile = join(tempDir, 'test-config.js')
    testSubdirFile = join(tempSubdir, 'test-subdir-config.js')
    fileWatcher = new FileChangeTracker()
  })

  afterEach(async () => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.clearAllMocks()
    watchers.clear()
    if (existsSync(tempDir)) {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('should return true for first check of a file', async () => {
    await writeFile(testFile, 'initial content')

    const shouldEmit = fileWatcher.shouldEmitChange(testFile)
    expect(shouldEmit).toBe(true)
  })

  it('should return false for first check of a file if primed', async () => {
    await writeFile(testFile, 'initial content')

    fileWatcher.prime(testFile)
    const shouldEmit = fileWatcher.shouldEmitChange(testFile)
    expect(shouldEmit).toBe(false)
  })

  it('should return false for first check of nested files if primed in recursive mode', async () => {
    await writeFile(testFile, 'initial content')
    await writeFile(testSubdirFile, 'initial content in subdir')

    // Prime the directory in recursive mode
    fileWatcher.prime(tempDir, true)
    expect(fileWatcher.shouldEmitChange(testFile)).toBe(false)
    expect(fileWatcher.shouldEmitChange(testSubdirFile)).toBe(false)
    expect(fileWatcher.shouldEmitChange(tempDir)).toBe(false)
    expect(fileWatcher.shouldEmitChange(tempSubdir)).toBe(false)
  })

  it('filters entries before stat and open at every level when priming', async () => {
    const ignored = join(tempSubdir, 'ignored')
    await writeFile(testFile, 'root')
    await writeFile(testSubdirFile, 'nested')
    await writeFile(ignored, 'unrelated')

    fileWatcher.prime(tempDir, true, name => name !== 'ignored')
    expect(openSync).toHaveBeenCalledWith(testSubdirFile, 'r')
    expect(statSync).not.toHaveBeenCalledWith(ignored)
    expect(openSync).not.toHaveBeenCalledWith(ignored, 'r')
    expect(fileWatcher.shouldEmitChange(testFile)).toBe(false)
    expect(fileWatcher.shouldEmitChange(testSubdirFile)).toBe(false)
    expect(fileWatcher.shouldEmitChange(ignored)).toBe(true)
  })

  it('propagates filter errors from nested directories', async () => {
    await writeFile(testSubdirFile, 'nested')
    expect(() => fileWatcher.prime(tempDir, true, (name) => {
      if (name === 'test-subdir-config.js') {
        throw new Error('filter failed')
      }
      return true
    })).toThrow('filter failed')
  })

  it('should return true for first check of nested files if primed in non-recursive mode', async () => {
    await writeFile(testFile, 'initial content')
    await writeFile(testSubdirFile, 'initial content in subdir')

    // Prime the directory in recursive mode
    fileWatcher.prime(tempDir)
    expect(fileWatcher.shouldEmitChange(testFile)).toBe(false)
    expect(fileWatcher.shouldEmitChange(testSubdirFile)).toBe(true)
    expect(fileWatcher.shouldEmitChange(tempDir)).toBe(false)
    expect(fileWatcher.shouldEmitChange(tempSubdir)).toBe(false)
  })

  it('should return false for first check of a file if directory is primed', async () => {
    await writeFile(testFile, 'initial content')

    fileWatcher.prime(tempDir)
    const shouldEmit = fileWatcher.shouldEmitChange(testFile)
    expect(shouldEmit).toBe(false)
    // Also test the directory itself
    const dirShouldEmit = fileWatcher.shouldEmitChange(tempDir)
    expect(dirShouldEmit).toBe(false)
  })

  it('should return false when file has not been modified', async () => {
    await writeFile(testFile, 'initial content')

    // First call should return true (new file)
    expect(fileWatcher.shouldEmitChange(testFile)).toBe(true)

    // Second call without modification should return false
    expect(fileWatcher.shouldEmitChange(testFile)).toBe(false)

    // Third call still should return false
    expect(fileWatcher.shouldEmitChange(testFile)).toBe(false)
  })

  it('should return true when file has been modified', async () => {
    await writeFile(testFile, 'initial content')

    // First check
    expect(fileWatcher.shouldEmitChange(testFile)).toBe(true)

    // No modification - should return false
    expect(fileWatcher.shouldEmitChange(testFile)).toBe(false)

    // Wait a bit and modify the file
    await new Promise(resolve => setTimeout(resolve, 10))
    await writeFile(testFile, 'modified content')

    // Should return true because file was modified
    expect(fileWatcher.shouldEmitChange(testFile)).toBe(true)

    // Subsequent check without modification should return false
    expect(fileWatcher.shouldEmitChange(testFile)).toBe(false)
  })

  it('should return true only when file has been modified, if primed', async () => {
    await writeFile(testFile, 'initial content')
    fileWatcher.prime(testFile)

    // First check
    expect(fileWatcher.shouldEmitChange(testFile)).toBe(false)

    // No modification - should return false
    expect(fileWatcher.shouldEmitChange(testFile)).toBe(false)

    // Wait a bit and modify the file
    await new Promise(resolve => setTimeout(resolve, 10))
    await writeFile(testFile, 'modified content')

    // Should return true because file was modified
    expect(fileWatcher.shouldEmitChange(testFile)).toBe(true)

    // Subsequent check without modification should return false
    expect(fileWatcher.shouldEmitChange(testFile)).toBe(false)
  })

  it('should handle file deletion gracefully', async () => {
    await writeFile(testFile, 'content')

    // First check
    expect(fileWatcher.shouldEmitChange(testFile)).toBe(true)

    // Delete the file
    await rm(testFile)

    // Should return true when file is deleted (indicates change)
    expect(fileWatcher.shouldEmitChange(testFile)).toBe(true)
  })

  it('should ignore mtime changes when the content is unchanged', async () => {
    await writeFile(testFile, 'same content')

    expect(fileWatcher.shouldEmitChange(testFile)).toBe(true)
    expect(fileWatcher.shouldEmitChange(testFile)).toBe(false)

    const now = Date.now()
    await utimes(testFile, new Date(now), new Date(now + 1000))

    expect(fileWatcher.shouldEmitChange(testFile)).toBe(false)
  })

  it('should ignore an atomic save that rewrites identical content', async () => {
    await writeFile(testFile, 'export default {}\n')
    fileWatcher.prime(testFile)

    const tempPath = `${testFile}.tmp`
    await writeFile(tempPath, 'export default {}\n')
    await rename(tempPath, testFile)

    expect(fileWatcher.shouldEmitChange(testFile)).toBe(false)
  })

  it('should detect an atomic save that changes content', async () => {
    await writeFile(testFile, 'export default {}\n')
    fileWatcher.prime(testFile)

    const tempPath = `${testFile}.tmp`
    await writeFile(tempPath, 'export default { ssr: false }\n')
    await rename(tempPath, testFile)

    expect(fileWatcher.shouldEmitChange(testFile)).toBe(true)
  })

  it('should fall back to mtime for files too large to hash', async () => {
    await writeFile(testFile, 'x'.repeat(300 * 1024))
    fileWatcher.prime(testFile)

    const now = Date.now()
    await utimes(testFile, new Date(now), new Date(now + 1000))

    expect(fileWatcher.shouldEmitChange(testFile)).toBe(true)
  })

  describe('createConfigWatcher', () => {
    const restart = vi.fn()
    const reload = vi.fn()

    function withWatcher(run: () => void, dotenvFileName?: string | string[]) {
      vi.useFakeTimers()
      const close = createConfigWatcher(tempDir, dotenvFileName, restart, reload, [tempSubdir])
      try {
        run()
      }
      finally {
        close()
      }
    }

    // Emit synchronously so these checks do not depend on platform-specific fs.watch timing.
    function notify(dir: string, file: string) {
      watchers.get(dir)!.emit('change', 'rename', file)
      vi.runOnlyPendingTimers()
    }

    function touch(dir: string, file: string) {
      utimesSync(join(dir, file), new Date(), new Date(Date.now() + 1000))
      notify(dir, file)
    }

    it('ignores mtime-only changes and reloads changed root and layer configs', () => {
      writeFileSync(join(tempDir, 'nuxt.config.ts'), 'original')
      withWatcher(() => {
        touch(tempDir, 'nuxt.config.ts')
        expect(reload).not.toHaveBeenCalled()

        const configs = [
          [tempDir, 'nuxt.config.ts'],
          [tempDir, '.nuxtignore'],
          [tempDir, '.nuxtrc'],
          [tempSubdir, 'nuxt.config.ts'],
        ] as const
        for (const [dir, file] of configs) {
          writeFileSync(join(dir, file), 'changed')
          notify(dir, file)
          expect(reload).toHaveBeenCalledWith(join(dir, file))
        }
        expect(restart).not.toHaveBeenCalled()
      })
    })

    it.each([
      { names: '.env' },
      {
        names: ['.env.local', '.env.test'],
      },
    ])('only restarts for root dotenv files ($names)', ({ names }) => {
      const files = [names].flat()
      for (const file of files) {
        writeFileSync(join(tempDir, file), 'original')
      }
      withWatcher(() => {
        for (const file of files) {
          touch(tempDir, file)
        }
        expect(restart).not.toHaveBeenCalled()

        for (const file of files) {
          for (const dir of [tempSubdir, tempDir]) {
            writeFileSync(join(dir, file), 'changed')
            notify(dir, file)
          }
        }
        expect(restart.mock.calls.map(([path]) => path)).toEqual(files.map(file => join(tempDir, file)))
        expect(reload).not.toHaveBeenCalled()
      }, names)
    })

    it('reloads configs in existing and newly created .config directories', () => {
      const existing = join(tempDir, '.config')
      const created = join(tempSubdir, '.config')
      mkdirSync(existing)
      writeFileSync(join(existing, 'nuxt.config.ts'), 'original')
      withWatcher(() => {
        touch(existing, 'nuxt.config.ts')
        expect(reload).not.toHaveBeenCalled()

        mkdirSync(created)
        notify(tempSubdir, '.config')
        for (const dir of [existing, created]) {
          const file = join(dir, 'nuxt.config.ts')
          writeFileSync(file, 'changed')
          notify(dir, 'nuxt.config.ts')
          expect(reload).toHaveBeenCalledWith(file)
        }
      })
    })

    it('cancels pending root, layer and .config changes on close', () => {
      mkdirSync(join(tempDir, '.config'))
      withWatcher(() => {
        for (const [dir, watcher] of watchers) {
          writeFileSync(join(dir, 'nuxt.config.ts'), 'changed')
          watcher.emit('change', 'change', 'nuxt.config.ts')
        }
        expect(vi.getTimerCount()).toBe(3)
      })
      expect(vi.getTimerCount()).toBe(0)
      vi.runOnlyPendingTimers()
      expect(reload).not.toHaveBeenCalled()
    })

    it('never opens or debounces unrelated files in the root, layers or .config', () => {
      const configDir = join(tempDir, '.config')
      mkdirSync(configDir)
      const ignored = [
        [tempDir, 'app.db'],
        [tempDir, 'app.db-shm'],
        [tempSubdir, 'app.db-wal'],
        [tempSubdir, '.env'],
        [configDir, 'app.db-shm'],
        [configDir, 'nuxt.ts'],
        [configDir, 'debug.log'],
      ] as const
      for (const [dir, file] of ignored) {
        writeFileSync(join(dir, file), 'unrelated')
      }
      const shouldEmitChange = vi.spyOn(FileChangeTracker.prototype, 'shouldEmitChange')
      withWatcher(() => {
        expect(openSync).not.toHaveBeenCalled()
        for (const [dir, file] of ignored) {
          const watcher = watchers.get(dir)!
          watcher.emit('change', 'change', file)
          watcher.emit('change', 'change', null)
          watcher.emit('change', 'change', Buffer.from('nuxt.config.ts'))
        }
        expect(vi.getTimerCount()).toBe(0)
        vi.runOnlyPendingTimers()
        expect(shouldEmitChange).not.toHaveBeenCalled()
        expect(openSync).not.toHaveBeenCalled()
      })
    })
  })

  it.skipIf(process.platform === 'win32').each(['prime', 'change'])('preserves SQLite WAL locks during %s', async (phase) => {
    const path = join(tempDir, 'app.db')
    const start = () => createConfigWatcher(tempDir, '.env', vi.fn(), vi.fn())
    const changed = vi.fn()
    let close: (() => void) | undefined
    let db: DatabaseSync | undefined
    try {
      if (phase === 'change') {
        vi.useFakeTimers()
        close = start()
        watchers.get(tempDir)!.on('change', changed)
      }

      db = new DatabaseSync(path)
      db.exec('PRAGMA journal_mode = WAL; CREATE TABLE entries (id INTEGER PRIMARY KEY); INSERT INTO entries VALUES (1)')
      if (phase === 'prime') {
        close = start()
      }
      else {
        // macOS may coalesce creation events. Touch both files without opening them until fs.watch sees both.
        await vi.waitFor(() => {
          utimesSync(path, new Date(), new Date())
          utimesSync(`${path}-shm`, new Date(), new Date())
          expect(changed).toHaveBeenCalledWith(expect.any(String), 'app.db')
          expect(changed).toHaveBeenCalledWith(expect.any(String), 'app.db-shm')
        })
        vi.runOnlyPendingTimers()
      }

      // Closing an unrelated descriptor for the database releases this process's POSIX locks.
      expect(existsSync(`${path}-wal`)).toBe(true)
      execFileSync(process.execPath, ['--input-type=module', '-', path], {
        input: `
          import { DatabaseSync } from 'node:sqlite'
          const db = new DatabaseSync(process.argv[2])
          try { db.exec('INSERT INTO entries VALUES (2)') }
          finally { db.close() }
        `,
        stdio: 'pipe',
        timeout: 3000,
      })
      expect(existsSync(`${path}-wal`)).toBe(true)
      db.exec('INSERT INTO entries VALUES (3)')
      const reader = new DatabaseSync(path)
      try {
        expect(reader.prepare('SELECT id FROM entries ORDER BY id').all()).toEqual([
          { id: 1 },
          { id: 2 },
          { id: 3 },
        ])
      }
      finally {
        reader.close()
      }
    }
    finally {
      close?.()
      db?.close()
    }
  })
})

describe('getLocalLayerDirs', () => {
  const cwd = '/project'

  it('collects local layer directories (via cwd or config.rootDir)', () => {
    const layers = [
      { cwd: '/project' }, // the project itself
      { cwd: '/project/layers/common' },
      {
        config: { rootDir: '/project/layers/ui' },
      }, // fallback to config.rootDir
    ]

    expect(getLocalLayerDirs(layers, cwd)).toEqual([
      '/project/layers/common',
      '/project/layers/ui',
    ])
  })

  it('skips the project root, node_modules and out-of-tree layers', () => {
    const layers = [
      { cwd: '/project' },
      { cwd: '/project/node_modules/some-theme' },
      { cwd: '/other/external-layer' },
      { cwd: '/projectile' }, // shares a prefix but is not inside the project
      { cwd: '/project/layers/common' },
    ]

    expect(getLocalLayerDirs(layers, cwd)).toEqual(['/project/layers/common'])
  })

  it('ignores layers without a directory and de-duplicates', () => {
    const layers = [
      { config: null },
      {},
      { cwd: '/project/layers/common' },
      { cwd: '/project/layers/common' },
    ]

    expect(getLocalLayerDirs(layers, cwd)).toEqual(['/project/layers/common'])
  })
})
