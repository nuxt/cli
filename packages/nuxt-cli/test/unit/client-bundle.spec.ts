import type { BundleSummary, ClientFile } from '../../src/utils/client-bundle'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { countRoutes, formatClientBundle, outsideImporters, readClientBundle, summariseClientBundle } from '../../src/utils/client-bundle'
import { stripAnsi } from '../../src/utils/formatting'

const root = '/app'
const pnpm = (name: string, version: string, file = 'dist/index.js') => `/app/node_modules/.pnpm/${name.replace('/', '+')}@${version}/node_modules/${name}/${file}`

function js(fileName: string, options: Partial<ClientFile> & { modules?: ClientFile['modules'] }): ClientFile {
  const size = options.size ?? options.modules?.reduce((sum, module) => sum + module.size, 0) ?? 0
  return {
    kind: 'js',
    gzip: Math.round(size / 3),
    isEntry: false,
    isDynamicEntry: false,
    imports: [],
    css: [],
    assets: [],
    modules: [],
    size,
    fileName,
    ...options,
  }
}

function css(fileName: string, size: number): ClientFile {
  return {
    fileName,
    kind: 'css',
    size,
    gzip: size / 4,
    isEntry: false,
    isDynamicEntry: false,
    imports: [],
    css: [],
    assets: [],
    modules: [],
  }
}

