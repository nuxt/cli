import type { Nuxt } from '@nuxt/schema'

import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'
import { styleText } from 'node:util'
import { gzipSync } from 'node:zlib'

import { join, relative } from 'pathe'

import { formatBytes, visibleWidth, wrapText } from './formatting'
import { detectPackageManager } from './package-managers'

/** A JavaScript or CSS file of the client build, as Rolldown wrote it. */
export interface ClientFile {
  fileName: string
  kind: 'js' | 'css'
  size: number
  gzip: number
  isEntry: boolean
  isDynamicEntry: boolean
  /** The module the chunk is named after, such as the page or component it lazy loads. */
  source?: string
  imports: string[]
  css: string[]
  /** Assets the chunk references by URL, such as a stylesheet imported with `?url`. */
  assets: string[]
  /** What the chunk is made of, as a share of its final size. */
  modules: Array<{ id: string, size: number, importers: string[] }>
}

/** Where a module comes from: an npm package, the app itself, or a module Nuxt or Vite generate. */
interface Origin {
  kind: 'package' | 'app' | 'virtual'
  name: string
  /** Directory the package is installed in, which tells two copies of it apart. */
  dir?: string
}

interface BundleGroup {
  name: string
  kind: Origin['kind'] | 'framework' | 'css'
  size: number
}

export interface BundleSummary {
  /** JavaScript and CSS, what the bar shares out. */
  size: number
  initial: { size: number, gzip: number }
  /** Page routes, when the app uses pages. */
  routes?: number
  /** What the bundle is made of, largest first: the framework, packages, the app and its CSS. */
  groups: BundleGroup[]
  duplicates: Array<{ name: string, copies: Array<{ version?: string, importedBy: string[] }> }>
  /** App data files bundled into JavaScript, which every visit downloads and parses again. */
  data: Array<{ file: string, size: number, importedBy: string[] }>
}

const NODE_MODULES = '/node_modules/'
const APP_GROUP = 'your app'
const FRAMEWORK_GROUP = 'Nuxt & Vue'
const CSS_GROUP = 'CSS'
/** App files that are data rather than code, and better fetched than bundled. */
const DATA_RE = /\.json5?$/
const LARGE_DATA = 100_000
/** Gzipped bytes every page can load before the summary suggests lazy loading. */
const INITIAL_BUDGET = 200_000
/** The framework every Nuxt app ships; packages only it imports join it. */
const FRAMEWORK_RE = /^(?:nuxt|nuxt-nightly|vue|vue-router|unhead|@vue\/.*|@unhead\/.*)$/
/** Nuxt's app entry, which `experimental.asyncEntry` loads with a dynamic import. */
const APP_ENTRY_RE = /\/nuxt(?:-nightly)?\/dist\/app\/entry\.m?js$/
const QUERY_RE = /\?.*$/
const PACKAGE_NAME_RE = /^(@[^/]+\/[^/]+|[^/]+)/

function originOf(id: string, rootDir: string): Origin {
  if (id.startsWith('\0') || id.startsWith('virtual:') || id.includes('/.nuxt/')) {
    return { kind: 'virtual', name: 'virtual modules' }
  }
  const path = id.replace(QUERY_RE, '')
  const index = path.lastIndexOf(NODE_MODULES)
  if (index !== -1) {
    const name = path.slice(index + NODE_MODULES.length).match(PACKAGE_NAME_RE)?.[1]
    if (name) {
      return { kind: 'package', name, dir: path.slice(0, index + NODE_MODULES.length) + name }
    }
  }
  return {
    kind: 'app',
    name: relative(rootDir, path),
  }
}

/**
 * What imports a module's package from outside it, looking through the
 * package's own files: an entry that only re-exports leaves the bundle, and
 * with it the link to whatever imported the package.
 */
