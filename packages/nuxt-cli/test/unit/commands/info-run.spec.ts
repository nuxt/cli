import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import process from 'node:process'

import { runCommand } from 'citty'
import { join } from 'pathe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import info, { formatJsonAsMarkdownTable } from '../../../src/commands/info'
import { render, screen } from '../../utils/terminal'

vi.mock('tinyclip', () => ({
  writeText: () => Promise.reject(new Error('no clipboard')),
}))

let cwd: string

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'nuxt-info-'))
})

afterEach(async () => {
  await rm(cwd, { recursive: true, force: true })
})

async function runInfo(): Promise<string> {
  const terminal = await render(() => runCommand(info, {
    rawArgs: [`--cwd=${cwd}`],
  }))
  return screen(terminal)
}

async function runInfoJSON(): Promise<any> {
  let stdout = ''
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: any) => {
    stdout += String(chunk)
    return true
  })
  await runCommand(info, {
    rawArgs: [`--cwd=${cwd}`, '--json'],
  })
  return JSON.parse(stdout)
}

describe('info command', () => {
  it('should report the config keys without their values', async () => {
    await writeFile(join(cwd, 'package.json'), JSON.stringify({ name: 'app', private: true }))
    await writeFile(join(cwd, 'nuxt.config.mjs'), `export default {
      runtimeConfig: { apiSecret: 'super-secret-token' },
      devServer: { host: '10.0.0.1' },
    }`)

    const output = await runInfo()

    expect(output).toContain('runtimeConfig')
    expect(output).not.toContain('super-secret-token')
    expect(output).not.toContain('10.0.0.1')
  })

  it('should not print environment variables', async () => {
    vi.stubEnv('NUXT_SECRET_TOKEN', 'env-secret-value')
    await writeFile(join(cwd, 'package.json'), JSON.stringify({ name: 'app', private: true }))

    const output = await runInfo()

    expect(output).not.toContain('env-secret-value')
    vi.unstubAllEnvs()
  })

  it('should list the modules a config declares', async () => {
    await writeFile(join(cwd, 'package.json'), JSON.stringify({ name: 'app', private: true }))
    await writeFile(join(cwd, 'nuxt.config.mjs'), `export default { modules: ['@nuxt/image'] }`)

    const output = await runInfo()

    expect(output).toContain('@nuxt/image')
  })

  it('should keep a comma in a config key or module path as one `--json` entry', async () => {
    await writeFile(join(cwd, 'package.json'), JSON.stringify({ name: 'app', private: true }))
    await writeFile(join(cwd, 'nuxt.config.mjs'), `export default {
      modules: ['./modules/a, b.ts'],
      'weird, key': true,
    }`)

    const payload = await runInfoJSON()

    expect(payload.config).toContain('weird, key')
    expect(payload.modules).toEqual(['./modules/a, b.ts'])
  })

  it('should render `--json` output as the table it prints', async () => {
    await writeFile(join(cwd, 'package.json'), JSON.stringify({ name: 'app', private: true }))
    await writeFile(join(cwd, 'nuxt.config.mjs'), `export default { modules: ['@nuxt/image'], app: {} }`)

    const table = formatJsonAsMarkdownTable(await runInfoJSON())
    vi.restoreAllMocks()
    const output = await runInfo()

    for (const row of table.trim().split('\n')) {
      expect(output).toContain(row)
    }
  })

  it.each(['rsbuild', '@nuxt/rsbuild-builder'])('should name the Rsbuild builder from `%s`', async (builder) => {
    await writeFile(join(cwd, 'package.json'), JSON.stringify({ name: 'app', private: true }))
    await writeFile(join(cwd, 'nuxt.config.mjs'), `export default { builder: '${builder}' }`)
    await mkdir(join(cwd, 'node_modules/@rsbuild/core'), { recursive: true })
    await writeFile(join(cwd, 'node_modules/@rsbuild/core/package.json'), JSON.stringify({ name: '@rsbuild/core', version: '2.3.10' }))

    expect((await runInfoJSON()).builder).toBe('rsbuild@2.3.10')
  })

  // Versions are declared so the fixtures resolve one even where nothing is installed.
  it('should name Nitro as the default server builder', async () => {
    await writeFile(join(cwd, 'package.json'), JSON.stringify({
      name: 'app',
      private: true,
      dependencies: { nitropack: '2.13.6' },
    }))

    const payload = await runInfoJSON()

    expect(payload.serverBuilder).toMatch(/^nitro@\d/)
    expect(payload.nitroVersion).toMatch(/^\d/)
  })

  it('should honour an explicit `_nitroMajor` in `nuxt.config`', async () => {
    await writeFile(join(cwd, 'package.json'), JSON.stringify({
      name: 'app',
      private: true,
      dependencies: { nitro: '3.0.0', nitropack: '2.13.6' },
    }))
    await writeFile(join(cwd, 'nuxt.config.mjs'), `export default { _nitroMajor: 2 }`)

    const payload = await runInfoJSON()

    expect(payload.serverBuilder).toMatch(/^nitro@2\./)
    expect(payload.nitroVersion).toMatch(/^2\./)
  })

  it.each(['@nuxt/vite-server', 'vite'])('should name the Vite server builder from `%s` without a version', async (builder) => {
    await writeFile(join(cwd, 'package.json'), JSON.stringify({
      name: 'app',
      private: true,
      dependencies: { '@nuxt/vite-server': '4.6.4' },
    }))
    await writeFile(join(cwd, 'nuxt.config.mjs'), `export default { server: { builder: '${builder}' } }`)

    const payload = await runInfoJSON()

    expect(payload.serverBuilder).toBe('vite')
    expect(payload.nitroVersion).toBeNull()
  })

  it('should name a third-party server builder with its version', async () => {
    await writeFile(join(cwd, 'package.json'), JSON.stringify({
      name: 'app',
      private: true,
      dependencies: { 'my-server-builder': '1.2.3' },
    }))
    await writeFile(join(cwd, 'nuxt.config.mjs'), `export default { server: { builder: 'my-server-builder' } }`)

    expect((await runInfoJSON()).serverBuilder).toBe('my-server-builder@1.2.3')
  })

  it('should name a local server builder by its path alone', async () => {
    await writeFile(join(cwd, 'package.json'), JSON.stringify({ name: 'app', version: '9.9.9', private: true }))
    await writeFile(join(cwd, 'server-builder.mjs'), 'export async function bundle() {}')
    await writeFile(join(cwd, 'nuxt.config.mjs'), `export default { server: { builder: './server-builder.mjs' } }`)

    expect((await runInfoJSON()).serverBuilder).toBe('./server-builder.mjs')
  })

  it('should still report on a project with no config', async () => {
    await writeFile(join(cwd, 'package.json'), JSON.stringify({ name: 'app', private: true }))

    const output = await runInfo()

    expect(output).toContain('Nuxt version')
  })
})
