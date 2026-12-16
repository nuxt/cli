---
title: "nuxt feedback"
description: The feedback command opens a Nuxt feedback report drafted by a coding agent in a review form on nuxt.com.
links:
  - label: Source
    icon: i-simple-icons-github
    to: https://github.com/nuxt/cli/blob/main/packages/nuxt-cli/src/commands/feedback.ts
    size: xs
---

<!--feedback-cmd-->
```bash [Terminal]
npx nuxt feedback [REPORT] [--cwd=<directory>] [--instructions] [--open]
```
<!--/feedback-cmd-->

The `feedback` command is the last step of the [Nuxt agent feedback protocol](https://nuxt.com/agent-feedback/protocol.md). A coding agent that hit friction with Nuxt, its CLI, Nitro, a module or the docs writes an anonymized report as JSON, and this command opens it in a review form on nuxt.com. Nothing is sent until you review the report and select **Send feedback**.

## Arguments

<!--feedback-args-->
| Argument | Description                                                    |
|----------|----------------------------------------------------------------|
| `REPORT` | Path to the report JSON, or `-` to read it from standard input |
<!--/feedback-args-->

## Options

<!--feedback-opts-->
| Option              | Default | Description                                                                     |
|---------------------|---------|---------------------------------------------------------------------------------|
| `--cwd=<directory>` | `.`     | Specify the root directory of your Nuxt project                                 |
| `--instructions`    | `false` | Print the agent feedback protocol, or nothing in CI or while feedback is paused |
| `--open`            | `true`  | Open the review form in a browser                                               |
| `--no-open`         |         | Only print the review form URL                                                  |
<!--/feedback-opts-->

The command fills in the Nuxt, Nitro and Nuxt CLI versions installed in the project and the name of the coding agent, replaces any path, URL, email, IP address, token or stack frame left in the report with a placeholder, prints the review URL and opens it in your browser. In CI, or with `--no-open`, it only prints the URL.

The `AGENTS.md` block that opts a project in tells agents to run `npx nuxt feedback --instructions` before their final response. It prints the current protocol from nuxt.com, and prints nothing in CI or while the Nuxt team has paused agent feedback.

```bash [Terminal]
npx nuxt feedback report.json
# or
cat report.json | npx nuxt feedback
# what agents read first
npx nuxt feedback --instructions
```

The report travels in the URL fragment, which browsers never send to a server, so opening the form shares nothing. The form validates the report, flags URLs, paths, emails, tokens and stack traces left in it, and lists open GitHub issues that may already cover it.