describe('client bundle summary', () => {
  const files = [
    js('_nuxt/entry.js', {
      isEntry: true,
      imports: ['_nuxt/vendor.js'],
      css: ['_nuxt/entry.css'],
      modules: [
        { id: '/app/app/app.vue?vue&type=script&setup=true&lang.ts', size: 2_000, importers: [] },
        {
          id: pnpm('chart.js', '4.0.0'),
          size: 60_000,
          importers: ['/app/app/app.vue?vue&type=script&setup=true&lang.ts'],
        },
        {
          id: pnpm('semver', '7.0.0'),
          size: 10_000,
          importers: ['/app/app/app.vue'],
        },
        { id: '\0vite/preload-helper.js', size: 500, importers: [] },
      ],
    }),
    js('_nuxt/vendor.js', {
      modules: [
        // Vue's parts: part of the framework row, and three packages, not three copies of one.
        {
          id: pnpm('@vue/runtime-core', '3.5.0', 'dist/runtime-core.esm-bundler.js'),
          size: 50_000,
          importers: [
            pnpm('vue', '3.5.0', 'dist/vue.runtime.esm-bundler.js'),
          ],
        },
        {
          id: pnpm('@vue/shared', '3.5.0', 'dist/shared.esm-bundler.js'),
          size: 15_000,
          importers: [
            pnpm('@vue/runtime-core', '3.5.0', 'dist/runtime-core.esm-bundler.js'),
          ],
        },
        {
          id: pnpm('vue', '3.5.0', 'dist/vue.runtime.esm-bundler.js'),
          size: 5_000,
          importers: ['/app/app/app.vue?vue&type=script&setup=true&lang.ts'],
        },
      ],
    }),
    js('_nuxt/editor.js', {
      isDynamicEntry: true,
      source: '/app/app/components/Editor.vue',
      imports: ['_nuxt/entry.js'],
      css: ['_nuxt/editor.css'],
      modules: [
        { id: '/app/app/components/Editor.vue', size: 1_000, importers: [] },
        {
          id: pnpm('monaco-editor', '0.50.0'),
          size: 200_000,
          importers: ['/app/app/components/Editor.vue'],
        },
        // A dependency's own copy, nested under the package that needs it.
        {
          id: `${pnpm('legacy', '1.0.0').replace('/dist/index.js', '')}/node_modules/semver/index.js`,
          size: 8_000,
          importers: [
            pnpm('legacy', '1.0.0'),
          ],
        },
      ],
    }),
    css('_nuxt/entry.css', 3_000),
    css('_nuxt/editor.css', 1_000),
  ]
  const versions: Record<string, string> = {
    [pnpm('semver', '7.0.0').replace('/dist/index.js', '')]: '7.0.0',
    [`${pnpm('legacy', '1.0.0').replace('/dist/index.js', '')}/node_modules/semver`]: '6.3.1',
  }
  const summary = summariseClientBundle(files, root, dir => ({ version: versions[dir] }))

  it('counts what every page loads: the entry, its static imports and their CSS, not lazy chunks', () => {
    expect(summary.initial.size).toBe(72_500 + 70_000 + 3_000)
    expect(summary.size).toBe(72_500 + 70_000 + 209_000 + 4_000)
  })

  it('counts a stylesheet no chunk imports, as with `cssCodeSplit: false`, as loaded by every page', () => {
    const combined = summariseClientBundle([
      js('_nuxt/entry.js', { isEntry: true, size: 10_000 }),
      js('_nuxt/page.js', { isDynamicEntry: true, size: 2_000 }),
      css('_nuxt/style.css', 5_000),
    ], root)
    expect(combined.initial.size).toBe(10_000 + 5_000)
  })

  it('leaves out a stylesheet a chunk only references by URL, as with `?url`', () => {
    const deferred = summariseClientBundle([
      js('_nuxt/entry.js', {
        isEntry: true,
        size: 10_000,
        assets: ['_nuxt/theme.css'],
      }),
      css('_nuxt/theme.css', 5_000),
    ], root)
    expect(deferred.initial.size).toBe(10_000)
  })

  it('counts Nuxt\'s app entry as loaded by every page when `experimental.asyncEntry` makes it a dynamic import', () => {
    const asyncEntry = summariseClientBundle([
      js('_nuxt/wrapper.js', { isEntry: true, size: 1_000 }),
      js('_nuxt/app.js', {
        isDynamicEntry: true,
        source: pnpm('nuxt', '4.7.0', 'dist/app/entry.js'),
        imports: ['_nuxt/vendor.js'],
        size: 100_000,
      }),
      js('_nuxt/vendor.js', { size: 50_000 }),
      js('_nuxt/page.js', { isDynamicEntry: true, source: '/app/app/pages/index.vue', size: 2_000 }),
    ], root)
    expect(asyncEntry.initial.size).toBe(1_000 + 100_000 + 50_000)
  })

  it('groups Nuxt, Vue, Nuxt\'s dependencies and what only they import, but not what only the app or a Nuxt module imports', () => {
    const nuxtDir = pnpm('nuxt', '4.7.0', '').replace(/\/$/, '')
    const nuxtRuntime = `${nuxtDir}/dist/app/nuxt.js`
    const nitroServer = pnpm('@nuxt/nitro-server', '4.7.0', 'dist/h3.mjs')
    const grouped = summariseClientBundle([
      js('_nuxt/entry.js', {
        isEntry: true,
        modules: [
          { id: nuxtRuntime, size: 40_000, importers: [] },
          // Nuxt dependencies: the framework, even when the app imports one too.
          {
            id: pnpm('ufo', '1.0.0'),
            size: 3_000,
            importers: [nuxtRuntime, '/app/app/app.vue'],
          },
          // Not a Nuxt dependency, but only a Nuxt dependency imports it: the
          // framework, even though that dependency only re-exports it and so
          // isn't in the bundle itself.
          {
            id: pnpm('h3', '1.0.0'),
            size: 1_500,
            importers: [nitroServer],
          },
          // Only Nuxt's generated plugin list imports it, as for a Nuxt module's runtime: the app's own.
          {
            id: pnpm('pinia', '3.0.0'),
            size: 6_000,
            importers: ['/app/.nuxt/plugins.client.mjs'],
          },
          // The app and a framework package import it: the app's own.
          {
            id: pnpm('lodash', '4.0.0'),
            size: 5_000,
            importers: [
              pnpm('h3', '1.0.0'),
              '/app/app/app.vue',
            ],
          },
          { id: '/app/.nuxt/plugins.client.mjs', size: 1_000, importers: [] },
          { id: '/app/app/app.vue', size: 1_000, importers: [] },
        ],
      }),
    ], root, dir => dir === nuxtDir
      ? {
          dependencies: { 'ufo': '^1.0.0', '@nuxt/nitro-server': '4.7.0' },
        }
      : undefined)
    expect(grouped.groups.map(group => [group.name, group.size])).toEqual([
      ['Nuxt & Vue', 40_000 + 3_000 + 1_500 + 1_000],
      ['pinia', 6_000],
      ['lodash', 5_000],
      ['your app', 1_000],
    ])
  })

  it('attributes modules to packages, the app, virtual modules and CSS', () => {
    const groups = Object.fromEntries(summary.groups.map(group => [group.name, group]))
    expect(Object.keys(groups)).toEqual([
      'monaco-editor',
      'Nuxt & Vue',
      'chart.js',
      'semver',
      'CSS',
      'your app',
    ])
    expect(groups.CSS).toMatchObject({ kind: 'css', size: 4_000 })
    expect(groups.semver).toMatchObject({ size: 18_000 })
    expect(groups['your app']).toMatchObject({ kind: 'app', size: 3_000 })
    // Vue's three packages and the virtual preload helper.
    expect(groups['Nuxt & Vue']).toMatchObject({
      kind: 'framework',
      size: 70_500,
    })
  })

  it('reports each copy of a duplicated package with what imports it', () => {
    expect(summary.duplicates).toEqual([
      {
        name: 'semver',
        copies: [
          {
            version: '7.0.0',
            importedBy: ['app/app.vue'],
          },
          {
            version: '6.3.1',
            importedBy: ['legacy'],
          },
        ],
      },
    ])
  })

  const hintsOf = (bundle: BundleSummary, dedupeCommand?: string) => stripAnsi(formatClientBundle(bundle, { columns: 400, dedupeCommand })).split('\n').filter(line => line.startsWith('! '))

  it('starts with the routes and what every page loads, leaving the bundle total to the build report', () => {
    const first = (routes?: number) => stripAnsi(formatClientBundle({ ...summary, routes }, { columns: 200 })).split('\n')[0]
    expect(first(3)).toBe('Bundle (client)  3 routes · every page loads 48.25 kB gzip')
    expect(first(1)).toBe('Bundle (client)  1 route · every page loads 48.25 kB gzip')
    expect(first()).toBe('Bundle (client)  every page loads 48.25 kB gzip')
  })

  // The bar looks different with colours and without, so each test picks one.
  const colours = (on: boolean) => {
    vi.stubEnv('NO_COLOR', on
      ? ''
      : '1')
    vi.stubEnv('FORCE_COLOR', on
      ? '1'
      : '0')
  }
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('shows the bundle as one bar, its four largest parts named and the rest together', () => {
    colours(false)
    const [, bar, legend] = formatClientBundle(summary, { columns: 200 }).split('\n')
    // 355.5 kB over 60 cells: monaco-editor 33.8, Nuxt & Vue 11.9, chart.js 10.1, semver 3.0, CSS and the app 1.2.
    expect(bar).toBe(`${'█'.repeat(34)}${'▓'.repeat(12)}${'▒'.repeat(10)}${'▪'.repeat(3)}░`)
    expect(legend).toBe('█ monaco-editor 56%  ▓ Nuxt & Vue 20%  ▒ chart.js 17%  ▪ semver 5%  ░ 2 others 2%')
  })

  it('tells the parts of the bar apart by colour when the terminal has colours', () => {
    colours(true)
    const [, bar] = formatClientBundle(summary, { columns: 200 }).split('\n')
    expect(stripAnsi(bar!)).toBe(`${'█'.repeat(59)}░`)
    for (const code of [36, 32, 33, 35]) {
      expect(bar).toContain(`\u001B[${code}m█`)
    }
  })

  it('keeps the bar its width when small parts each need a cell of their own', () => {
    colours(false)
    const skewed = summariseClientBundle([
      js('_nuxt/entry.js', {
        isEntry: true,
        modules: [
          {
            id: pnpm('big', '1.0.0'),
            size: 1_000_000,
            importers: [],
          },
          ...['a', 'b', 'c', 'd'].map(name => ({
            id: pnpm(name, '1.0.0'),
            size: 1_000,
            importers: [],
          })),
        ],
      }),
    ], root)
    const [, bar, legend] = formatClientBundle(skewed, { columns: 200 }).split('\n')
    expect(bar).toBe(`${'█'.repeat(56)}▓▒▪░`)
    expect(legend).toBe('█ big >99%  ▓ a <1%  ▒ b <1%  ▪ c <1%  ░ 1 other <1%')
  })

  it('names what to update when the copies of a duplicated package differ in major version', () => {
    expect(hintsOf(summary, 'pnpm dedupe')).toEqual([
      '! semver is bundled 2 times: 7.0.0 via app/app.vue, 6.3.1 via legacy. The major versions differ: update legacy to a version that uses semver 7.',
    ])
  })

  it('suggests the package manager\'s dedupe command for copies one version range can share', () => {
    const copies = (older: string, newer: string): BundleSummary => ({
      ...summary,
      duplicates: [
        {
          name: 'semver',
          copies: [
            {
              version: newer,
              importedBy: ['app/app.vue'],
            },
            {
              version: older,
              importedBy: ['legacy'],
            },
          ],
        },
      ],
    })
    expect(hintsOf(copies('7.5.0', '7.6.3'), 'pnpm dedupe')).toEqual([
      '! semver is bundled 2 times: 7.6.3 via app/app.vue, 7.5.0 via legacy. Run pnpm dedupe to merge them.',
    ])
    expect(hintsOf(copies('7.5.0', '7.6.3'))).toEqual([
      '! semver is bundled 2 times: 7.6.3 via app/app.vue, 7.5.0 via legacy. Deduplicate it in your lockfile.',
    ])
    // Below 1.0.0, a minor version is as breaking as a major one.
    expect(hintsOf(copies('0.5.1', '0.6.0'), 'pnpm dedupe')).toEqual([
      '! semver is bundled 2 times: 0.6.0 via app/app.vue, 0.5.1 via legacy. The major versions differ: update legacy to a version that uses semver 0.6.',
    ])
  })

  it('hints when every page loads more than 200 kB gzip', () => {
    // The fixture's JavaScript gzips to a third of its size.
    const entry = (size: number) => summariseClientBundle([
      js('_nuxt/entry.js', { isEntry: true, size }),
    ], root)
    expect(hintsOf(entry(600_000))).toEqual([])
    expect(hintsOf(entry(630_000))).toEqual([
      '! Every page loads 210.00 kB gzip, over the 200 kB budget. Lazy load the pages, components and packages the first render doesn\'t need.',
    ])
  })

  it('hints at a data file of 100 kB or more the app bundles, but not a smaller one or one inside a package', () => {
    const page = '/app/app/pages/evals.vue?vue&type=script&setup=true&lang.ts'
    const withData = summariseClientBundle([
      js('_nuxt/evals.js', {
        isDynamicEntry: true,
        source: page,
        modules: [
          { id: page, size: 1_000, importers: [] },
          {
            id: '/app/app/data/results.json',
            size: 100_000,
            importers: [page],
          },
          {
            id: '/app/app/data/labels.json',
            size: 99_999,
            importers: [page],
          },
          {
            id: pnpm('emojibase-data', '1.0.0', 'en/data.json'),
            size: 300_000,
            importers: [page],
          },
        ],
      }),
    ], root)
    expect(hintsOf(withData)).toEqual([
      '! app/pages/evals.vue bundles app/data/results.json (100.00 kB). Fetch it at runtime instead of importing it.',
    ])
  })

  it('points the analyzer at the project when it is not the current directory', () => {
    const footer = (projectDir?: string) => stripAnsi(formatClientBundle(summary, { columns: 200, projectDir })).split('\n').at(-1)
    expect(footer()).toBe('See what each chunk imports with npx nuxt analyze')
    expect(footer('playground')).toBe('See what each chunk imports with npx nuxt analyze playground')
    expect(footer('my app')).toBe('See what each chunk imports with npx nuxt analyze "my app"')
  })

  it('puts the analyzer command on a line of its own rather than splitting it when the footer is too wide', () => {
    const lines = stripAnsi(formatClientBundle(summary, { columns: 50, projectDir: 'playground' })).split('\n')
    expect(lines.slice(-2)).toEqual([
      'See what each chunk imports with',
      'npx nuxt analyze playground',
    ])
  })

  it('fits every line to the terminal width, wrapping between facts and legend items and hints under their text', () => {
    colours(false)
    const lines = formatClientBundle({ ...summary, routes: 12 }, { columns: 40 }).split('\n')
    expect(Math.max(...lines.map(line => line.length))).toBeLessThanOrEqual(40)
    expect(lines.slice(0, 6)).toEqual([
      'Bundle (client)  12 routes',
      'every page loads 48.25 kB gzip',
      `${'█'.repeat(22)}${'▓'.repeat(8)}${'▒'.repeat(7)}${'▪'.repeat(2)}░`,
      '█ monaco-editor 56%  ▓ Nuxt & Vue 20%',
      '▒ chart.js 17%  ▪ semver 5%',
      '░ 2 others 2%',
    ])
    const hint = lines.findIndex(line => line.startsWith('! semver'))
    expect(lines.slice(hint, hint + 2)).toEqual([
      '! semver is bundled 2 times: 7.0.0 via',
      '  app/app.vue, 6.3.1 via legacy. The',
    ])
  })
})