export function outsideImporters(id: string, rootDir: string, importersOf: (id: string) => readonly string[]): string[] {
  const dir = originOf(id, rootDir).dir
  if (!dir) {
    return [
      ...importersOf(id),
    ]
  }
  const found = new Set<string>()
  const seen = new Set([id])
  const queue = [
    ...importersOf(id),
  ]
  while (queue.length) {
    const next = queue.pop()!
    if (seen.has(next)) {
      continue
    }
    seen.add(next)
    if (originOf(next, rootDir).dir === dir) {
      queue.push(...importersOf(next))
    }
    else {
      found.add(next)
    }
  }
  return [...found]
}

interface RolldownChunk {
  type: 'chunk'
  fileName: string
  code: string
  isEntry: boolean
  isDynamicEntry: boolean
  facadeModuleId: string | null
  imports: string[]
  modules: Record<string, { renderedLength: number }>
  viteMetadata?: { importedCss: Set<string>, importedAssets: Set<string> }
}

interface RolldownAsset {
  type: 'asset'
  fileName: string
  source: string | Uint8Array
}

function byteLength(content: string | Uint8Array): number {
  return typeof content === 'string'
    ? Buffer.byteLength(content)
    : content.byteLength
}

/**
 * Read the client build out of the bundle Rolldown is about to write. Module
 * sizes are measured before minification, so each one is scaled to its share
 * of the chunk's final size: close enough to rank what a chunk is made of.
 */
export function readClientBundle(bundle: Record<string, RolldownChunk | RolldownAsset>, getImporters: (id: string) => readonly string[] = () => []): ClientFile[] {
  const files: ClientFile[] = []
  for (const output of Object.values(bundle)) {
    if (output.type === 'chunk') {
      const size = byteLength(output.code)
      // Modules that render to nothing are kept: a package's entry is often only
      // re-exports, and it is the one the app imports.
      const rendered = Object.entries(output.modules)
      const total = rendered.reduce((sum, [, module]) => sum + module.renderedLength, 0)
      files.push({
        fileName: output.fileName,
        kind: 'js',
        size,
        gzip: gzipSync(output.code).byteLength,
        isEntry: output.isEntry,
        isDynamicEntry: output.isDynamicEntry,
        source: output.facadeModuleId ?? undefined,
        imports: output.imports,
        css: [
          ...output.viteMetadata?.importedCss ?? [],
        ],
        assets: [
          ...output.viteMetadata?.importedAssets ?? [],
        ],
        modules: rendered.map(([id, module]) => ({
          id,
          size: total
            ? module.renderedLength / total * size
            : 0,
          importers: [
            ...getImporters(id),
          ],
        })),
      })
    }
    else if (output.fileName.endsWith('.css')) {
      files.push({
        fileName: output.fileName,
        kind: 'css',
        size: byteLength(output.source),
        gzip: gzipSync(output.source).byteLength,
        isEntry: false,
        isDynamicEntry: false,
        imports: [],
        css: [],
        assets: [],
        modules: [],
      })
    }
  }
  return files
}

/**
 * The files every page loads: the entry and Nuxt's app entry, which
 * `experimental.asyncEntry` turns into a dynamic import, what they import
 * statically, and their CSS. Also any stylesheet no chunk references, such as
 * the one Vite combines all CSS into when `build.cssCodeSplit` is off, which
 * Nuxt links on every page.
 */
function initialFiles(files: Map<string, ClientFile>): Set<string> {
  const initial = new Set<string>()
  const referenced = new Set([
    ...files.values(),
  ].flatMap(file => [
    ...file.css,
    ...file.assets,
  ]))
  for (const file of files.values()) {
    if (file.kind === 'css' && !referenced.has(file.fileName)) {
      initial.add(file.fileName)
    }
  }
  const visit = (fileName: string) => {
    const file = files.get(fileName)
    if (!file || initial.has(fileName)) {
      return
    }
    initial.add(fileName)
    for (const next of [
      ...file.imports,
      ...file.css,
    ]) {
      visit(next)
    }
  }
  for (const file of files.values()) {
    if (file.isEntry || (file.source && APP_ENTRY_RE.test(file.source.replace(QUERY_RE, '')))) {
      visit(file.fileName)
    }
  }
  return initial
}

