import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createConfigWatcher, FileChangeTracker, getLocalLayerDirs } from '../../src/dev/config-watcher'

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

  it('should only prime entries accepted by the filter', async () => {
    const ignoredFile = join(tempDir, 'unrelated.db')
    await writeFile(testFile, 'config content')
    await writeFile(ignoredFile, 'db content')

    fileWatcher.prime(tempDir, false, name => name === 'test-config.js')

    expect(fileWatcher.shouldEmitChange(testFile)).toBe(false)
    // Unprimed files are treated as unseen (first check returns true).
    expect(fileWatcher.shouldEmitChange(ignoredFile)).toBe(true)
  })
})

describe('createConfigWatcher', () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'nuxt-cli-config-watcher-'))
  })

  afterEach(async () => {
    if (existsSync(tempDir)) {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('reloads on config changes and restarts on dotenv changes without acting on unrelated files', async () => {
    const configPath = join(tempDir, 'nuxt.config.ts')
    const envPath = join(tempDir, '.env')
    const unrelatedPath = join(tempDir, 'notes.txt')
    await writeFile(configPath, 'export default {}\n')
    await writeFile(envPath, 'FOO=1\n')
    await writeFile(unrelatedPath, 'initial\n')

    const shouldEmitSpy = vi.spyOn(FileChangeTracker.prototype, 'shouldEmitChange')
    const onRestart = vi.fn()
    const onReload = vi.fn()
    const close = createConfigWatcher(tempDir, '.env', onRestart, onReload)

    try {
      await writeFile(unrelatedPath, 'updated\n')
      await writeFile(configPath, 'export default { ssr: false }\n')
      await writeFile(envPath, 'FOO=2\n')

      await vi.waitFor(() => {
        expect(onReload).toHaveBeenCalledWith(configPath)
        expect(onRestart).toHaveBeenCalledWith(envPath)
      }, { timeout: 2000 })

      expect(onReload).toHaveBeenCalledTimes(1)
      expect(onRestart).toHaveBeenCalledTimes(1)
      expect(shouldEmitSpy).not.toHaveBeenCalledWith(unrelatedPath)
    }
    finally {
      shouldEmitSpy.mockRestore()
      close()
    }
  })

  it.skipIf(process.platform === 'win32')('does not drop SQLite WAL file locks in the project root', async () => {
    const dbPath = join(tempDir, 'app.db')
    const db = new DatabaseSync(dbPath)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)')
    db.prepare('INSERT INTO notes (body) VALUES (?)').run('before-watch-1')

    // Starting the watcher must not open/close app.db or app.db-shm while priming,
    // and subsequent writes must not cause the watcher to open/close them either.
    const close = createConfigWatcher(tempDir, '.env', vi.fn(), vi.fn())

    try {
      // A second process opens, writes, and closes the database. If priming opened
      // and closed app.db / app.db-shm in this process, POSIX fcntl locks were
      // dropped and the second process checkpoints & deletes app.db-wal / app.db-shm
      // while our connection is still open.
      execFileSync(
        process.execPath,
        [
          '-e',
          `import { DatabaseSync } from 'node:sqlite'
           const db = new DatabaseSync(process.argv[1])
           db.prepare('INSERT INTO notes (body) VALUES (?)').run('from-other-process-2')
           db.close()`,
          dbPath,
        ],
        { stdio: 'pipe' },
      )

      expect(existsSync(`${dbPath}-wal`)).toBe(true)

      db.prepare('INSERT INTO notes (body) VALUES (?)').run('after-other-process-3')
      await new Promise(resolve => setTimeout(resolve, 100))

      // Trigger another round after file events in tempDir have fired and debounced.
      execFileSync(
        process.execPath,
        [
          '-e',
          `import { DatabaseSync } from 'node:sqlite'
           const db = new DatabaseSync(process.argv[1])
           db.prepare('INSERT INTO notes (body) VALUES (?)').run('from-other-process-4')
           db.close()`,
          dbPath,
        ],
        { stdio: 'pipe' },
      )

      expect(existsSync(`${dbPath}-wal`)).toBe(true)
      db.prepare('INSERT INTO notes (body) VALUES (?)').run('after-other-process-5')
    }
    finally {
      close()
      db.close()
    }

    const verify = new DatabaseSync(dbPath)
    try {
      const row = verify.prepare('SELECT count(*) AS n FROM notes').get() as { n: number }
      expect(row.n).toBe(5)
    }
    finally {
      verify.close()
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
