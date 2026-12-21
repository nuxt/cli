import type { IncomingMessage } from 'node:http'
import type { AccessRequest } from './trust'

import { Buffer } from 'node:buffer'

/** Header carrying a token from `nuxt approve --token`. */
export const TOKEN_HEADER = 'x-nuxt-dev-token'

const MAX_FORM_LENGTH = 4096
const FORM_TIMEOUT_MS = 5000

/** What the access rules read from a Node request. */
export function toAccessRequest(req: IncomingMessage): AccessRequest {
  const headers = req.headers as Record<string, string | string[] | undefined>
  const header = (name: string): string | undefined => {
    const value = headers[name]
    return Array.isArray(value)
      ? value.join(', ')
      : value
  }
  return {
    peer: req.socket?.remoteAddress,
    host: header('host'),
    header,
    method: req.method || 'GET',
    url: req.url || '/',
    upgrade: header('upgrade')?.toLowerCase() === 'websocket',
    secure: !!(req.socket as { encrypted?: boolean } | undefined)?.encrypted,
  }
}

/** The values of the session cookie and the token header, if any. */
export function readCredentials(req: AccessRequest, cookieName: string): { sessions: string[], token?: string } {
  const sessions: string[] = []
  for (const part of req.header('cookie')?.split(';') ?? []) {
    const index = part.indexOf('=')
    if (index > 0 && part.slice(0, index).trim() === cookieName) {
      sessions.push(part.slice(index + 1).trim())
    }
  }
  return {
    sessions,
    token: req.header(TOKEN_HEADER),
  }
}

/** Remove the session cookie and the token header, so they never reach the app. */
export function stripCredentials(req: IncomingMessage, cookieName: string): void {
  const headers = req.headers as Record<string, string | string[] | undefined>
  const cookie = Array.isArray(headers.cookie)
    ? headers.cookie.join('; ')
    : headers.cookie
  if (headers[TOKEN_HEADER] === undefined && !cookie?.includes(cookieName)) {
    return
  }
  delete headers[TOKEN_HEADER]
  if (cookie !== undefined) {
    const value = withoutCookie(cookie, cookieName)
    if (value) {
      headers.cookie = value
    }
    else {
      delete headers.cookie
    }
  }
  const raw = req.rawHeaders
  if (!Array.isArray(raw)) {
    return
  }
  for (let i = raw.length - 2; i >= 0; i -= 2) {
    const name = raw[i]!.toLowerCase()
    if (name === TOKEN_HEADER) {
      raw.splice(i, 2)
    }
    else if (name === 'cookie') {
      const value = withoutCookie(raw[i + 1]!, cookieName)
      if (value) {
        raw[i + 1] = value
      }
      else {
        raw.splice(i, 2)
      }
    }
  }
}

function withoutCookie(cookie: string, name: string): string {
  return cookie
    .split(';')
    .filter(part => part.slice(0, part.indexOf('=')).trim() !== name)
    .join(';')
    .trim()
}

/**
 * The access page's form: a short URL-encoded body, read from a client that
 * has no access, so its length is declared up front, capped and timed.
 */
export function readForm(req: IncomingMessage): Promise<URLSearchParams | undefined> {
  const length = Number(req.headers['content-length'])
  const type = String(req.headers['content-type'] || '')
  if (!/^application\/x-www-form-urlencoded\b/i.test(type) || !Number.isInteger(length) || length < 0 || length > MAX_FORM_LENGTH) {
    return Promise.resolve(undefined)
  }
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    function finish(value: URLSearchParams | undefined): void {
      clearTimeout(timer)
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      resolve(value)
    }
    function onData(chunk: Buffer): void {
      size += chunk.length
      if (size > MAX_FORM_LENGTH) {
        finish(undefined)
        return
      }
      chunks.push(chunk)
    }
    function onEnd(): void {
      finish(new URLSearchParams(Buffer.concat(chunks).toString('utf8')))
    }
    function onError(): void {
      finish(undefined)
    }
    req.on('data', onData)
    req.once('end', onEnd)
    req.once('error', onError)
    timer = setTimeout(finish, FORM_TIMEOUT_MS, undefined)
    timer.unref?.()
  })
}