interface PackageJson {
  version?: string
  dependencies?: Record<string, string>
}

function readPackageJson(dir: string): PackageJson | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  }
  catch {
    return undefined
  }
}

/**
 * The packages that make up the framework, which ship whatever the app does:
 * Nuxt and Vue, Nuxt's own dependencies, and any package only they import. A
 * package that only the app or a Nuxt module imports stays the app's own.
 */
function frameworkPackages(list: ClientFile[], rootDir: string, readPackage: (dir: string) => PackageJson | undefined): Set<string> {
  const importedBy = new Map<string, Set<string>>()
  const nuxtDependencies = new Set<string>()
  for (const file of list) {
    for (const module of file.modules) {
      const origin = originOf(module.id, rootDir)
      if (origin.kind !== 'package') {
        continue
      }
      if ((origin.name === 'nuxt' || origin.name === 'nuxt-nightly') && !importedBy.has(origin.name)) {
        for (const name of Object.keys(readPackage(origin.dir!)?.dependencies ?? {})) {
          nuxtDependencies.add(name)
        }
      }
      let from = importedBy.get(origin.name)
      if (!from) {
        importedBy.set(origin.name, from = new Set())
      }
      for (const importer of module.importers) {
        const by = originOf(importer, rootDir)
        // Nuxt's generated modules are how a Nuxt module's runtime gets in, so
        // they don't make what they import part of the framework.
        if (by.name !== origin.name) {
          from.add(by.kind === 'package'
            ? by.name
            : `${by.kind}:${by.name}`)
        }
      }
    }
  }
  // All of Nuxt's dependencies, bundled or not: one that only re-exports
  // another leaves the bundle, but still brings in what it re-exports.
  const framework = new Set([
    ...nuxtDependencies,
    ...[
      ...importedBy.keys(),
    ].filter(name => FRAMEWORK_RE.test(name)),
  ])
  let grown = true
  while (grown) {
    grown = false
    for (const [name, from] of importedBy) {
      if (!framework.has(name) && from.size && [...from].every(by => framework.has(by))) {
        framework.add(name)
        grown = true
      }
    }
  }
  return framework
}

export function summariseClientBundle(list: ClientFile[], rootDir: string, readPackage = readPackageJson): BundleSummary {
  const files = new Map(list.map(file => [file.fileName, file]))
  const initial = initialFiles(files)
  const framework = frameworkPackages(list, rootDir, readPackage)
  const groups = new Map<string, BundleGroup>()
  const packageDirs = new Map<string, Map<string, Set<string>>>()
  const data = new Map<string, BundleSummary['data'][number]>()
  const summary: BundleSummary = {
    size: 0,
    initial: { size: 0, gzip: 0 },
    groups: [],
    duplicates: [],
    data: [],
  }
  const addTo = (name: string, kind: BundleGroup['kind'], size: number) => {
    let group = groups.get(name)
    if (!group) {
      groups.set(name, group = { name, kind, size: 0 })
    }
    group.size += size
  }

  for (const file of list) {
    summary.size += file.size
    if (initial.has(file.fileName)) {
      summary.initial.size += file.size
      summary.initial.gzip += file.gzip
    }
    if (file.kind === 'css') {
      addTo(CSS_GROUP, 'css', file.size)
      continue
    }
    for (const module of file.modules) {
      const origin = originOf(module.id, rootDir)
      if (origin.kind === 'virtual' || (origin.kind === 'package' && framework.has(origin.name))) {
        addTo(FRAMEWORK_GROUP, 'framework', module.size)
      }
      else {
        addTo(origin.kind === 'app'
          ? APP_GROUP
          : origin.name, origin.kind, module.size)
      }
      // Only app files: a package's modules are named after the package.
      if (DATA_RE.test(origin.name)) {
        const entry = data.get(origin.name) ?? { file: origin.name, size: 0, importedBy: [] }
        entry.size += module.size
        for (const importer of module.importers) {
          const from = originOf(importer, rootDir).name
          if (!entry.importedBy.includes(from)) {
            entry.importedBy.push(from)
          }
        }
        data.set(origin.name, entry)
      }
      if (origin.dir) {
        let dirs = packageDirs.get(origin.name)
        if (!dirs) {
          packageDirs.set(origin.name, dirs = new Map())
        }
        let importedBy = dirs.get(origin.dir)
        if (!importedBy) {
          dirs.set(origin.dir, importedBy = new Set())
        }
        for (const importer of module.importers) {
          const from = originOf(importer, rootDir).name
          if (from !== origin.name) {
            importedBy.add(from)
          }
        }
      }
    }
  }

  summary.groups = [
    ...groups.values(),
  ].filter(group => group.size > 0).sort((a, b) => b.size - a.size)
  summary.data = [
    ...data.values(),
  ].filter(entry => entry.size >= LARGE_DATA).sort((a, b) => b.size - a.size)
  for (const [name, dirs] of packageDirs) {
    if (dirs.size > 1) {
      summary.duplicates.push({
        name,
        copies: [...dirs].map(([dir, importedBy]) => ({
          version: readPackage(dir)?.version,
          importedBy: [...importedBy],
        })),
      })
    }
  }
  return summary
}

