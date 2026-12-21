---
title: "nuxt approve"
description: The approve command lets other devices reach your Nuxt dev server.
links:
  - label: Source
    icon: i-simple-icons-github
    to: https://github.com/nuxt/cli/blob/main/packages/nuxt-cli/src/commands/approve.ts
    size: xs
---

<!--approve-cmd-->
```bash [Terminal]
npx nuxt approve [ROOTDIR] [--cwd=<directory>] [--ip=<address>] [--token] [--list] [--reset]
```
<!--/approve-cmd-->

`nuxt dev` only responds to your own machine and the clients you approved (see [Access from other devices](/docs/api/commands/dev#access-from-other-devices)). A browser on another device can ask for access with a code shown in the terminal of `nuxt dev`. The `approve` command lets in clients that cannot do that, and revokes approvals.

## Arguments

<!--approve-args-->
| Argument  | Description                                          |
|-----------|------------------------------------------------------|
| `ROOTDIR` | The root directory of your Nuxt project (default: .) |
<!--/approve-args-->

## Options

<!--approve-opts-->
| Option              | Default | Description                                                                             |
|---------------------|---------|-----------------------------------------------------------------------------------------|
| `--cwd=<directory>` |         | Specify the root directory of your Nuxt project                                         |
| `--ip=<address>`    |         | Approve every request from an IP address of your network                                |
| `--token`           |         | Create a token for a client without a browser, to send in the `x-nuxt-dev-token` header |
| `--list`            |         | List the approved clients                                                               |
| `--reset`           |         | Revoke every approved client and close their connections                                |
<!--/approve-opts-->

Approvals last 24 hours and survive restarts of the dev server. They are kept in `node_modules/.cache/nuxt/dev-access/` in your project, which holds hashes rather than secrets and which the dev server never serves.

**Examples:**

```bash [Terminal]
# Let every request from a phone on your network in
npx nuxt approve --ip 192.168.1.20

# Create a token for a client without a browser
TOKEN=$(npx nuxt approve --token)
curl -H "x-nuxt-dev-token: $TOKEN" http://192.168.1.10:3000/api/hello

# Revoke every approval: open connections close within a few seconds
npx nuxt approve --reset
```

::note
An approved IP address vouches for everything on that device, including websites open in its browser, so it only applies to requests for an IP address, a `localhost` name or a host in `devServer.accessControl.trustedHosts`, and not to requests a proxy forwarded from another client. Addresses that many clients share cannot be approved: `127.0.0.1` (every proxy and tunnel on your machine), the default gateway of a container, and public addresses. Use `--token` for those, or list a proxy you trust in `devServer.accessControl.trustedIPs`.
::
