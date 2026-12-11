# Warp

Concord can register its MCP server for the Warp app and, on macOS, for the
Warp Agent CLI. This page separates what Warp's docs state from what this
repository has not run against a live Warp session.

Warp was not installed on the machine that added this adapter. Nothing here
is a live check of `start_work`, `inspect_work`, `update_work`,
`transfer_work`, or `finish_work`.

## What Warp's documentation states

Sources, read 2026-12-10:

- [MCP in the Warp app](https://docs.warp.dev/agents/capabilities/mcp/)
- [Warp Agent CLI configuration](https://docs.warp.dev/agents/cli/configuration/)
- [Rules](https://docs.warp.dev/agents/capabilities/rules/)
- [Warp Agent CLI overview](https://docs.warp.dev/agents/cli/)

The Warp app reads file-based MCP config from `~/.warp/.mcp.json` (global) and
`.warp/.mcp.json` at the project root. Global Warp servers auto-spawn. Project
servers stay off until you start them in **Settings > Agents > MCP servers**.
Warp also asks you to approve edits to those files.

The Warp Agent CLI keeps a separate MCP file. On macOS that file is
`~/.warp_cli/.mcp.json`. The CLI reads that global file only; it does not
load project MCP files. Servers there start once you are logged in. Linux and
Windows docs give a `settings.toml` directory (`$XDG_CONFIG_HOME/warp-terminal/cli`
or `%LOCALAPPDATA%\warp\Warp\config\cli`) and do not name the MCP filename.
`/mcp` in the CLI prints the path it is actually reading.

The `warp` command is the Warp Agent CLI. Rules come from `AGENTS.md`, or from
`WARP.md` when that file is also present: in one directory `WARP.md` wins.
Global rules can live in `~/.agents/AGENTS.md`. The CLI `/status` panel shows
a conversation id. The docs do not name an environment variable or lifecycle
hook that passes that id to an MCP server.

Oz, Warp's cloud agent CLI, has its own MCP docs. This adapter does not write
Oz config.

## What Concord writes

`concord setup` adds the project file `.warp/.mcp.json` with the other
project MCP files. When `warp` is on `PATH`, or `~/.warp` already exists (or
`~/.warp_cli` on macOS), setup also writes `~/.warp/.mcp.json`. On macOS it
also writes `~/.warp_cli/.mcp.json`.

```json
{
  "mcpServers": {
    "concord": {
      "command": "concord-mcp",
      "env": { "CONCORD_AGENT_KIND": "warp" }
    }
  }
}
```

A `concord` entry Concord did not write is left in place, including a wrapper
command, extra arguments, or a file that is not JSON. Re-running setup refreshes
only an entry Concord owns, and keeps extra fields such as `disabled`. Other
servers in the file stay. Repo setup and user setup edit different files: a
project file does not replace `~/.warp/.mcp.json`, and the user file does not
replace `.warp/.mcp.json`.

`concord-mcp` has to be on the `PATH` Warp uses when it spawns the server.

Instructions already go to `AGENTS.md`. If `WARP.md` exists, setup merges the
same Concord block into it, because that is the file Warp reads first. Setup
does not create `WARP.md`.

## Limits

`concord adapters status` reports `pull` only after an auto-started file
(app global, or the macOS CLI file) contains Concord's server. A project file
by itself stays `action_required`. The report does not claim busy delivery,
idle delivery, or steering.

There is no Warp lifecycle hook in the public docs, so Concord cannot mint a
session id for you. Pass a stable `agent_id` on workflow calls, or poll with
`concord work`. Treat peer delivery as unverified until a live session shows
otherwise. An idle Warp agent has no documented wake-up.

Linux and Windows CLI MCP paths stay unwritten until Warp publishes them.