/** Whole bytes: module sizes are a share of their chunk, so rarely a whole number. */
const formatSize = (bytes: number) => formatBytes(Math.round(bytes))

/** Segments of the bar with a name of their own; the rest share one. */
const BAR_GROUPS = 4
const BAR_MAX_WIDTH = 60
const BAR_COLORS = ['cyan', 'green', 'yellow', 'magenta'] as const
/** Without colours, each segment needs its own character to be told apart. */
const BAR_GLYPHS = ['█', '▓', '▒', '▪']
const REST_GLYPH = '░'

function listNames(names: string[]): string {
  const shown = names.slice(0, 2).join(', ')
  return names.length > 2
    ? `${shown} +${names.length - 2}`
    : shown
}

/** The range a caret dependency on `version` accepts: copies in the same one can be merged. */
function compatibleRange(version: string): string {
  const [major, minor] = version.split('.')
  return major === '0'
    ? `0.${minor}`
    : major!
}

function compareVersions(a: string, b: string): number {
  const left = a.split(/[.-]/).map(Number)
  const right = b.split(/[.-]/).map(Number)
  for (let index = 0; index < 3; index++) {
    const difference = (left[index] || 0) - (right[index] || 0)
    if (difference) {
      return difference
    }
  }
  return 0
}

function hints(summary: BundleSummary, dedupeCommand?: string): string[] {
  const hints: string[] = []
  if (summary.initial.gzip > INITIAL_BUDGET) {
    hints.push(`Every page loads ${formatSize(summary.initial.gzip)} gzip, over the ${INITIAL_BUDGET / 1000} kB budget. Lazy load the pages, components and packages the first render doesn't need.`)
  }
  for (const entry of summary.data) {
    const by = entry.importedBy.length
      ? `${listNames(entry.importedBy)} bundles`
      : 'The bundle includes'
    hints.push(`${by} ${styleText('cyan', entry.file)} (${formatSize(entry.size)}). Fetch it at runtime instead of importing it.`)
  }
  for (const { name, copies } of summary.duplicates) {
    const versions = copies.map(copy => [copy.version ?? 'unknown version', copy.importedBy.length && styleText('dim', `via ${listNames(copy.importedBy)}`)].filter(Boolean).join(' '))
    const known = copies.every(copy => copy.version)
    const ranges = new Set(copies.map(copy => copy.version && compatibleRange(copy.version)))
    const [oldest, ...newer] = [...copies].sort((a, b) => compareVersions(a.version!, b.version!))
    const fix = known && ranges.size === 1 && dedupeCommand
      ? `Run ${styleText('cyan', dedupeCommand)} to merge them.`
      : known && ranges.size > 1 && oldest!.importedBy.length
        ? `The major versions differ: update ${listNames(oldest!.importedBy)} to a version that uses ${name} ${compatibleRange(newer.at(-1)!.version!)}.`
        : 'Deduplicate it in your lockfile.'
    hints.push(`${styleText('cyan', name)} is bundled ${copies.length} times: ${versions.join(', ')}. ${fix}`)
  }
  return hints
}

