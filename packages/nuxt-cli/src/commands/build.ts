import process from 'node:process'

import { styleText } from 'node:util'
import { defineCommand } from 'citty'

import { relative } from 'pathe'
import { resolveDotenvFileNames } from '../utils/args'
import { showBanner } from '../utils/banner'
import { BuildProgress } from '../utils/build-progress'
import { createBuildReport } from '../utils/build-report'
import { configureProjectConsola, reportThroughClack } from '../utils/console'
import { overrideEnv } from '../utils/env'

import { ActionableError } from '../utils/errors'
import { formatDuration } from '../utils/formatting'
import { clearBuildDir } from '../utils/fs'
import { loadKit } from '../utils/kit'
import { acquireLock, acquireOutputLock, formatLockError } from '../utils/lockfile'
import { intro, logBlock, logger, outro } from '../utils/logger'
import { resolveRootDir } from '../utils/paths'
import { createPhaseReporter, formatPhaseBreakdown, formatPhaseTable } from '../utils/phase-reporter'
import { startCpuProfile, stopCpuProfile } from '../utils/profile'
import { firstErrorLine, reportProgramStatus } from '../utils/program-status'
import { resolveServerBuild } from '../utils/server-build'
import { MUTED } from '../utils/terminal-theme'
import { dotEnvArgs, envNameArgs, extendsArgs, logLevelArgs, profileArgs, rootDirArgs, targetArgs } from './_shared'

/** How often a phase repeats itself where there is no animated line. */
const HEARTBEAT_INTERVAL = 5000

