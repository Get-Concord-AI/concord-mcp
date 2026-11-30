# Qwen Code

Concord integrates with the `qwen` CLI from Qwen Code through its project MCP
configuration. This is an integration with the coding harness, independent of
which model provider it uses.

## Setup

Install Concord and Qwen Code (v0.26.4 or newer), then run `concord setup` from
your repository. Setup registers the Concord MCP server in the project's
`.qwen/settings.json` — it writes that file whether or not `qwen` is on PATH;
only `concord adapters status` and `concord doctor` use the PATH check, for
detection. The other servers and unrelated keys already in the file are
preserved. Setup is safe to re-run: an entry Concord wrote is refreshed in
place and keeps the extra fields you added to it, while a hand-written `concord`
entry of your own is left untouched.

One caveat: on a first interactive run, accepting the default answer turns
global mode on, and the global registrations do not cover Qwen Code — setup
then leaves repository files alone. In that case run `concord setup
--repo-files` so `.qwen/settings.json` is written.

If `settings.json` is not valid JSON, setup never overwrites it: it prints the
problem and stops at that file, and the steps after it in the same run are
skipped — later client configs, hooks, adapter installation. The files written
before it in the same run stay written. Fix or remove the file, then re-run
setup.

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
was started from another harness's shell does not take the parent's identity,
and `CONCORD_REPO_ROOT` to the repository it was set up in. What it cannot do
is read a Qwen Code session ID, so the server resolves no identity of its own.
Set an explicit one before launching Qwen Code:

```sh
cd /path/to/repository
export CONCORD_AGENT_ID="qwen:$(node -e 'console.log(require("node:crypto").randomUUID())')"
qwen
```

If the MCP process cannot inherit that variable, give the session a unique ID
explicitly with `concord inbox register --provider qwen --agent <unique-id>` and
pass that same `agent_id` on write calls, with `kind: qwen` on `start_work`.

Presence and dashboard output use the `qwen` agent kind.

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
its `pull, busy` capabilities.

`concord adapters install` and `concord adapters uninstall` do not manage this
registration — there is no Qwen branch in those commands. To repair it, run
`concord setup --repo-files`; to remove it, delete the `mcpServers.concord`
entry from `.qwen/settings.json` yourself, leaving the rest of the file in
place.

## Verification

Setup behaviour is covered by unit tests — empty config, idempotent re-runs,
preservation of other servers and of user fields on Concord's entry, and
malformed-JSON handling — and the adapter's status reporting is covered in
`test/install/qwen-status.test.ts`. Live Qwen Code sessions have not been
exercised for this guide: the busy-only delivery path above is documented from
the harness configuration, not from a live run. Idle wake-up is unverified by
design until a live session proves it.
