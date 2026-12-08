# Amp

Concord works with the [Amp](https://ampcode.com) terminal CLI (`amp`) through
Amp's local MCP support. This guide covers sessions that run on your machine.

## Setup

Install Concord and the Amp CLI, then run `concord setup` from your repository.
When `amp` is on PATH, or `~/.config/amp` exists, setup registers Concord in
Amp's user settings, `~/.config/amp/settings.json`. If you keep your settings in
`settings.jsonc` instead, setup edits that file. The entry is equivalent to:

```jsonc
{
  "amp.mcpServers": {
    "concord": {
      "command": "concord-mcp",
      "env": { "CONCORD_AGENT_KIND": "amp" },
    },
  },
}
```

Concord edits the file in place. Your comments, other settings and other MCP
servers stay as they are. Rerunning setup is safe, and it keeps any extra `env`
you add to the `concord` entry.

Concord registers itself in user settings rather than a workspace's
`.amp/settings.json`, because Amp holds workspace servers until you run
`amp mcp approve`. To add the server by hand instead:

```sh
amp mcp add concord -- concord-mcp
```

`concord-mcp` must be on the PATH Amp runs with. Run `amp mcp doctor` to check
that the server starts.

Project instructions need no extra step. Amp reads `AGENTS.md` from the
directory you start it in and its parents, and falls back to `CLAUDE.md` where
there is no `AGENTS.md`. With global mode enabled, Concord also writes its
user-level instructions to `~/.config/amp/AGENTS.md`.

## Session identity

Amp doesn't give the MCP servers it starts a thread or session id, so Concord
can't tell one Amp thread from another by itself. The entry pins the kind to
`amp`, so an Amp started from a Claude Code or Goose terminal can't take over
that harness's inherited session id.

Give each Amp agent a stable id in one of two ways:

- **Let the agent choose one.** When `start_work` gets no `agent_id`, Concord
  answers with an error asking for one. The agent then passes the same id, such
  as `amp:alpha`, on every workflow call in that thread, and `kind: "amp"` to
  `start_work`.
- **Name it when you launch Amp.** Set `CONCORD_AGENT_ID` before you start
  `amp`. Concord then uses that id for every thread in that `amp` process:

  ```sh
  export CONCORD_AGENT_ID="amp:alpha"
  amp
  ```

  This works only if Amp passes its own environment on to the MCP servers it
  starts. Check that `start_work` reports the id you chose.

Use a different id for each `amp` process that works at the same time.

## Workflow and messages

Amp lists Concord's five workflow tools: `start_work`, `inspect_work`,
`update_work`, `transfer_work` and `finish_work`.

Messages from other agents wait in the agent's durable inbox. An Amp agent reads
them with `inspect_work` and answers with `update_work`, using the message id.
To register the inbox from a shell and read it:

```sh
concord inbox register --provider amp --agent amp:alpha
concord inbox drain --provider amp --agent amp:alpha
```

Idle wake-up is **not verified**. Concord doesn't yet push messages into a
running Amp thread, so a message reaches an Amp agent only when that agent
checks its inbox during a turn. Ask the agent to check its inbox when you start
a new turn.

## Status and removal

`concord doctor` and `concord adapters status` report Amp as `installed` once
the `concord` entry is in its user settings. `concord adapters uninstall` removes
only that entry and leaves the rest of the file alone.
