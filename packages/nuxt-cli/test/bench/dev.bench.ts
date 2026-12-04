import type { Nuxt } from '@nuxt/schema'
import type { Listener } from '../../src/dev/listen'

import os from 'node:os'
import { fileURLToPath } from 'node:url'

import { runCommand } from '@nuxt/cli'
import { afterAll, bench, describe } from 'vitest'

interface RunResult {
  result: { listener: Listener, close: () => Promise<void> }
}

const fixtureDir = fileURLToPath(new URL('../../../../playground', import.meta.url))
const playgroundText = 'Welcome to the Nuxt CLI playground!'

let devServer: RunResult['result'] | undefined

afterAll(() => devServer?.close())

function excerpt(body: string): string {
  return body.replace(/\s+/g, ' ').trim().slice(0, 200)
}

function unexpectedResponse(url: string, response: Response, body: string): Error {
  const contentType = response.headers.get('content-type') ?? 'no content type'
  return new Error(`Unexpected response from ${url}: ${response.status} (${contentType}): ${excerpt(body)}`)
}

async function fetchText(url: string): Promise<{ response: Response, body: string }> {
  try {
    const response = await fetch(url)
    return { response, body: await response.text() }
  }
  catch (error) {
    throw new Error(`Fetching ${url} failed: ${String(error)}`, { cause: error })
  }
}

describe(`dev [${os.platform()}]`, () => {
  bench(`starts dev server with --no-fork`, async () => {
    const { result } = await runCommand('dev', [fixtureDir, '--no-fork'], {
      overrides: {
        builder: {
          bundle: (nuxt: Nuxt) => {
            nuxt.hooks.removeAllHooks()
            return Promise.resolve()
          },
        },
      },
    }) as RunResult
    await result.close()
  })

  bench('makes requests to dev server', async () => {
    if (!devServer) {
      devServer = (await runCommand('dev', [fixtureDir, '--no-fork']) as RunResult).result
    }
    const url = devServer.listener.url
    const page = await fetchText(url)
    if (!page.body.includes(playgroundText)) {
      throw unexpectedResponse(url, page.response, page.body)
    }
    const clientUrl = `${url}_nuxt/@vite/client`
    const client = await fetchText(clientUrl)
    if (!client.response.ok) {
      throw unexpectedResponse(clientUrl, client.response, client.body)
    }
  }, {
    warmupIterations: 1,
    time: 10_000,
  })
})
