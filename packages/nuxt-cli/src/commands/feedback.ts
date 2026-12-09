import { Buffer } from 'node:buffer'
import { readFile } from 'node:fs/promises'
import process from 'node:process'
import { styleText } from 'node:util'

import { defineCommand } from 'citty'
import { resolve } from 'pathe'
import { agent, isCI } from 'std-env'

import { version as cliVersion } from '../../package.json'
import { openBrowser } from '../dev/listen'
import { logger } from '../utils/logger'
import { getNuxtPkgVersion, getPkgVersion } from '../utils/pkg'
import { cwdArgs } from './_shared'

/** Where the review form lives. Overridable to try a local or preview nuxt.com. */
const REVIEW_ORIGIN = process.env.NUXT_AGENT_FEEDBACK_ORIGIN?.replace(/\/$/, '') || 'https://nuxt.com'
const SCHEMA_VERSION = 1
const MAX_REPORT_BYTES = 16 * 1024
const STDIN_TIMEOUT = 5_000
const INSTRUCTIONS_TIMEOUT = 5_000

/**
 * Opens a report draft that a coding agent prepared, following the protocol at
 * nuxt.com/agent-feedback/protocol.md, in the nuxt.com review form.
 *
 * Nothing is sent: the report travels in the URL fragment, which browsers keep
 * to themselves, and the person reviewing it decides whether to send it. The
 * form validates the report and checks it for private data; this command only
 * rejects input that cannot be a report, and fills in the versions installed in
 * the project so the agent does not have to recall them.
 */
export default defineCommand({
  meta: {
    name: 'feedback',
    description: 'Open a Nuxt feedback report drafted by a coding agent for review',
  },
  args: {
    ...cwdArgs,
    report: {
      type: 'positional',
      description: 'Path to the report JSON, or `-` to read it from standard input',
      required: false,
    },
    instructions: {
      type: 'boolean',
      description: 'Print the agent feedback protocol, or nothing in CI or while feedback is paused',
      default: false,
    },
    open: {
      type: 'boolean',
      description: 'Open the review form in a browser',
      negativeDescription: 'Only print the review form URL',
      default: true,
    },
  },
  async run(ctx) {
    if (ctx.args.instructions) {
      return printInstructions()
    }

    const cwd = resolve(ctx.args.cwd)
    let report: Record<string, unknown>
    try {
      report = parseReport(await readReport(ctx.args.report, cwd))
    }
    catch (error) {
      logger.error((error as Error).message)
      process.exitCode = 1
      return
    }

    report.versions = {
      ...installedVersions(cwd),
      ...report.versions as object,
    }
    // The agent only has to describe the problem: the reporter comes from the environment when it leaves it out.
    report.agent ??= agent ?? 'unknown'
    report.agentVersion ??= 'unknown'
    report.model ??= 'unknown'
    report.reasoningEffort ??= 'unknown'

    // Secure by default: private data never reaches the URL, the browser history or the form.
    const redacted = redactReport(report)
    if (redacted) {
      logger.info(`Replaced ${redacted} private ${redacted === 1
        ? 'detail'
        : 'details'} (paths, URLs, emails, tokens, IPs or stack frames) with placeholders.`)
    }

    const url = reviewUrl(report)
    // Plain on stdout, so an agent can list it in its final response.
    process.stdout.write(`${url}\n`)

    if (!ctx.args.open || isCI) {
      return
    }
    logger.info(`Opening the review form. Nothing is sent until you select ${styleText('cyan', 'Send feedback')}.`)
    await openBrowser(url)
  },
})

/**
 * The protocol lives on nuxt.com so it can change without a CLI release. Nothing
 * is printed in CI, where nobody reviews a form, or when nuxt.com answers that
 * feedback is paused, and the agent carries on with its work.
 */
