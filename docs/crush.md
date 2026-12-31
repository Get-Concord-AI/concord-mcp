# Crush

Concord works with [Crush](https://github.com/charmbracelet/crush) (`crush`),
Charm's terminal coding agent, through its MCP support and its hooks. This
guide covers Crush 1.0 and later.

## Setup

Install Concord and Crush, then run `concord setup` from your repository. When
`crush` 1.0 or newer is on PATH, setup edits Crush's global config,
`~/.config/crush/crush.json` (or `$CRUSH_GLOBAL_CONFIG/crush.json`, or
`$XDG_CONFIG_HOME/crush/crush.json`, as Crush resolves it). It adds:

- a `concord` server under `mcp`, with `"type": "stdio"`,
  `"command": "concord-mcp"` and `CONCORD_AGENT_KIND=crush` in its `env`;
- hooks that run `concord hook crush-<event>` on `SessionStart`, `PostToolUse`,
  `PostToolUseFailure` and `SessionEnd`.

Concord leaves your providers, other servers and other hooks as they are, and
rerunning setup is safe. Crush reads `crush.json` as strict JSON and refuses a
file with comments. Setup skips Crush versions older than 1.0, because Crush
refuses to start when its config names a hook event it doesn't know.

Concord never runs or edits a `crushrc`. A `crushrc` next to `crush.json` takes
precedence on conflicts, including its own `mcp concord` server.

`concord-mcp` and `concord` must be on the PATH Crush runs with. With global
mode enabled, Concord also writes its instructions to
`~/.config/crush/CRUSH.md`, which Crush loads by default.

## Session identity

Crush gives its hooks the session id but not the MCP servers it starts. The
hooks derive the agent id, `crush:` followed by a hash of the session id. Crush
ignores the context SessionStart hooks return, so Concord adds a briefing with
the id and the other agents to the result of the session's **first tool
call**. The agent then passes `agent_id: "crush:<id>"` on `start_work`,
`update_work`, `transfer_work` and `finish_work`. If that first call is a
`start_work` without an id, its error asks for one and the briefing in the
same result gives it. A failed call shows the briefing without using it up,
so if Crush drops that context (a cancelled call), the next successful call
carries it again.

To choose the id yourself, set `CONCORD_AGENT_ID` before you start `crush`.

## Messages

Crush runs hooks only for the top-level agent's tool calls. After each
successful one, the hook drains the agent's inbox into that tool result. A
failed call shows waiting messages too but leaves them queued, because Crush
drops that output when you cancel the call: the next successful call delivers
them. Idle wake-up is **not supported**: Crush runs no hook while it waits for
your next prompt, so a message waits for the agent's next tool call.

SessionStart registers a new session before its first tool call, so peers can
message it early. Crush doesn't fire it when you reopen an earlier session from
its session list; the first tool call registers that session instead.
SessionEnd only fires when Crush exits.

`concord doctor` and `concord adapters status` report Crush as `installed` when
the server and all four hooks are in `crush.json`. `concord adapters uninstall`
removes only Concord's entries.

A PreToolUse edit guard, like Claude Code's opt-in one, is a possible
follow-up.
