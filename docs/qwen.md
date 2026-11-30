# Qwen Code

Concord integrates with the `qwen` CLI from Qwen Code through its project MCP
configuration. This is an integration with the coding harness, independent of
which model provider it uses.

## Setup

Install Concord and Qwen Code (v0.26.4 or newer), then run `concord setup` from
your repository. When `qwen` is on PATH, setup registers the Concord MCP server
in the project's `.qwen/settings.json`, preserving the other servers and
unrelated keys already in the file. Setup is safe to re-run: an entry Concord
wrote is refreshed in place and keeps the extra fields you added to it, while a
hand-written `concord` entry of your own is left untouched. A `settings.json`
that is not valid JSON is never overwritten — it is reported so you can fix or
remove it, and the rest of setup keeps running.

The installed entry is equivalent to:

```json
{
  "mcpServers": {
    "concord": {
      "command": "concord-mcp",
      "env": {
        "CONCORD_REPO_ROOT": "/path/to/your/repository",
        "CONCORD_AGENT_KIND": "qwen"
      }
    }
  }
}
```

`concord-mcp` must be on Qwen Code's PATH. The repository comes from the
directory where you run `concord setup`; re-run it when you want the server
pinned to a different checkout.

Workflow instructions go into the standard instruction files (`AGENTS.md` and
friends), the same as for every other client.

## Session identity

The installed entry pins `CONCORD_AGENT_KIND` to `qwen`, so a Qwen server that
was started from another harness's shell reads its own client's session instead
of inheriting the parent's identity, and `CONCORD_REPO_ROOT` to the repository
it was set up in. Presence and dashboard output use the `qwen` agent kind.

## Workflow and messages

Qwen Code exposes the five Concord tools — `start_work`, `inspect_work`,
`update_work`, `transfer_work` and `finish_work`. Check the `repo_root` returned
by the first call before claiming work.

Delivery is busy-only (`pull` + `busy`): messages reach a Qwen Code session only
while a turn runs, and idle wake-up is **not verified**. A message sent while
the session is idle waits in the durable inbox until the agent's next turn — ask
the agent to check its inbox when a turn starts. `concord adapters status`
reports exactly these capabilities, so nothing claims reachability that has not
been verified.

## Status and removal

`concord adapters status` and `concord doctor` report Qwen Code detection and
its registration: `qwen` missing from PATH, a `settings.json` without Concord's
server, a settings file that cannot be read, or an installed registration with
its `pull, busy` capabilities. `concord adapters install` re-runs setup, and
`concord adapters uninstall` removes only Concord's entry while leaving the rest
of the file intact.

## Verification

Setup behaviour is covered by unit tests — empty config, idempotent re-runs,
preservation of other servers and of user fields on Concord's entry, and
malformed-JSON handling — and the adapter's status reporting is covered in
`test/install/qwen-status.test.ts`. Live Qwen Code sessions have not been
exercised for this guide: the busy-only delivery path above is documented from
the harness configuration, not from a live run. Idle wake-up is unverified by
design until a live session proves it.