async function printInstructions(): Promise<void> {
  if (isCI) {
    return
  }
  try {
    const response = await fetch(`${REVIEW_ORIGIN}/agent-feedback/protocol.md`, {
      signal: AbortSignal.timeout(INSTRUCTIONS_TIMEOUT),
    })
    if (response.status === 204) {
      return
    }
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`)
    }
    process.stdout.write(await response.text())
  }
  catch {
    logger.error('Unable to load the Nuxt agent feedback instructions. Rerun this command with network access.')
    process.exitCode = 1
  }
}

async function readReport(source: string | undefined, cwd: string): Promise<string> {
  if (source && source !== '-') {
    return readFile(resolve(cwd, source), 'utf8')
  }
  if (process.stdin.isTTY) {
    throw new Error('Pass the report as a file path, or pipe it through standard input.')
  }
  return readStdin()
}

/** Times out instead of hanging when an agent runs the command without piping a report. */
async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  const timeout = setTimeout(() => process.stdin.destroy(new Error('Timed out waiting for the report on standard input.')), STDIN_TIMEOUT)
  try {
    for await (const chunk of process.stdin) {
      chunks.push(chunk)
    }
  }
  finally {
    clearTimeout(timeout)
  }
  return Buffer.concat(chunks).toString('utf8')
}

export function parseReport(text: string): Record<string, unknown> {
  if (Buffer.byteLength(text) > MAX_REPORT_BYTES) {
    throw new Error(`The report must not exceed ${MAX_REPORT_BYTES} bytes.`)
  }
  let report: unknown
  try {
    report = JSON.parse(text)
  }
  catch {
    throw new Error('The report must be JSON.')
  }
  if (typeof report !== 'object' || report === null || Array.isArray(report)) {
    throw new Error('The report must be a JSON object.')
  }
  const version = (report as { schemaVersion?: unknown }).schemaVersion
  if (version === undefined) {
    (report as { schemaVersion: number }).schemaVersion = SCHEMA_VERSION
  }
  else if (version !== SCHEMA_VERSION) {
    throw new Error(`The report must use schema version ${SCHEMA_VERSION}. See ${REVIEW_ORIGIN}/agent-feedback/protocol.md`)
  }
  return report as Record<string, unknown>
}

/** What is installed, so reports carry real versions. Entries the agent set win. */
export function installedVersions(cwd: string): Record<string, string> {
  const versions: Record<string, string> = { cli: cliVersion }
  const nuxt = getNuxtPkgVersion(cwd)
  if (nuxt) {
    versions.nuxt = nuxt
  }
  // Only the Nitro that the project's Nuxt depends on, never one found elsewhere.
  const nitro = getPkgVersion(cwd, 'nitropack', {
    via: ['nuxt'],
    strict: true,
  })
  || getPkgVersion(cwd, 'nitro', {
    via: ['nuxt'],
    strict: true,
  })
  if (nitro) {
    versions.nitro = nitro
  }
  return versions
}

export function reviewUrl(report: Record<string, unknown>): string {
  return `${REVIEW_ORIGIN}/agent-feedback#report=${Buffer.from(JSON.stringify(report)).toString('base64url')}`
}

/** Keep in sync with `PRIVACY_PATTERNS` in nuxt.com's `shared/utils/agent-feedback.ts`, which checks again. */
const PRIVATE_DATA: [RegExp, string][] = [
  [/\b(?:sk|pk|rk|ghp|gho|ghu|ghs|github_pat|xox[abpr]|AKIA|eyJ)[\w-]{12,}/g, '[secret]'],
  [/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email]'],
  [/\bhttps?:\/\/(?!(?:www\.)?nuxt\.com\b|github\.com\/nuxt)[^\s)'"`]+/gi, '[url]'],
  [/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[ip]'],
  [/\/(?:Users|home|var|private|mnt|srv)\/[^\s'"`]+|[A-Z]:\\[^\s'"`]+/g, '[path]'],
  [/\bat [\w$.<>]+ \(.+:\d+:\d+\)/g, '[stack frame]'],
]

/** Fields the agent wrote; versions and the reporter come from the environment. */
const FREE_TEXT_FIELDS = new Set([
  'title',
  'steps',
  'observed',
  'expected',
  'comparison',
  'setup',
])

/** Replaces private data in the free-text fields, in place. Returns how many matches were replaced. */
export function redactReport(report: Record<string, unknown>): number {
  let count = 0
  const redact = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return PRIVATE_DATA.reduce((text, [pattern, placeholder]) => text.replace(pattern, () => {
        count++
        return placeholder
      }), value)
    }
    if (Array.isArray(value)) {
      return value.map(redact)
    }
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [
        key,
        redact(item),
      ]))
    }
    return value
  }
  for (const key of Object.keys(report)) {
    if (FREE_TEXT_FIELDS.has(key)) {
      report[key] = redact(report[key])
    }
  }
  return count
}