/** Items joined by `separator`, starting a new line rather than splitting an item. */
function joinWrapped(items: string[], separator: string, columns: number): string[] {
  const lines: string[] = []
  for (const item of items) {
    const last = lines.at(-1)
    if (last !== undefined && visibleWidth(last + separator + item) <= columns) {
      lines[lines.length - 1] = last + separator + item
    }
    else {
      lines.push(item)
    }
  }
  return lines
}

/** The whole bundle as one bar, its largest parts in their own colour, and a legend under it. */
function bundleBar(summary: BundleSummary, columns: number): string[] {
  if (!summary.size) {
    return []
  }
  const width = Math.max(10, Math.min(BAR_MAX_WIDTH, columns))
  const colors = styleText('red', ' ') !== ' '
  const named = summary.groups.slice(0, BAR_GROUPS)
  const restCount = summary.groups.length - named.length
  const rest = `${restCount} other${restCount === 1
    ? ''
    : 's'}`
  const parts = [
    ...named.map(group => ({ name: group.name, size: group.size })),
    ...(restCount
      ? [
          { name: rest, size: summary.size - named.reduce((sum, group) => sum + group.size, 0) },
        ]
      : []),
  ]
  // Every part gets at least one cell, and the cells left over go to the
  // parts that lost most to rounding, so the bar is always `width` wide.
  const exact = parts.map(part => part.size / summary.size * width)
  const cells = exact.map(cell => Math.max(1, Math.floor(cell)))
  // A part rounded up to its one cell is already past its share, so it comes last.
  const order = parts.map((part, index) => index).sort((a, b) => (exact[b]! - cells[b]!) - (exact[a]! - cells[a]!))
  let spare = width - cells.reduce((sum, count) => sum + count, 0)
  for (let index = 0; spare > 0; spare--, index++) {
    cells[order[index % order.length]!]!++
  }
  // Small parts rounded up to a cell can overfill the bar: the largest gives them room.
  for (; spare < 0; spare++) {
    cells[cells.indexOf(Math.max(...cells))]!--
  }
  const glyph = (index: number) => {
    if (index >= named.length) {
      return styleText('dim', REST_GLYPH)
    }
    return colors
      ? styleText(BAR_COLORS[index]!, '█')
      : BAR_GLYPHS[index]!
  }
  const bar = parts.map((part, index) => glyph(index).repeat(cells[index]!)).join('')
  const share = (size: number) => {
    const percent = size / summary.size * 100
    return percent < 1
      ? '<1%'
      : percent > 99 && percent < 100
        ? '>99%'
        : `${Math.round(percent)}%`
  }
  const legend = parts.map((part, index) => `${glyph(index)} ${part.name} ${styleText('dim', share(part.size))}`)
  return [
    bar,
    ...joinWrapped(legend, '  ', columns),
  ]
}

/**
 * The summary printed at the end of `nuxt build`, wrapped to `columns`.
 * `projectDir` is the project relative to the current directory, which the
 * analyzer command names when it is not the current one. `dedupeCommand` is
 * the package manager's command to merge duplicated packages, if it has one.
 */
