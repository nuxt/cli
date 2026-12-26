import type { DetectResult } from 'package-manager-detector'
import type { TSConfig } from 'pkg-types'
import { existsSync, readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import os from 'node:os'
import process from 'node:process'

import { styleText } from 'node:util'
import v8 from 'node:v8'
import { cancel, confirm, isCancel, select } from '@clack/prompts'
import { defineCommand } from 'citty'
import { resolveModulePath } from 'exsolve'
import { dirname, resolve } from 'pathe'
import { readPackageJSON, readTSConfig } from 'pkg-types'
import { hasTTY } from 'std-env'
import { x } from 'tinyexec'

import { askQuestion } from '../utils/console'
import { formatDuration } from '../utils/formatting'
import { logger } from '../utils/logger'
import { resolveRootDir } from '../utils/paths'
import { firstErrorLine, reportProgramStatus } from '../utils/program-status'
import { withNodePath } from '../utils/resolve-nuxt'
import { createSpinner } from '../utils/spinner'
import { discardBuildInfo, resolveCacheKey, resolveIncrementalArgs } from '../utils/typecheck-cache'
import { dotEnvArgs, extendsArgs, logLevelArgs, rootDirArgs } from './_shared'

type TypeChecker = 'vue-tsc' | 'golar' | 'tsc'

interface TypeCheckerSetup {
  checker: TypeChecker
  bin: string
}

interface ResolvedTypeChecker {
  bin?: string
  missing: string[]
}

interface TypeCheckerBackend {
  label: string
  hint: string
  packages: readonly string[]
  docs?: string
  /** Config files whose presence makes this checker the preferred one. */
  configFiles?: readonly string[]
  /** A package whose presence makes this checker the preferred one. */
  optInPackage?: string
  /** Extra note shown alongside install instructions in non-interactive mode. */
  configNote?: string
  resolve: (cwd: string, options?: { cache?: boolean }) => ResolvedTypeChecker
  args: (supportsProjects: boolean) => string[]
  /** Entry files of the packages whose versions key the incremental build info cache. */
  cachePackages: (cwd: string, bin: string) => Array<string | undefined>
  ensureConfig?: (cwd: string) => Promise<void>
}

const MIN_NATIVE_TS_VERSION = '7.1'
// installs TypeScript 7 beside an older `typescript` that other tools still need
const NATIVE_TS_ALIAS = `@typescript/native@npm:typescript@^${MIN_NATIVE_TS_VERSION}`

const GOLAR_CONFIG_FILES = [
  'golar.config.js',
  'golar.config.ts',
  'golar.config.mjs',
  'golar.config.mts',
  'golar.config.cjs',
  'golar.config.cts',
] as const

const GOLAR_CONFIG_TEMPLATE = `import { defineConfig } from 'golar/unstable'
import '@golar/vue'

export default defineConfig({})
`

const TYPE_CHECKERS: Record<TypeChecker, TypeCheckerBackend> = {
  'vue-tsc': {
    label: 'vue-tsc',
    hint: 'Vue\'s official TypeScript checker',
    packages: ['typescript', 'vue-tsc'],
    resolve(cwd, { cache = true } = {}) {
      const from = withNodePath(cwd)
      const typescript = resolveModulePath('typescript', { from, try: true, cache })
      const bin = resolveModulePath('vue-tsc/bin/vue-tsc.js', { from, try: true, cache })
      return {
        bin: bin ?? undefined,
        missing: [
          ...(!typescript
            ? ['typescript']
            : []),
          ...(!bin
            ? ['vue-tsc']
            : []),
        ],
      }
    },
    args: supportsProjects => supportsProjects
      ? ['-b', '--noEmit']
      : ['--noEmit'],
    cachePackages: (_cwd, bin) => [
      bin,
      resolveModulePath('typescript', { from: bin, try: true }),
    ],
  },
  'golar': {
    label: 'Golar',
    hint: 'Native-speed type-checking powered by typescript-go',
    packages: ['golar', '@golar/vue'],
    docs: 'https://golar.dev/languages/vue/',
    configFiles: GOLAR_CONFIG_FILES,
    configNote: `Golar also requires a ${styleText('cyan', 'golar.config.ts')} file. One will be created automatically the first time Golar is used.`,
    resolve(cwd, { cache = true } = {}) {
      const bin = resolveGolarBin(cwd, cache)
      const vuePlugin = resolveModulePath('@golar/vue', {
        from: withNodePath(cwd),
        try: true,
        cache,
      })
      return {
        bin,
        missing: [
          ...(!bin
            ? ['golar']
            : []),
          ...(!vuePlugin
            ? ['@golar/vue']
            : []),
        ],
      }
    },
    args: supportsProjects => supportsProjects
      ? ['tsc', '--build', '--noEmit']
      : ['tsc', '--noEmit'],
    cachePackages: (cwd, bin) => [
      bin,
      resolveModulePath('@golar/vue', {
        from: withNodePath(cwd),
        try: true,
      }),
    ],
    ensureConfig: ensureGolarConfig,
  },
  'tsc': {
    label: 'TypeScript (content mapper)',
    hint: 'TypeScript 7\'s native tsc checking .vue files through @vue/content-mapper',
    packages: ['typescript', '@vue/content-mapper'],
    docs: 'https://www.npmjs.com/package/@vue/content-mapper',
    optInPackage: '@vue/content-mapper',
    configNote: `Requires TypeScript ${MIN_NATIVE_TS_VERSION} or later. To keep ${styleText('cyan', 'typescript')} on an older version for other tools, install it as ${styleText('cyan', '@typescript/native')} instead: ${styleText('bold', `npm i -D ${NATIVE_TS_ALIAS}`)}`,
    resolve(cwd, { cache = true } = {}) {
      const bin = resolveNativeTscBin(cwd, cache)
      const contentMapper = resolveModulePath('@vue/content-mapper', {
        from: withNodePath(cwd),
        try: true,
        cache,
      })
      return {
        bin,
        missing: [
          ...(!bin
            ? [
                resolveModulePath('typescript/package.json', {
                  from: withNodePath(cwd),
                  try: true,
                  cache,
                })
                  ? NATIVE_TS_ALIAS
                  : 'typescript',
              ]
            : []),
          ...(!contentMapper
            ? ['@vue/content-mapper']
            : []),
        ],
      }
    },
    // `--runExternalCode` is required to run content mappers, and `-b` must be the first argument.
    args: supportsProjects => supportsProjects
      ? ['-b', '--runExternalCode', '--noEmit']
      : ['--runExternalCode', '--noEmit'],
    cachePackages: (cwd, bin) => [
      bin,
      resolveModulePath('@vue/content-mapper', {
        from: withNodePath(cwd),
        try: true,
      }),
    ],
  },
}

const CHECKER_PRIORITY = Object.keys(TYPE_CHECKERS) as TypeChecker[]

export default defineCommand({
  meta: {
    name: 'typecheck',
    description: 'Runs type-checking throughout your app using `vue-tsc`, Golar or `tsc`.',
  },
  args: {
    ...rootDirArgs,
    ...logLevelArgs,
    ...dotEnvArgs,
    ...extendsArgs,
    checker: {
      type: 'string',
      description: 'Type checker to use',
      valueHint: CHECKER_PRIORITY.join('|'),
    },
    build: {
      type: 'boolean',
      alias: 'b',
      description: 'Type-check in build mode, using TypeScript project references (detected automatically by default)',
      negativeDescription: 'Type-check without TypeScript project references',
    },
    incremental: {
      type: 'boolean',
      description: 'Reuse type information from previous runs',
      negativeDescription: 'Type-check from scratch, without reusing type information from previous runs',
      default: true,
    },
  },
  async run(ctx) {
    process.env.NODE_ENV = process.env.NODE_ENV || 'production'

    const cwd = resolveRootDir(ctx.args)

    const checkerArg = ctx.args.checker
    if (checkerArg && !Object.hasOwn(TYPE_CHECKERS, checkerArg)) {
      logger.error(`Unknown type checker ${styleText('cyan', checkerArg)}. Expected one of: ${CHECKER_PRIORITY.join(', ')}.`)
      process.exitCode = 1
      return
    }

    const typechecker = await resolveTypeChecker(cwd, checkerArg as TypeChecker | undefined)
    if (!typechecker) {
      process.exitCode = 1
      return
    }

    // Overrides may not be serialisable, so they are applied in this process.
    const hasOverrides = Object.keys(ctx.data?.overrides ?? {}).length > 0
    const { writeTypes, writeTypesInChild } = await import('../utils/write-types')
    reportProgramStatus({ state: 'working', message: 'Generating types' })
    let tsConfig: TSConfig
    try {
      ;[tsConfig] = await Promise.all([
        readTSConfig(cwd).catch(() => ({} as TSConfig)),
        (hasOverrides ? writeTypes : writeTypesInChild)({
          cwd,
          dotenv: ctx.args.dotenv,
          logLevel: ctx.args.logLevel as 'silent' | 'info' | 'verbose',
          overrides: {
            ...ctx.data?.overrides,
            ...(ctx.args.extends.length > 0 && { extends: ctx.args.extends }),
          },
        }),
      ])
    }
    catch (error) {
      reportProgramStatus({
        state: 'error',
        message: firstErrorLine(error, 'Failed to generate types'),
      })
      throw error
    }

    const useProjectReferences = ctx.args.build ?? supportsProjectReferences(tsConfig)

    if (ctx.args.build === undefined && !useProjectReferences && hasNuxtProjectReferences(tsConfig)) {
      logger.warn(`Your ${styleText('cyan', 'tsconfig.json')} references Nuxt's generated project configs but also includes source files of its own, so type-checking will not run in build mode. Add ${styleText('cyan', '"files": []')} to your ${styleText('cyan', 'tsconfig.json')}, or pass ${styleText('cyan', '--build')} to override.`)
    }

    const backend = TYPE_CHECKERS[typechecker.checker]
    const args = backend.args(useProjectReferences)
    if (useProjectReferences && supportsProjectReferences(tsConfig)) {
      if (!ctx.args.incremental) {
        await discardBuildInfo(cwd)
      }
      else {
        const cacheKey = resolveCacheKey(backend.cachePackages(cwd, typechecker.bin))
        if (cacheKey) {
          args.push(...await resolveIncrementalArgs(cwd, cacheKey))
        }
      }
    }

    // Golar type-checks in Go, outside of the V8 heap.
    const heap = typechecker.checker === 'vue-tsc'
      ? resolveCheckerHeap()
      : undefined
    const start = Date.now()
    reportProgramStatus({ state: 'working', message: `Type-checking with ${backend.label}` })
    const proc = x(typechecker.bin, args, {
      nodeOptions: {
        stdio: 'inherit',
        cwd,
        ...(heap?.nodeOptions && {
          env: { NODE_OPTIONS: heap.nodeOptions },
        }),
      },
    })
    const result = await proc.then(undefined, (error: unknown) => {
      reportProgramStatus({
        state: 'error',
        message: firstErrorLine(error, 'Failed to run type checker'),
      })
      throw error
    })
    const duration = formatDuration(Date.now() - start)
    // On Windows, Node exits with code 134 instead of raising `SIGABRT`.
    const signal = proc.signalCode ?? (process.platform === 'win32' && result.exitCode === 134
      ? 'SIGABRT'
      : null)

    if (signal) {
      const exitCode = reportKilledChecker(signal, duration, heap?.limit)
      reportProgramStatus({ state: 'error', message: `Type-checking killed by ${signal} after ${duration}` })
      process.exitCode = result.exitCode ?? exitCode
      return
    }

    if (result.exitCode === 0) {
      if (hasTTY) {
        logger.success(`Type check passed in ${styleText('cyan', duration)}.`)
      }
      reportProgramStatus({ state: 'done', message: `Type check passed in ${duration}` })
      return
    }

    if (hasTTY) {
      logger.error(`Type check failed in ${styleText('cyan', duration)}.`)
    }
    reportProgramStatus({ state: 'error', message: `Type check failed in ${duration}` })
    process.exitCode = result.exitCode ?? 1
  },
})

const NUXT_PROJECT_REFERENCE_RE = /(?:^|[/\\])tsconfig\.(?:app|server|shared|node)\.json$/
const MAX_OLD_SPACE_SIZE_RE = /--max[-_]old[-_]space[-_]size[=\s]+(\d+)/
const MAX_CHECKER_HEAP_MB = 8192
const MB = 1024 * 1024

/**
 * Report a checker killed by a signal, even without a TTY, and return the exit code to use:
 * `128 + signal number`, following the shell convention.
 */
function reportKilledChecker(signal: string, duration: string, heapLimit?: number): number {
  // `SIGKILL` is sent by the kernel OOM killer, `SIGABRT` by V8 when it reaches its heap limit.
  const outOfMemory = signal === 'SIGKILL' || signal === 'SIGABRT'
    ? ', which usually means it ran out of memory'
    : ''
  const heapHint = signal === 'SIGABRT' && heapLimit
    ? ` Its heap was limited to ${styleText('cyan', `${heapLimit} MB`)}. Set ${styleText('bold', 'NODE_OPTIONS=--max-old-space-size=<MB>')} to raise it.`
    : ''
  logger.error(`Type-checking was killed by ${styleText('bold', signal)} after ${styleText('cyan', duration)}${outOfMemory}.${heapHint}`)

  const signalNumber = os.constants.signals[signal as NodeJS.Signals] as number | undefined
  return signalNumber
    ? 128 + signalNumber
    : 1
}

/**
 * Heap limit of the checker in MB, with the `NODE_OPTIONS` that set it if they differ from the inherited ones.
 *
 * Unless set by the user, this is half of the memory of the machine or container, bounded by the memory
 * currently available and by `MAX_CHECKER_HEAP_MB`, and never below V8's default.
 */
function resolveCheckerHeap(): { limit: number, nodeOptions?: string } {
  const nodeOptions = process.env.NODE_OPTIONS
  const inherited = nodeOptions?.match(MAX_OLD_SPACE_SIZE_RE)
  if (inherited) {
    return {
      limit: Number(inherited[1]),
    }
  }

  const withLimit = (limit: number) => ({
    limit,
    nodeOptions: [nodeOptions, `--max-old-space-size=${limit}`].filter(Boolean).join(' '),
  })

  const own = process.execArgv.join(' ').match(MAX_OLD_SPACE_SIZE_RE)
  if (own) {
    return withLimit(Number(own[1]))
  }

  const defaultLimit = Math.round(v8.getHeapStatistics().heap_size_limit / MB)
  const total = os.totalmem()
  const constrained = process.constrainedMemory()
  const memory = constrained > 0 && constrained < total
    ? constrained
    : total
  const limit = Math.floor(Math.min(memory / 2, process.availableMemory(), MAX_CHECKER_HEAP_MB * MB) / MB)
  return limit > defaultLimit
    ? withLimit(limit)
    : { limit: defaultLimit }
}

/**
 * Whether a tsconfig is a solution-style config, as used by Nuxt's project references setup.
 *
 * Building a config that has input files of its own alongside references makes TypeScript apply
 * `--noEmit` to every referenced project, which fails with `TS6310` for emitting projects.
 */
function supportsProjectReferences(config: TSConfig): boolean {
  if (!config.references?.length) {
    return false
  }
  return config.files?.length === 0 && !config.include?.length
}

function hasNuxtProjectReferences(config: TSConfig): boolean {
  return !!config.references?.some(reference => reference.path && NUXT_PROJECT_REFERENCE_RE.test(reference.path))
}

async function resolveTypeChecker(cwd: string, preferred?: TypeChecker): Promise<TypeCheckerSetup | undefined> {
  const priority = preferred
    ? [preferred]
    : detectCheckerPriority(cwd)

  for (const checker of priority) {
    const resolved = TYPE_CHECKERS[checker].resolve(cwd)
    if (resolved.bin && resolved.missing.length === 0) {
      await TYPE_CHECKERS[checker].ensureConfig?.(cwd)
      return { checker, bin: resolved.bin }
    }
  }

  return await promptTypeCheckerInstall(cwd, preferred)
}

function detectCheckerPriority(cwd: string): TypeChecker[] {
  const configured = CHECKER_PRIORITY.filter(checker => isCheckerOptedIn(checker, cwd))
  return [
    ...configured,
    ...CHECKER_PRIORITY.filter(checker => !configured.includes(checker)),
  ]
}

function hasCheckerConfig(checker: TypeChecker, cwd: string) {
  return TYPE_CHECKERS[checker].configFiles?.some(file => existsSync(resolve(cwd, file))) ?? false
}

function isCheckerOptedIn(checker: TypeChecker, cwd: string) {
  const { optInPackage } = TYPE_CHECKERS[checker]
  return hasCheckerConfig(checker, cwd) || (!!optInPackage && !!resolveModulePath(optInPackage, {
    from: withNodePath(cwd),
    try: true,
  }))
}

/** The `bin/tsc` of the `typescript` package if it is TypeScript 7.1 or later, else of `@typescript/native`. */
function resolveNativeTscBin(cwd: string, cache = true): string | undefined {
  for (const name of ['typescript', '@typescript/native']) {
    const manifest = resolveModulePath(`${name}/package.json`, {
      from: withNodePath(cwd),
      try: true,
      cache,
    })
    if (!manifest) {
      continue
    }
    try {
      const { version } = JSON.parse(readFileSync(manifest, 'utf8')) as { version?: string }
      const [major = 0, minor = 0] = version?.split('.').map(Number) ?? []
      const bin = resolve(dirname(manifest), 'bin/tsc')
      if ((major > 7 || (major === 7 && minor >= 1)) && existsSync(bin)) {
        return bin
      }
    }
    catch {}
  }
  return undefined
}

function resolveGolarBin(cwd: string, cache = true): string | undefined {
  const entry = resolveModulePath('golar/unstable', {
    from: withNodePath(cwd),
    try: true,
    cache,
  })
  if (!entry) {
    return undefined
  }

  let dir = dirname(entry)
  while (true) {
    const manifest = resolve(dir, 'package.json')
    if (existsSync(manifest)) {
      const { name, bin } = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: string, bin?: string | Record<string, string> }
      if (name === 'golar') {
        const relativeBin = typeof bin === 'string'
          ? bin
          : bin?.golar
        return relativeBin
          ? resolve(dir, relativeBin)
          : undefined
      }
    }
    const parent = dirname(dir)
    if (parent === dir) {
      return undefined
    }
    dir = parent
  }
}

