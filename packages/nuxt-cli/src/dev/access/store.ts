import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'

import { join } from 'pathe'

import { normalizeIP } from './ip'

/**
 * Approvals of a project's dev server: one file per grant, named by its kind
 * and the SHA-256 of its secret (or IP address). Only hashes, expiry times and
 * the addresses of IP grants are written, and writing here is what proves
 * local access, so `nuxt approve` needs nothing else.
 */
export const ACCESS_DIR = 'node_modules/.cache/nuxt/dev-access'

/** Approvals last a fixed 24 hours. */
export const GRANT_TTL_MS = 24 * 60 * 60_000

/** How often grants are read again: revocations close connections within it. */
const SYNC_INTERVAL_MS = 2000

/**
 * - `session`: a browser approved with an access code (cookie).
 * - `token`: a client approved with `nuxt approve --token` (header).
 * - `ip`: an IP address (`nuxt approve --ip`, or an option of the access page).
 */
export type GrantKind = 'session' | 'token' | 'ip'

export interface Grant {
  kind: GrantKind
  /** SHA-256 of the secret or IP address. */
  hash: string
  expires: number
  ip?: string
}

const GRANT_FILE_RE = /^(session|token|ip)-([\da-f]{64})\.json$/

export function accessDir(rootDir: string): string {
  return join(rootDir, ACCESS_DIR)
}

/** A random 256-bit secret, base64url. */
export function randomSecret(): string {
  return randomBytes(32).toString('base64url')
}

/** SHA-256 of a secret, hex, as stored. */
export function hashSecret(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/** Compare two secrets in constant time, whatever their lengths. */
export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(
    createHash('sha256').update(a).digest(),
    createHash('sha256').update(b).digest(),
  )
}

/** Write a grant atomically, so a dev server never reads a partial file. */
export async function writeGrant(dir: string, grant: Grant): Promise<void> {
  await mkdir(dir, { recursive: true })
  const tmp = join(dir, `.tmp-${randomBytes(8).toString('hex')}`)
  const data = grant.kind === 'ip'
    ? { expires: grant.expires, ip: grant.ip }
    : { expires: grant.expires }
  try {
    await writeFile(tmp, JSON.stringify(data), { mode: 0o600 })
    await rename(tmp, join(dir, `${grant.kind}-${grant.hash}.json`))
  }
  catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

/** A valid, unexpired grant, if its file exists. `hash` is always a hash, never client input. */
async function readGrant(dir: string, kind: GrantKind, hash: string): Promise<Grant | undefined> {
  const text = await readFile(join(dir, `${kind}-${hash}.json`), 'utf8').catch(() => undefined)
  return text === undefined
    ? undefined
    : parseGrant(kind, hash, text)
}

/**
 * Every valid grant in `dir`. Expired and malformed files are removed. With
 * `strict`, a directory or grant that cannot be read throws rather than being
 * skipped.
 */
export async function readGrants(dir: string, { strict = false }: { strict?: boolean } = {}): Promise<Grant[]> {
  const unreadable = <T>(fallback: T) => (error: NodeJS.ErrnoException): T => {
    if (strict && error?.code !== 'ENOENT') {
      throw error
    }
    return fallback
  }
  const names = await readdir(dir).catch(unreadable([] as string[]))
  const grants: Grant[] = []
  await Promise.all(names.map(async (name) => {
    const match = GRANT_FILE_RE.exec(name)
    if (!match) {
      return
    }
    const file = join(dir, name)
    const read = await stat(file).catch(unreadable(undefined))
    const text = read && await readFile(file, 'utf8').catch(unreadable(undefined))
    const grant = text && parseGrant(match[1] as GrantKind, match[2]!, text)
    if (grant) {
      grants.push(grant)
      return
    }
    // A grant renewed meanwhile has replaced the file, which then has to stay.
    const current = text !== undefined && await stat(file).catch(() => undefined)
    if (current && current.ino === read!.ino && current.mtimeMs === read!.mtimeMs) {
      await rm(file, { force: true }).catch(() => {})
    }
  }))
  return grants
}

/** Remove the grants `filter` matches (all of them by default), returning how many there were. */
export async function removeGrants(dir: string, filter: (grant: { kind: GrantKind, hash: string }) => boolean = () => true): Promise<number> {
  const names = await readdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error?.code === 'ENOENT') {
      return [] as string[]
    }
    throw error
  })
  const removed = names.filter((name) => {
    const match = GRANT_FILE_RE.exec(name)
    return !!match && filter({ kind: match[1] as GrantKind, hash: match[2]! })
  })
  await Promise.all(removed.map(name => rm(join(dir, name), { force: true })))
  return removed.length
}

