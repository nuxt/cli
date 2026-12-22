import process from 'node:process'

import { defineCommand } from 'citty'
import { relative } from 'pathe'

import { normalizeIP, refuseIPGrant } from '../dev/access/ip'
import { TOKEN_HEADER } from '../dev/access/request'
import { accessDir, GRANT_TTL_MS, hashSecret, randomSecret, readGrants, removeGrants, writeGrant } from '../dev/access/store'
import { locateProject } from '../dev/preflight'
import { ActionableError } from '../utils/errors'
import { logger } from '../utils/logger'
import { resolveRootDir } from '../utils/paths'
import { quoteArgument } from '../utils/shell-quote'
import { rootDirArgs } from './_shared'

export default defineCommand({
  meta: {
    name: 'approve',
    description: 'Let other devices reach the Nuxt dev server',
  },
  args: {
    ...rootDirArgs,
    ip: {
      type: 'string',
      description: 'Approve every request from the IP address of a single device on your network',
      valueHint: 'address',
    },
    token: {
      type: 'boolean',
      description: `Create a token for a client without a browser, to send in the \`${TOKEN_HEADER}\` header`,
    },
    list: {
      type: 'boolean',
      description: 'List the approved clients',
    },
    reset: {
      type: 'boolean',
      description: 'Revoke every approved client and close their connections',
    },
  },
  async run(ctx) {
    const cwd = resolveRootDir(ctx.args)
    const ip = ctx.args.ip as string | undefined
    const actions = [
      ip !== undefined && `--ip ${quoteArgument(ip, process.platform === 'win32')}`,
      ctx.args.token && '--token',
      ctx.args.list && '--list',
      ctx.args.reset && '--reset',
    ].filter((action): action is string => !!action)
    if (actions.length !== 1) {
      throw new ActionableError('Pass one of `--ip <address>`, `--token`, `--list` or `--reset`.')
    }
    const project = locateProject(cwd)
    if (!project.isProject) {
      const where = relative(process.cwd(), project.ancestor ?? cwd)
      throw new ActionableError(project.ancestor
        ? `No Nuxt project in \`${cwd}\`. A Nuxt project was found in \`${project.ancestor}\`: run \`nuxt approve ${where
          ? `--cwd ${quoteArgument(where, process.platform === 'win32')} `
          : ''}${actions[0]}\` to approve clients of its dev server.`
        : `No Nuxt project in \`${cwd}\`. Run \`nuxt approve\` in the project of the dev server, or pass \`--cwd\`.`)
    }
    const dir = accessDir(cwd)

    if (ctx.args.reset) {
      const count = await removeGrants(dir).catch((error: NodeJS.ErrnoException) => {
        throw new ActionableError(`Cannot revoke the approved clients in \`${dir}\` (${error?.code || error?.message}). Run the command as a user who can write to the project.`)
      })
      logger.success(count
        ? `Revoked every approved client (${count}). Their open connections close within a few seconds.`
        : 'No client was approved.')
      return
    }

    if (ctx.args.list) {
      const grants = await readGrants(dir, { strict: true }).catch((error: NodeJS.ErrnoException) => {
        throw new ActionableError(`Cannot read the approved clients in \`${dir}\` (${error?.code || error?.message}). Run the command as a user who can read the project.`)
      })
      if (!grants.length) {
        logger.info('No client is approved. Devices other than this one are asked for an access code shown in the terminal of `nuxt dev`.')
        return
      }
      const until = (expires: number) => new Date(expires).toLocaleString()
      const lines = grants
        .sort((a, b) => a.expires - b.expires || a.kind.localeCompare(b.kind) || a.hash.localeCompare(b.hash))
        .map(grant => grant.kind === 'ip'
          ? `IP address ${grant.ip}, until ${until(grant.expires)}`
          : `${grant.kind === 'session'
            ? 'Browser'
            : 'Token'} ${grant.hash.slice(0, 8)}, until ${until(grant.expires)}`)
      logger.info(`Approved clients:\n${lines.join('\n')}\n\nRevoke them all with \`nuxt approve --reset\`.`)
      return
    }

    const expires = Date.now() + GRANT_TTL_MS
    if (ip !== undefined) {
      const address = normalizeIP(ip)
      if (!address) {
        throw new ActionableError(`\`${ip}\` is not an IP address.`)
      }
      const refused = await refuseIPGrant(address)
      if (refused) {
        throw new ActionableError(`Cannot approve ${address}: ${refused}\nUse \`nuxt approve --token\` instead, or list it in \`devServer.accessControl.trustedIPs\` if no other client can connect from it.`)
      }
      await writeGrant(dir, {
        kind: 'ip',
        hash: hashSecret(address),
        expires,
        ip: address,
      })
      logger.success(`Approved ${address} for 24 hours. Every client connecting from it is let in, so if devices share it (behind a proxy or NAT), revoke it with \`nuxt approve --reset\` and use \`nuxt approve --token\` instead.`)
      return
    }

    const token = randomSecret()
    await writeGrant(dir, {
      kind: 'token',
      hash: hashSecret(token),
      expires,
    })
    // Only the token goes to stdout, so `$(nuxt approve --token)` captures it alone.
    process.stderr.write(`Created a token, valid for 24 hours. Send it in the \`${TOKEN_HEADER}\` header. It is not shown again:\n`)
    process.stdout.write(`${token}\n`)
  },
})
