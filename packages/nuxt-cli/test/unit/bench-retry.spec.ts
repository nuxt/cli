import { describe, expect, it } from 'vitest'

import { isTransientFailure } from '../bench/retry'

function responded(status: number, body: string) {
  const response = new Response(body, { status })
  return isTransientFailure({ response, body })
}

function failed(error: unknown) {
  return isTransientFailure({ error })
}

function withCode(message: string, code: string) {
  return Object.assign(new Error(message), { code })
}

describe('isTransientFailure', () => {
  it('retries the dev proxy 503', () => {
    expect(responded(503, '{"status":503,"message":"Dev server is unavailable."}')).toBe(true)
  })

  it('does not retry other responses', () => {
    expect(responded(503, 'Service Unavailable')).toBe(false)
    expect(responded(500, 'Dev server is unavailable.')).toBe(false)
    expect(responded(404, 'Not Found')).toBe(false)
    expect(responded(200, '<html>unexpected</html>')).toBe(false)
  })

  it('retries connection-level errors', () => {
    const reset = withCode('read ECONNRESET', 'ECONNRESET')
    const bodyTimeout = withCode('Body Timeout Error', 'UND_ERR_BODY_TIMEOUT')
    expect(failed(new TypeError('fetch failed'))).toBe(true)
    expect(failed(new TypeError('terminated', { cause: reset }))).toBe(true)
    expect(failed(new TypeError('terminated', { cause: bodyTimeout }))).toBe(true)
    expect(failed(withCode('Headers Timeout Error', 'UND_ERR_HEADERS_TIMEOUT'))).toBe(true)
    expect(failed(new Error('socket hang up'))).toBe(true)
  })

  it('does not retry other errors', () => {
    const closed = new Error('other side closed')
    expect(failed(new Error('boom'))).toBe(false)
    expect(failed(new TypeError('terminated', { cause: closed }))).toBe(false)
  })
})