async function ensureGolarConfig(cwd: string) {
  if (hasCheckerConfig('golar', cwd)) {
    return
  }

  const pkg = await readPackageJSON(cwd).catch(() => null)
  const filename = pkg?.type === 'module'
    ? 'golar.config.ts'
    : 'golar.config.mts'
  await writeFile(resolve(cwd, filename), GOLAR_CONFIG_TEMPLATE)
  logger.info(`Created ${styleText('cyan', filename)}`)
}

async function promptTypeCheckerInstall(cwd: string, preferred?: TypeChecker): Promise<TypeCheckerSetup | undefined> {
  const { defaultPackageManager, detectPackageManager } = await import('../utils/package-managers')
  const packageManager = await detectPackageManager(cwd) ?? defaultPackageManager
  const pmName = packageManager.name
  const devFlag = pmName === 'bun'
    ? '-d'
    : '-D'

  if (!hasTTY) {
    printInstallInstructions(pmName, devFlag, preferred
      ? [preferred]
      : CHECKER_PRIORITY)
    return
  }

  let selected = preferred
  if (!selected) {
    logger.warn(`No type checker found for ${styleText('cyan', 'nuxt typecheck')}.`)

    const answer = await askQuestion(() => select<TypeChecker>({
      message: 'Which type checker would you like to use?',
      options: CHECKER_PRIORITY.map(name => ({
        value: name,
        label: TYPE_CHECKERS[name].label,
        hint: TYPE_CHECKERS[name].hint,
      })),
      initialValue: 'vue-tsc',
    }), { kind: 'question', message: 'Which type checker would you like to use?' })

    if (isCancel(answer)) {
      cancel('Skipping installation.')
      return
    }
    selected = answer
  }

  const installCommand = formatInstallCommand(selected, pmName, devFlag)
  const { missing } = TYPE_CHECKERS[selected].resolve(cwd)

  if (missing.length > 0) {
    const installed = await installMissingPackages({
      cwd,
      packageManager,
      pmName,
      packages: missing,
      installCommand,
    })
    if (!installed) {
      return
    }
  }

  const resolved = TYPE_CHECKERS[selected].resolve(cwd, { cache: false })
  if (!resolved.bin || resolved.missing.length > 0) {
    logger.error(`Failed to resolve ${styleText('cyan', resolved.missing.join(' and ') || selected)} after installation. Please check your installation.`)
    return
  }

  await TYPE_CHECKERS[selected].ensureConfig?.(cwd)

  return { checker: selected, bin: resolved.bin }
}