describe('counting routes', () => {
  it('counts nested routes once each, an index child as its parent\'s route', () => {
    expect(countRoutes([
      { path: '/' },
      {
        path: '/admin',
        children: [
          { path: '' },
          { path: 'users' },
          { path: 'users/:id' },
        ],
      },
      { path: '/about' },
    ])).toBe(5)
  })
})

describe('reading the bundle', () => {
  it('spreads a chunk\'s final size over its modules by their share before minification', () => {
    const [file] = readClientBundle({
      'a.js': {
        type: 'chunk',
        fileName: 'a.js',
        code: 'x'.repeat(100),
        isEntry: true,
        isDynamicEntry: false,
        facadeModuleId: null,
        imports: [],
        modules: {
          a: { renderedLength: 300 },
          b: { renderedLength: 100 },
          c: { renderedLength: 0 },
        },
      },
    })
    expect(file!.modules.map(module => [module.id, module.size])).toEqual([
      ['a', 75],
      ['b', 25],
      ['c', 0],
    ])
  })

  it('finds what imports a package from outside it, through re-exports and cycles in its own files', () => {
    const graph: Record<string, string[]> = {
      // `index.js` only re-exports `inner.js`, and `a.js` and `b.js` import each other.
      [pnpm('yaml', '2.9.1', 'dist/inner.js')]: [
        pnpm('yaml', '2.9.1', 'dist/index.js'),
        pnpm('yaml', '2.9.1', 'dist/a.js'),
      ],
      [pnpm('yaml', '2.9.1', 'dist/index.js')]: ['/app/app/app.vue'],
      [pnpm('yaml', '2.9.1', 'dist/a.js')]: [
        pnpm('yaml', '2.9.1', 'dist/b.js'),
      ],
      [pnpm('yaml', '2.9.1', 'dist/b.js')]: [
        pnpm('yaml', '2.9.1', 'dist/a.js'),
        pnpm('legacy', '1.0.0'),
      ],
      // An app file has no package to look through: its direct importers stand.
      '/app/app/utils.ts': ['/app/app/helper.ts'],
      '/app/app/helper.ts': ['/app/app/app.vue'],
    }
    const importersOf = (id: string) => graph[id] ?? []
    expect(outsideImporters(pnpm('yaml', '2.9.1', 'dist/inner.js'), root, importersOf).sort()).toEqual([
      pnpm('legacy', '1.0.0'),
      '/app/app/app.vue',
    ].sort())
    expect(outsideImporters('/app/app/utils.ts', root, importersOf)).toEqual(['/app/app/helper.ts'])
  })
})