export default defineCommand({
  meta: {
    name: 'build',
    description: 'Build Nuxt for production deployment',
  },
  args: {
    ...rootDirArgs,
    ...logLevelArgs,
    prerender: {
      type: 'boolean',
      description: 'Build Nuxt and prerender static routes',
    },
    ...targetArgs,
    ...dotEnvArgs,
    ...envNameArgs,
    ...extendsArgs,
    ...profileArgs,
  },
  async run(ctx) {
    overrideEnv('production')

    const start = Date.now()

    const cwd = resolveRootDir(ctx.args)

    const profileArg = ctx.args.profile
    const profiling = profileArg !== undefined
    const perfValue = profileArg === 'verbose'
      ? true
      : profiling ? 'quiet' : undefined
    if (profiling) {
      await startCpuProfile()
    }

    const releaseLocks: Array<() => void> = []
    const progress = new BuildProgress()
    let stopReporting = () => {}
    let stopClackReporting = () => {}
    const unsubscribeStatus = progress.onUpdate((snapshot) => {
      if (snapshot.meter && snapshot.meter.total > 0) {
        reportProgramStatus({
          state: 'working',
          progress: Math.min(99, Math.round(snapshot.meter.done / snapshot.meter.total * 100)),
          message: `${snapshot.message} (${snapshot.meter.done}/${snapshot.meter.total})`,
        })
        return
      }
      const bundling = snapshot.phase === 'build' || snapshot.phase.startsWith('bundle:')
      reportProgramStatus({
        state: 'working',
        progress: bundling
          ? undefined
          : Math.round(snapshot.index / (snapshot.total + 1) * 100),
        message: snapshot.message,
      })
    })
    try {
      intro(styleText('cyan', 'Building Nuxt for production...'))
      stopClackReporting = reportThroughClack()

      // The phase line owns a row of the terminal, which a silent build has no
      // business drawing on. Subscribed after the intro so the first phase is
      // reported below it rather than above.
      if (ctx.args.logLevel !== 'silent') {
        const reporter = createPhaseReporter({ heartbeat: HEARTBEAT_INTERVAL })
        let unsubscribe: (() => void) | undefined
        // Assigned before subscribing, because subscribing reports the phase in
        // flight straight away: a first write that fails, on a pipe that has
        // already been closed, must still leave the terminal recoverable.
        stopReporting = () => {
          unsubscribe?.()
          reporter.stop()
        }
        unsubscribe = progress.onUpdate(reporter.update)
      }

      const kit = await loadKit(cwd)
      await configureProjectConsola(cwd)
      const nuxt = await kit.loadNuxt({
        cwd,
        ready: false,
        dotenv: {
          cwd,
          fileName: resolveDotenvFileNames(ctx.args.dotenv),
        },
        envName: ctx.args.envName, // nuxt will fall back to NODE_ENV
        overrides: {
          logLevel: ctx.args.logLevel as 'silent' | 'info' | 'verbose',
          _generate: ctx.args.prerender,
          nitro: {
            static: ctx.args.prerender,
            preset: ctx.args.target || ctx.args.preset || process.env.NITRO_PRESET || process.env.SERVER_PRESET,
          },
          ...(ctx.args.extends.length > 0 && { extends: ctx.args.extends }),
          ...ctx.data?.overrides,
          ...((perfValue || ctx.data?.overrides?.debug) && {
            debug: {
              ...ctx.data?.overrides?.debug,
              ...(perfValue && { perf: perfValue }),
            },
          }),
        },
      })

      progress.attachNuxt(nuxt)
      const report = createBuildReport(nuxt, {
        progress,
        command: ctx.args.prerender ? 'generate' : 'build',
      })
      // Imported here rather than at the top so that commands which only load
      // this file, such as `nuxt --help`, don't load the summary with it.
      const { collectClientBundle, dedupeCommandFor, formatClientBundle } = await import('../utils/client-bundle')
      const clientBundle = nuxt.options.logLevel === 'silent'
        ? undefined
        : collectClientBundle(nuxt)

      showBanner(nuxt)
      await nuxt.ready()

      const lock = acquireLock(nuxt.options.buildDir, {
        command: 'build',
        cwd,
      })
      if (lock.existing) {
        throw new ActionableError(formatLockError(lock.existing))
      }
      releaseLocks.push(lock.release)

      const serverBuild = resolveServerBuild(kit, nuxt)
      const target = serverBuild.target
      if (target) {
        logger.info(`Deploy target: ${styleText('cyan', target)}`)
      }

      const outputDir = serverBuild.dir
      const outputLock = acquireOutputLock(nuxt.options.rootDir, outputDir, {
        command: 'build',
        cwd,
      })
      if (outputLock.existing) {
        throw new ActionableError(formatLockError(outputLock.existing, {
          outputDir: relative(process.cwd(), outputDir),
        }))
      }
      releaseLocks.push(outputLock.release)

      await clearBuildDir(nuxt.options.buildDir)

      await kit.writeTypes(nuxt)

      await kit.buildNuxt(nuxt)

      stopReporting()
      progress.finish()
      const elapsed = Date.now() - start

      const bundle = clientBundle?.()
      if (bundle) {
        logBlock(formatClientBundle(bundle, {
          // Clack's gutter takes three columns of every row in a terminal.
          columns: (process.stdout.columns || 80) - 3,
          projectDir: relative(process.cwd(), nuxt.options.rootDir),
          dedupeCommand: bundle.duplicates.length
            ? await dedupeCommandFor(nuxt.options.rootDir)
            : undefined,
        }))
      }

      const verbose = nuxt.options.logLevel === 'verbose'
      const summary = nuxt.options.logLevel === 'silent'
        ? undefined
        : await report.summary(verbose)
      if (summary) {
        logger.success(summary)
      }

      if (ctx.args.prerender && !nuxt.options.ssr) {
        logger.warn(`HTML content not prerendered because ${styleText('cyan', 'ssr: false')} was set.`)
        logger.info(`You can read more in ${styleText('cyan', 'https://nuxt.com/docs/getting-started/deployment#static-hosting')}.`)
      }

      const breakdown = verbose
        ? formatPhaseTable(progress.timings)
        : formatPhaseBreakdown(progress.phaseTimings)
      const total = `Build complete in ${styleText('cyan', formatDuration(elapsed))}`
      const complete = breakdown
        ? `${total}\n${verbose
          ? breakdown
          : styleText(MUTED, breakdown)}`
        : total
      const next = ctx.args.prerender
        ? report.staticCommands(serverBuild)
        : report.commands(serverBuild)
      if (next.length) {
        logger.success(complete)
        outro(next.join('\n'))
      }
      else {
        outro(complete)
      }
      reportProgramStatus({
        state: 'done',
        message: `${ctx.args.prerender ? 'Generate' : 'Build'} complete in ${formatDuration(elapsed)}`,
      })
    }
    catch (error) {
      reportProgramStatus({
        state: 'error',
        message: firstErrorLine(error, 'Build failed'),
      })
      throw error
    }
    finally {
      unsubscribeStatus()
      stopReporting()
      stopClackReporting()
      for (const release of releaseLocks.reverse()) {
        release()
      }
      if (profiling) {
        await stopCpuProfile(cwd, 'build')
      }
    }
  },
})
