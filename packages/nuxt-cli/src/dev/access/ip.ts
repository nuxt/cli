import { readFile } from 'node:fs/promises'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'

/**
 * An IP address in canonical form: lowercase, without brackets or zone index,
 * an IPv4-mapped IPv6 address as IPv4 and other IPv6 addresses compressed.
 * `undefined` for anything that is not an IP address.
 */
export function normalizeIP(value: string | undefined): string | undefined {
  if (!value) {
    return undefined
  }
  let ip = value.trim().toLowerCase()
  if (ip.startsWith('[') && ip.endsWith(']')) {
    ip = ip.slice(1, -1)
  }
  const zone = ip.indexOf('%')
  if (zone !== -1) {
    ip = ip.slice(0, zone)
  }
  const version = isIP(ip)
  if (version === 6) {
    const bytes = toBytes(ip)!
    if (bytes.slice(0, 10).every(byte => byte === 0) && bytes[10] === 0xFF && bytes[11] === 0xFF) {
      return bytes.slice(12).join('.')
    }
    return new URL(`http://[${ip}]`).hostname.slice(1, -1)
  }
  return version
    ? ip
    : undefined
}

export function isLoopbackIP(value: string | undefined): boolean {
  const ip = normalizeIP(value)
  if (!ip) {
    return false
  }
  return ip.includes(':')
    ? ip === '::1'
    : ip.startsWith('127.')
}

/** `0.0.0.0` or `::`, which some systems route to this machine. */
export function isUnspecifiedIP(value: string | undefined): boolean {
  const ip = normalizeIP(value)
  return ip === '0.0.0.0' || ip === '::'
}

const PRIVATE_RANGES = [
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  // Carrier-grade NAT, which Tailscale assigns from
  '100.64.0.0/10',
  '169.254.0.0/16',
  'fc00::/7',
  'fe80::/10',
]

/** Whether the address belongs to a private network: neither loopback nor public. */
export function isPrivateIP(ip: string): boolean {
  return PRIVATE_RANGES.some(range => matchesCIDR(ip, range))
}

/** Whether `ip` is the address `range` names, or belongs to it (`192.168.1.0/24`, `fd00::/8`). */
export function matchesCIDR(ip: string, range: string): boolean {
  const [base, bitsValue] = range.split('/')
  const a = toBytes(normalizeIP(ip))
  const b = toBytes(normalizeIP(base))
  if (!a || !b || a.length !== b.length) {
    return false
  }
  const bits = bitsValue === undefined
    ? a.length * 8
    : Number(bitsValue)
  if (!Number.isInteger(bits) || bits < 0 || bits > a.length * 8) {
    return false
  }
  for (let i = 0; i < a.length; i++) {
    const remaining = bits - i * 8
    if (remaining <= 0) {
      break
    }
    const mask = remaining >= 8
      ? 0xFF
      : (0xFF << (8 - remaining)) & 0xFF
    if ((a[i]! & mask) !== (b[i]! & mask)) {
      return false
    }
  }
  return true
}

/**
 * The client an address stands for when counting its attempts: the address
 * itself for IPv4, its /64 network for IPv6, since a single device can use
 * any address in it.
 */
export function clientKey(value: string): string {
  const ip = normalizeIP(value)
  const bytes = ip?.includes(':') && toBytes(ip)
  if (!bytes) {
    return ip ?? value
  }
  const groups = Array.from({ length: 4 }, (_, i) => ((bytes[i * 2]! << 8) | bytes[i * 2 + 1]!).toString(16))
  return `${groups.join(':')}::/64`
}

function toBytes(ip: string | undefined): number[] | undefined {
  if (!ip || !isIP(ip)) {
    return undefined
  }
  if (!ip.includes(':')) {
    return ip.split('.').map(Number)
  }
  const [head = '', tail = ''] = ip.includes('::')
    ? ip.split('::')
    : [ip, '']
  const groups = (part: string): number[] => {
    const words: number[] = []
    for (const group of part
      ? part.split(':')
      : []) {
      if (group.includes('.')) {
        const v4 = group.split('.').map(Number)
        words.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!)
      }
      else {
        words.push(Number.parseInt(group, 16))
      }
    }
    return words
  }
  const start = groups(head)
  const end = groups(tail)
  const words: number[] = [
    ...start,
    ...Array.from<number>({ length: 8 - start.length - end.length }).fill(0),
    ...end,
  ]
  return words.flatMap(word => [word >> 8, word & 0xFF])
}

const OWN_ADDRESSES_TTL_MS = 5000
let ownAddresses: { addresses: Set<string>, expires: number } | undefined

/**
 * Whether `ip` is assigned to a network interface of this machine. Only a
 * process on this machine connects from one of its own addresses. Link-local
 * addresses never count, since a device on another link can use the same one.
 */
export function isOwnAddress(value: string | undefined): boolean {
  const ip = normalizeIP(value)
  return !!ip && !matchesCIDR(ip, 'fe80::/10') && !matchesCIDR(ip, '169.254.0.0/16') && isInterfaceAddress(ip)
}

/** Whether `ip` is assigned to a network interface of this machine, link-local or not. */
function isInterfaceAddress(value: string | undefined): boolean {
  const ip = normalizeIP(value)
  if (!ip) {
    return false
  }
  const now = Date.now()
  if (!ownAddresses || ownAddresses.expires <= now) {
    const addresses = new Set<string>()
    for (const info of Object.values(networkInterfaces()).flat()) {
      const address = normalizeIP(info?.address)
      if (address) {
        addresses.add(address)
      }
    }
    ownAddresses = { addresses, expires: now + OWN_ADDRESSES_TTL_MS }
  }
  return ownAddresses.addresses.has(ip)
}

/**
 * Why an IP address cannot be approved, if it cannot: addresses that many
 * clients share. `trustedIPs` in the config can still allow them.
 */
export async function refuseIPGrant(ip: string): Promise<string | undefined> {
  if (!isIP(ip)) {
    return 'it is not an IP address.'
  }
  if (isLoopbackIP(ip) || isInterfaceAddress(ip)) {
    return 'every proxy and tunnel on this machine connects from it.'
  }
  if ((await defaultGateways()).includes(ip)) {
    return 'it is the default gateway, which every client of a published container port shares.'
  }
  if (!isPrivateIP(ip)) {
    return 'it is a public address, which can be shared by many devices.'
  }
  return undefined
}

/** Default IPv4 gateways of the machine, read where Linux (and so a container) lists them. */
async function defaultGateways(): Promise<string[]> {
  const table = await readFile('/proc/net/route', 'utf8').catch(() => '')
  return table
    .split('\n')
    .slice(1)
    .map(line => line.trim().split(/\s+/))
    .filter(columns => columns[1] === '00000000' && columns[2] && columns[2] !== '00000000')
    .map((columns) => {
      const hex = columns[2]!
      return [6, 4, 2, 0].map(i => Number.parseInt(hex.slice(i, i + 2), 16)).join('.')
    })
}