function printInstallInstructions(pmCommand: string, devFlag: string, checkers: readonly TypeChecker[]) {
  logger.error(`A type checker is required for ${styleText('cyan', 'nuxt typecheck')}. Install ${checkers.length > 1
    ? 'one of the following'
    : 'it as a devDependency'}:\n`)

  for (const checker of checkers) {
    const meta = TYPE_CHECKERS[checker]
    const command = formatInstallCommand(checker, pmCommand, devFlag)
    const docs = meta.docs
      ? ` (see ${styleText('cyan', meta.docs)})`
      : ''
    logger.info(`${styleText('cyan', meta.label)}${docs}:\n\n  ${styleText('bold', command)}\n`)
    if (meta.configNote) {
      logger.info(`${meta.configNote}\n`)
    }
  }
}

function formatInstallCommand(checker: TypeChecker, pmCommand: string, devFlag: string) {
  return `${pmCommand} add ${devFlag} ${TYPE_CHECKERS[checker].packages.join(' ')}`
}

async function installMissingPackages(options: {
  cwd: string
  packageManager: DetectResult
  pmName: string
  packages: string[]
  installCommand: string
}): Promise<boolean> {
  const { cwd, packageManager, pmName, packages, installCommand } = options
  const list = packages.map(name => styleText('cyan', name)).join(' and ')
  const plural = packages.length > 1
  const devDependency = plural ? 'devDependencies' : 'a devDependency'

  const shouldInstall = await askQuestion(() => confirm({
    message: `Install ${list} as ${devDependency}?`,
    initialValue: true,
  }), { kind: 'permission', message: `Install ${packages.join(' and ')}?` })

  if (isCancel(shouldInstall) || !shouldInstall) {
    cancel(`Skipping installation. Run ${styleText('bold', installCommand)} to install manually.`)
    return false
  }

  const spin = createSpinner()
  spin.start(`Installing ${list} with ${styleText('cyan', pmName)}`)
  const { runInstall } = await import('../utils/install')
  const result = await runInstall({
    cwd,
    packageManager,
    dependencies: packages,
    dev: true,
  })
  if (result.success) {
    spin.stop(`Installed ${list}`)
    return true
  }
  spin.error(`Failed to install ${list}`)
  logger.error(result.error ?? result.output)
  logger.info(`You can install ${plural ? 'them' : 'it'} manually with:\n\n  ${styleText('bold', installCommand)}\n`)
  return false
}
