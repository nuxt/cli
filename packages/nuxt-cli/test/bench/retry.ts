export type FetchResult = { response: Response, body: string } | { error: unknown }

const transientCodes = new Set(['ECONNRESET', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'])
const transientMessages = ['socket hang up', 'fetch failed']

function isTransientError(error: unknown): boolean {
  for (let current = error; current instanceof Object; current = (current as { cause?: unknown }).cause) {
    const { code, message } = current as { code?: unknown, message?: unknown }
    if (typeof code === 'string' && transientCodes.has(code)) {
      return true
    }
    if (typeof message === 'string' && transientMessages.some(m => message.includes(m))) {
      return true
    }
  }
  return false
}

/**
 * Whether a dev server request failed with a connection-level error or with
 * the 503 the Nitro dev proxy sends when its pooled worker socket is reset.
 */
export function isTransientFailure(result: FetchResult): boolean {
  if ('error' in result) {
    return isTransientError(result.error)
  }
  return result.response.status === 503 && result.body.includes('Dev server is unavailable.')
}
