# Warp

Concord can register its MCP server for the Warp app and, on macOS, for the
Warp Agent CLI.

## Live check

On 2026-12-18, Warp Agent CLI `v0.2026.12.09.08.19` ran all five workflow tools
in a Linux sandbox. The `concord setup` command wrote a `concord` entry without
`args` to both `.warp/.mcp.json` and `~/.warp/.mcp.json`. Warp's `/mcp` view
showed five tools after a manual start.

The MCP trace recorded a successful `tools/list` response on 2026-12-17.
The next day the agent reported `MCP listing failed` and called each tool by name.
Warp required manual approval for every call.

1. `start_work` created an active task at version 1.
2. `inspect_work` showed no updates.
3. `update_work` recorded progress #1.
4. `transfer_work` rejected a reassignment without a `reason`. The retry
   supplied one and moved the task to `assigned` at version 2.
5. `finish_work` completed the task at version 3. Concord's SQLite database
   confirmed the final state and both ownership events (`reassign` and `close`).

The run left peer delivery (prompt and reply), idle wake-up, steering and
global server auto-start unverified. It did not cover the Warp GUI or the
macOS CLI file `~/.warp_cli/.mcp.json`.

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