export function formatClientBundle(summary: BundleSummary, { columns = 80, projectDir = '', dedupeCommand }: { columns?: number, projectDir?: string, dedupeCommand?: string } = {}): string {
  // No bundle total: the build report's `Client` line gives it, counting every file the build writes.
  const facts = [
    ...(summary.routes === undefined
      ? []
      : [`${summary.routes} route${summary.routes === 1
          ? ''
          : 's'}`]),
    `${styleText('dim', 'every page loads')} ${formatSize(summary.initial.gzip)} ${styleText('dim', 'gzip')}`,
  ]
  const lines = [
    ...joinWrapped([
      `${styleText('bold', 'Bundle (client)')}  ${facts[0]}`,
      ...facts.slice(1),
    ], styleText('dim', ' · '), columns),
    ...bundleBar(summary, columns),
  ]

  // Hints wrap rather than truncate: each is a sentence to act on, so its
  // continuation rows hang under its text rather than under the marker.
  const found = hints(summary, dedupeCommand).flatMap(hint => wrapText(hint, columns - 2).map((row, index) => `${index
    ? ' '
    : styleText('yellow', '!')} ${row}`))
  const analyze = `npx nuxt analyze${projectDir
    ? ` ${/\s/.test(projectDir)
      ? JSON.stringify(projectDir)
      : projectDir}`
    : ''}`
  const footer = styleText('dim', `See what each chunk imports with ${styleText('cyan', analyze)}`)
  // A command split across lines can't be copied, so it gets a line of its own instead.
  const footerLines = visibleWidth(footer) <= columns
    ? [footer]
    : [
        styleText('dim', 'See what each chunk imports with'),
        styleText('cyan', analyze),
      ]
  return [
    ...lines,
    ...(found.length
      ? ['', ...found]
      : []),
    '',
    ...footerLines,
  ].join('\n')
}

/** The command that merges duplicated packages, for package managers that have one. */
export async function dedupeCommandFor(rootDir: string): Promise<string | undefined> {
  const agent = (await detectPackageManager(rootDir))?.agent
  return agent === 'npm' || agent === 'pnpm'
    ? `${agent} dedupe`
    : agent === 'yarn@berry'
      ? 'yarn dedupe'
      : undefined
}

/** The page routes the app ends up with, nested ones included, each path once. */
export function countRoutes(pages: Array<{ path: string, children?: unknown[] }>): number {
  const paths = new Set<string>()
  const visit = (list: typeof pages, prefix: string) => {
    for (const page of list) {
      const path = page.path.startsWith('/')
        ? page.path
        : `${prefix}/${page.path}`
      paths.add(path.replace(/\/+/g, '/').replace(/(.)\/$/, '$1'))
      visit((page.children ?? []) as typeof pages, path)
    }
  }
  visit(pages, '')
  return paths.size
}

/**
 * Collect the client build while Vite writes it, so `nuxt build` can end with
 * what it shipped. Returns undefined until the client is built, and always
 * with a builder other than Vite.
 */
export function collectClientBundle(nuxt: Nuxt): () => BundleSummary | undefined {
  let files: ClientFile[] | undefined
  let routes: number | undefined
  nuxt.hook('pages:resolved', (pages) => {
    routes = countRoutes(pages)
  })
  nuxt.hook('vite:extendConfig', (config, { isClient }) => {
    if (!isClient) {
      return
    }
    config.plugins?.push({
      name: 'nuxi:client-bundle-summary',
      applyToEnvironment: environment => environment.name === 'client',
      generateBundle: {
        // After Vite's CSS plugin, which emits the combined stylesheet of a
        // build without CSS code splitting in this same hook.
        order: 'post',
        handler(_options, bundle) {
          const importersOf = (id: string) => {
            const info = this.getModuleInfo(id)
            return info
              ? [
                  ...info.importers,
                  ...info.dynamicImporters,
                ]
              : []
          }
          files = readClientBundle(
            bundle as unknown as Record<string, RolldownChunk | RolldownAsset>,
            id => outsideImporters(id, nuxt.options.rootDir, importersOf),
          )
        },
      },
    })
  })
  return () => files && {
    ...summariseClientBundle(files, nuxt.options.rootDir),
    routes,
  }
}