function parseGrant(kind: GrantKind, hash: string, text: string): Grant | undefined {
  let data: { expires?: unknown, ip?: unknown }
  try {
    data = JSON.parse(text)
  }
  catch {
    return undefined
  }
  const expires = data?.expires
  if (typeof expires !== 'number' || !(expires > Date.now())) {
    return undefined
  }
  if (kind !== 'ip') {
    return { kind, hash, expires }
  }
  const ip = typeof data.ip === 'string'
    ? normalizeIP(data.ip)
    : undefined
  if (ip && ip === data.ip && hashSecret(ip) === hash) {
    return { kind, hash, expires, ip }
  }
  return undefined
}

/**
 * The grants of an access directory, cached in memory. A credential missing
 * from the cache is looked up in its file (a token `nuxt approve` just
 * created), and the directory is read again every 2 seconds so that grants
 * removed by `nuxt approve --reset`, or expired, close their connections. So
 * do grants replaced since, as when an address is approved again after a reset.
 */
export class Grants {
  readonly dir: string
  readonly ready: Promise<void>
  #grants = new Map<string, Grant>()
  /** The close call of each connection, by grant, with the expiry of the grant it was accepted with. */
  #connections = new Map<string, Map<() => void, number>>()
  #timer: ReturnType<typeof setInterval>
  #syncing?: Promise<void>

  constructor(dir: string) {
    this.dir = dir
    this.ready = this.sync()
    this.#timer = setInterval(() => void this.sync(), SYNC_INTERVAL_MS)
    this.#timer.unref?.()
  }

  /** The grant of a session secret, token or IP address, if it is valid. */
  async find(kind: GrantKind, value: string): Promise<Grant | undefined> {
    const hash = hashSecret(value)
    const id = `${kind}:${hash}`
    const cached = this.#grants.get(id)
    if (cached) {
      return cached.expires > Date.now()
        ? cached
        : undefined
    }
    const grant = await readGrant(this.dir, kind, hash)
    if (grant) {
      this.#grants.set(id, grant)
    }
    return grant
  }

  /**
   * Approve a session (returning its secret) or an IP address. An approval
   * that cannot be written is not given, since `nuxt approve --reset` could
   * not revoke it.
   */
  async add(kind: 'session' | 'ip', ip?: string): Promise<string> {
    const secret = kind === 'ip'
      ? ip!
      : randomSecret()
    const grant: Grant = {
      kind,
      hash: hashSecret(secret),
      expires: Date.now() + GRANT_TTL_MS,
      ip,
    }
    await writeGrant(this.dir, grant)
    this.#grants.set(`${kind}:${grant.hash}`, grant)
    return secret
  }

  /** Withdraw an approval {@link add} gave. */
  async remove(kind: 'session' | 'ip', secret: string): Promise<void> {
    const hash = hashSecret(secret)
    this.#grants.delete(`${kind}:${hash}`)
    await removeGrants(this.dir, grant => grant.kind === kind && grant.hash === hash)
  }

  /** Read the directory again, and close the connections of grants that are gone or expired. */
  sync(): Promise<void> {
    this.#syncing ??= this.#sync().finally(() => {
      this.#syncing = undefined
    })
    return this.#syncing
  }

  async #sync(): Promise<void> {
    const grants = await readGrants(this.dir)
    const next = new Map(grants.map(grant => [`${grant.kind}:${grant.hash}`, grant]))
    // A grant written while the directory was being read is not in the listing, or is listed as it was before.
    for (const [id, grant] of this.#grants) {
      const listed = next.get(id)
      const current = (!listed || listed.expires < grant.expires) && grant.expires > Date.now() && await readGrant(this.dir, grant.kind, grant.hash)
      if (current) {
        next.set(id, current)
      }
    }
    this.#grants = next
    for (const [id, connections] of [...this.#connections]) {
      const expires = next.get(id)?.expires
      for (const [close, accepted] of [...connections]) {
        if (accepted !== expires) {
          connections.delete(close)
          this.#close(close)
        }
      }
      if (connections.size === 0 && this.#connections.get(id) === connections) {
        this.#connections.delete(id)
      }
    }
  }

  /** Run `close` once the grant a connection was accepted with is revoked. Returns the untrack call. */
  track(grant: Grant, close: () => void): () => void {
    const id = `${grant.kind}:${grant.hash}`
    let set = this.#connections.get(id)
    if (!set) {
      set = new Map()
      this.#connections.set(id, set)
    }
    const connections = set
    connections.set(close, grant.expires)
    return () => {
      connections.delete(close)
      if (connections.size === 0 && this.#connections.get(id) === connections) {
        this.#connections.delete(id)
      }
    }
  }

  close(): void {
    clearInterval(this.#timer)
  }

  #close(close: () => void): void {
    try {
      close()
    }
    catch {
      // a connection that cannot be closed is already gone
    }
  }
}
