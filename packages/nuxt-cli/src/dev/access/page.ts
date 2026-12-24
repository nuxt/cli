import type { ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'

import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { STATUS_CODES } from 'node:http'

/** Response header naming why the access guard responded to a request. */
const ACCESS_HEADER = 'x-dev-access'

/** A response the access guard sends in place of the app's. */
export interface AccessResponse {
  status: number
  headers: Record<string, string>
  body?: string
}

const LOGO = '<svg width="60" height="40" viewBox="0 0 48 32" fill="#00dc82" aria-hidden="true"><path d="M26.88 32h17.76c.567 0 1.11-.2 1.6-.48s.997-.633 1.28-1.12c.283-.486.48-1.038.48-1.6s-.196-1.114-.48-1.6l-12-20.64a2.9 2.9 0 0 0-1.12-1.12c-.49-.28-1.193-.48-1.76-.48s-1.11.2-1.6.48-.837.634-1.12 1.12l-3.04 5.28L20.8 1.6c-.284-.487-.63-1-1.12-1.28S18.647 0 18.08 0s-1.11.04-1.6.32-.997.793-1.28 1.28L.32 27.2c-.284.486-.32 1.038-.32 1.6 0 .561.037 1.113.32 1.6.283.486.79.84 1.28 1.12s1.033.48 1.6.48h11.2c4.438 0 7.668-1.99 9.92-5.76l5.44-9.44 2.88-4.96 8.8 15.04H29.76zm-12.64-5.12H6.4L18.08 6.72 24 16.8l-3.921 6.836c-1.496 2.446-3.201 3.244-5.839 3.244"/></svg>'

const STYLE = `:root{color-scheme:light dark;--bg:#fff;--fg:#0a0a0a;--muted:#737373;--faint:#d4d4d4;--line:#8a8a8a;--accent:#00a86a;--error:#dc2626}
@media (prefers-color-scheme:dark){:root{--bg:#0a0a0a;--fg:#fff;--muted:#a3a3a3;--faint:#404040;--line:#6b6b6b;--accent:#00dc82;--error:#f87171}}
*{box-sizing:border-box}
html{background:var(--bg);color:var(--fg);font:1rem/1.5 ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"Helvetica Neue",Arial,"Noto Sans",sans-serif;letter-spacing:.025em;-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;-webkit-text-size-adjust:100%;text-size-adjust:100%;-webkit-tap-highlight-color:transparent}
body{display:grid;place-items:start center;min-height:100vh;min-height:100dvh;margin:0;padding:max(clamp(3rem,18vh,10rem),env(safe-area-inset-top)) max(1.5rem,env(safe-area-inset-right)) max(1.5rem,env(safe-area-inset-bottom)) max(1.5rem,env(safe-area-inset-left))}
main{display:flex;flex-direction:column;align-items:center;gap:1.5rem;width:100%;max-width:520px;text-align:center}
h1{margin:0 0 .5rem;font-size:1.5rem;font-weight:600;line-height:2rem;text-wrap:balance}
p{margin:0;color:var(--muted);text-wrap:balance;overflow-wrap:anywhere}
#status{font-size:.875rem;font-weight:500;color:var(--error)}
.done #status{font-size:1rem;font-weight:400;color:var(--muted)}
form,.actions{display:flex;flex-direction:column;gap:1rem;width:100%;max-width:20rem}
#code{width:100%;height:4rem;margin:0;padding:0 0 0 .3em;border:1px solid var(--line);border-radius:.5rem;background:transparent;color:inherit;font:600 1.75rem ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,"Liberation Mono",monospace;letter-spacing:.3em;text-align:center;text-transform:uppercase;appearance:none}
#code::placeholder{color:var(--faint);opacity:1}
#code:focus{border-color:var(--accent);outline:1px solid var(--accent)}
.option{display:flex;align-items:center;justify-content:center;gap:.625rem;min-height:2.75rem;margin:-.25rem 0;color:var(--muted);font-size:.875rem;line-height:1.25rem;text-align:left;overflow-wrap:anywhere;cursor:pointer}
.option:hover{color:var(--fg)}
#ip{flex:none;width:1.125rem;height:1.125rem;margin:0;accent-color:var(--accent);cursor:inherit}
.button{display:flex;align-items:center;justify-content:center;width:100%;min-height:2.75rem;margin:0;padding:.5rem 1rem;border:1px solid transparent;border-radius:.5rem;background:#00dc82;color:#0a0a0a;font:inherit;font-weight:600;letter-spacing:inherit;text-decoration:none;cursor:pointer}
.button:hover{background:#00c476}
.button:focus-visible,#ip:focus-visible{outline:2px solid var(--accent);outline-offset:3px}
@media (min-width:640px){h1{font-size:1.875rem;line-height:2.25rem}}
@media (prefers-reduced-motion:no-preference){#code,.option,.button{transition:color .15s,background-color .15s,border-color .15s}}`

/** Submits the code form once a whole code is typed. The form works the same without it. */
const AUTO_SUBMIT = `const c=document.getElementById('code');c.addEventListener('input',()=>{if(c.value.replace(/[\\s-]/g,'').length===4)c.form.requestSubmit()})`

const CSP = [
  `default-src 'none'`,
  `style-src '${sha256(STYLE)}'`,
  `script-src '${sha256(AUTO_SUBMIT)}'`,
  `form-action 'self'`,
  `base-uri 'none'`,
  `frame-ancestors 'none'`,
].join('; ')

export interface AccessPageOptions {
  /** Where the page's forms post to. */
  action: string
  status: number
  /**
   * - `request` (default): a button to request access.
   * - `verify`: a field for the code shown in the dev server's terminal.
   * - `done`: approved, with a message to read before going on to `location`.
   */
  step?: 'request' | 'verify' | 'done'
  /** Secret of the access request, for `verify`. */
  secret?: string
  message?: string
  /** Path to open once approved. */
  returnTo?: string
  /** Address of the client, when it can ask to have that approved too. */
  ip?: string
  /** Whether the option to approve the address starts checked. */
  approveIP?: boolean
  location?: string
  headers?: Record<string, string>
}

/** The scriptless page of clients that are not approved yet, whose text names neither the project nor the framework. */
export function accessPage(options: AccessPageOptions): AccessResponse {
  const action = escapeHTML(options.action)
  const back = options.returnTo
    ? `<input type="hidden" name="return" value="${escapeHTML(options.returnTo)}">`
    : ''
  const approveIP = options.approveIP
    ? '<input type="hidden" name="ip" value="1">'
    : ''
  const ipOption = options.ip
    ? `\n<label class="option"><input id="ip" name="ip" value="1" type="checkbox"${options.approveIP ? ' checked' : ''}> Allow any request from ${escapeHTML(options.ip)}</label>`
    : ''
  const message = options.message
    ? `\n<p id="status" role="status">${escapeHTML(options.message)}</p>`
    : ''
  const step = options.step || 'request'
  const steps = {
    request: `<div>
<h1>This development server is protected</h1>
<p>Only approved devices can open it.</p>
</div>
<form method="post" action="${action}">
<input type="hidden" name="action" value="request">${back}${approveIP}
<button class="button" type="submit">Request access</button>
</form>${message}`,
    verify: `<div>
<h1><label for="code">Enter the access code</label></h1>
<p id="hint">Type the 4-character code shown in the terminal of the development server.</p>
</div>
<form method="post" action="${action}" autocomplete="off">
<input type="hidden" name="action" value="verify">
<input type="hidden" name="secret" value="${escapeHTML(options.secret || '')}">${back}${ipOption}
<input id="code" name="code" type="text" autocomplete="one-time-code" autocapitalize="characters" autocorrect="off" spellcheck="false" enterkeyhint="go" maxlength="4" placeholder="XXXX" aria-describedby="${message ? 'status hint' : 'hint'}" required autofocus>
<button class="button" type="submit">Continue</button>
</form>${message}
<script>${AUTO_SUBMIT}</script>`,
    done: `<div>
<h1>Access approved</h1>${message}
</div>
<div class="actions"><a class="button" href="${escapeHTML(options.location || '/')}">Continue</a></div>`,
  }
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex">
<meta name="referrer" content="same-origin">
<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0a0a0a" media="(prefers-color-scheme: dark)">
<meta name="color-scheme" content="light dark">
<title>Development server</title>
<style>${STYLE}</style>
</head>
<body>
<main class="${step}">
${LOGO}
${steps[step]}
</main>
</body>
</html>`
  return {
    status: options.status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': CSP,
      ...securityHeaders('device'),
      ...options.headers,
    },
    body: html,
  }
}

/** A refused request: a short JSON or text body, with hints on how to get access. */
export function forbiddenResponse(options: { reason: string, json: boolean, message: string, hint?: string[] }): AccessResponse {
  const body = options.json
    ? JSON.stringify({ error: 'Forbidden', message: options.message, hint: options.hint })
    : [
        `Forbidden: ${options.message}`,
        ...options.hint?.length
          ? ['', ...options.hint]
          : [],
        '',
      ].join('\n')
  return {
    status: 403,
    headers: {
      'content-type': options.json
        ? 'application/json'
        : 'text/plain; charset=utf-8',
      ...securityHeaders(options.reason),
    },
    body,
  }
}

export function redirectResponse(location: string, headers?: Record<string, string>): AccessResponse {
  return {
    status: 303,
    headers: {
      ...securityHeaders('allowed'),
      location,
      ...headers,
    },
  }
}

export function securityHeaders(reason: string): Record<string, string> {
  return {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'same-origin',
    [ACCESS_HEADER]: reason,
  }
}

/** Send `response` in place of the app's, unless the client has already gone. */
export function sendResponse(res: ServerResponse, response: AccessResponse, head = false): void {
  if (res.writableEnded || res.destroyed) {
    return
  }
  if (res.headersSent) {
    res.end()
    return
  }
  try {
    res.statusCode = response.status
    for (const [name, value] of Object.entries(response.headers)) {
      res.setHeader(name, value)
    }
    const body = Buffer.from(response.body ?? '')
    res.setHeader('content-length', body.length)
    res.end(head ? undefined : body)
  }
  catch {
    res.destroy()
  }
}

/** Write the response to a refused WebSocket upgrade on its raw socket, and close it. */
export function sendSocketResponse(socket: Duplex, response: AccessResponse): void {
  if (socket.destroyed) {
    return
  }
  const body = Buffer.from(response.body ?? '')
  const head = [
    `HTTP/1.1 ${response.status} ${STATUS_CODES[response.status] || ''}`,
    ...Object.entries(response.headers).map(([name, value]) => `${name}: ${value}`),
    `content-length: ${body.length}`,
    'connection: close',
    '',
    '',
  ].join('\r\n')
  socket.end(Buffer.concat([
    Buffer.from(head),
    body,
  ]))
}

function sha256(text: string): string {
  return `sha256-${createHash('sha256').update(text).digest('base64')}`
}

function escapeHTML(value: string): string {
  return value.replace(/[&"'<>]/g, char => `&#${char.charCodeAt(0)};`)
}
