import type { Nuxt } from '@nuxt/schema'
import type { Listener } from '../../src/dev/listen'
import type { FetchResult } from './retry'

import os from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

import { runCommand } from '@nuxt/cli'
import { afterAll, bench, describe } from 'vitest'

import { isTransientFailure } from './retry'

interface RunResult {
  result: { listener: Listener, close: () => Promise<void> }
}

const fixtureDir = fileURLToPath(new URL('../../../../playground', import.meta.url))
const playgroundText = 'Welcome to the Nuxt CLI playground!'
const retryDelays = [100, 500]

let devServer: RunResult['result'] | undefined

afterAll(() => devServer?.close())

function excerpt(body: string): string {
  return body.replace(/\s+/g, ' ').trim().slice(0, 200)
}

function unexpectedResponse(url: string, response: Response, body: string): Error {
  const contentType = response.headers.get('content-type') ?? 'no content type'
  return new Error(`Unexpected response from ${url}: ${response.status} (${contentType}): ${excerpt(body)}`)
}

function describeFailure(result: FetchResult): string {
  if ('error' in result) {
    const cause = (result.error as { cause?: unknown }).cause
    return cause
      ? `${String(result.error)} (${String(cause)})`
      : String(result.error)
  }
  return `${result.response.status}: ${excerpt(result.body)}`
}

// Tolerates the dev proxy reusing an expired worker socket (unjs/httpxy#182) under CodSpeed's slow instrumentation.
async function fetchText(url: string): Promise<{ response: Response, body: string }> {
  for (let attempt = 1; ; attempt++) {
    const result: FetchResult = await fetch(url)
      .then(async response => ({ response, body: await response.text() }))
      .catch(error => ({ error }))
    const delay = retryDelays[attempt - 1]
    if (delay !== undefined && isTransientFailure(result)) {
      console.warn(`[bench] retrying ${url} in ${delay}ms after attempt ${attempt} of ${retryDelays.length + 1} failed with ${describeFailure(result)}`)
      await sleep(delay)
      continue
    }
    if ('error' in result) {
      throw new Error(`Fetching ${url} failed: ${describeFailure(result)}`, { cause: result.error })
    }
    return result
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
