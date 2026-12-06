# JetBrains Junie

Concord integrates with [JetBrains Junie](https://junie.jetbrains.com/docs/) through
its MCP configuration. Junie CLI and the standalone Junie IDE plugin use the same
MCP JSON format, so one registration serves both. This is an integration with the
coding harness, independent of which model provider it uses.

## Setup

Install Concord and Junie, then run `concord setup` from your repository. Setup
registers the Concord MCP server in the project's `.junie/mcp/mcp.json` and
writes Concord's workflow block to `.junie/AGENTS.md` - it writes those files
whether or not `junie` is on PATH; only `concord adapters status` and
`concord doctor` use the PATH check, for detection. Other servers and unrelated
keys already in either file are preserved. Setup is safe to re-run: an entry
Concord wrote is refreshed in place and keeps the extra fields you added to it,
while a hand-written `concord` entry of your own is left untouched.

Junie reads guidelines from `.junie/AGENTS.md` first; when that file is absent it
uses the repository's `AGENTS.md` together with `.junie/playbook.md`. Concord
writes `.junie/AGENTS.md` so its instructions are read even when a root
When Concord creates `.junie/AGENTS.md`, it carries over the rules from an existing root `AGENTS.md` and `.junie/playbook.md`, so those guidelines stay visible to Junie.
`AGENTS.md` already exists for other tools.

`concord setup --global` writes the user-scope files instead
(`~/.junie/mcp/mcp.json` and `~/.junie/AGENTS.md`), which apply in every
project. A first interactive run accepts global mode by default; pass
`--repo-files` if you also want the repository-local files.

If `mcp.json` is not valid JSON, setup never overwrites it: it prints the
problem and stops at that file, and the steps after it in the same run are
skipped. Fix or remove the file, then re-run setup.

The installed entry is equivalent to:

```json
{
  "mcpServers": {
    "concord": {
      "command": "concord-mcp",
      "env": {
        "CONCORD_REPO_ROOT": "/path/to/your/repository",
        "CONCORD_AGENT_KIND": "junie"
      }
    }
  }
}
```

`concord-mcp` must be on Junie's PATH. The repository comes from the directory
where you run `concord setup`; re-run it when you want the server pinned to a
different checkout.

## Session identity

The installed entry pins `CONCORD_AGENT_KIND` to `junie`, so a Junie server that
was started from another harness's shell does not take the parent's identity,
and `CONCORD_REPO_ROOT` to the repository it was set up in. What it cannot do is
read a Junie session ID, so the server resolves no identity of its own. Set an
explicit one before launching Junie:

```sh
cd /path/to/repository
export CONCORD_AGENT_ID="junie:$(node -e 'console.log(require("node:crypto").randomUUID())')"
junie
```

Give every concurrent Junie session its own id; two sessions sharing one id act
as the same owner. If the MCP process cannot inherit that variable, give the
session a unique ID explicitly with
`concord inbox register --provider junie --agent <unique-id>` and pass that same
`agent_id` on write calls, with `kind: junie` on `start_work`.

Presence and dashboard output use the `junie` agent kind.

## Workflow and messages

Junie exposes the five Concord tools - `start_work`, `inspect_work`,
`update_work`, `transfer_work` and `finish_work`. Check the `repo_root` returned
by the first call before claiming work.

Delivery is busy-only (`pull` + `busy`): messages reach a Junie session only
while a turn runs, and idle wake-up is **not verified**. A message sent while the
session is idle waits in the durable inbox until the agent's next turn - ask the
agent to check its inbox when a turn starts. `concord adapters status` reports
exactly these capabilities, so nothing claims reachability that has not been
verified.

## Status and removal

`concord adapters status` and `concord doctor` report Junie detection and its
registration: `junie` missing from PATH, an `mcp.json` without Concord's server,
a config file that cannot be read, or an installed registration with its
`pull, busy` capabilities. The check accepts either the project `.junie/mcp/mcp.json`
or the user `~/.junie/mcp/mcp.json`.

`concord adapters install` and `concord adapters uninstall` do not manage this
registration - there is no Junie branch in those commands. To repair it, run
`concord setup --repo-files` (or `--global` for the user file); to remove it,
delete the `mcpServers.concord` entry from `mcp.json` yourself, leaving the rest
of the file in place.

## Verification

Setup behaviour is covered by unit tests - target registration, idempotent
re-runs, preservation of other servers and of user fields on Concord's entry -
and the adapter's status reporting is covered in
`test/install/junie-status.test.ts`. Live Junie sessions have not been exercised
for this guide: the busy-only delivery path above is documented from the
harness configuration, not from a live run. Idle wake-up is unverified by design
until a live session proves it.
