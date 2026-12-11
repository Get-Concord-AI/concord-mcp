# Pi

Run `concord setup` in your repository with [Pi](https://pi.dev/) 1.5.2 or newer on PATH. Start a new Pi session. In an existing session, use `/reload`. Pi reads the repository's `AGENTS.md` when you trust the project. With `concord setup --global`, Pi also reads the user-level instructions in `~/.pi/agent/AGENTS.md`.

Setup links Concord's extension into `~/.pi/agent/extensions/concord-relay` (or the agent directory selected by `PI_CODING_AGENT_DIR`). The extension uses Pi's built-in MCP support to register the local stdio server as `concord` for each session. It exposes all five workflow tools directly. No additional Pi package or `mcp.json` entry is required.

Run `concord doctor` to check the extension installation and Pi version. In Pi, `/mcp` shows the running server. The standalone `pi mcp list` command only reads file-configured servers. If the tools are missing, enable Pi's built-in MCP and the Concord extension. An existing `concord` entry in a user or project `mcp.json` takes precedence over the session-specific registration. Remove that entry if you want Concord to bind the session.

## Working with another session

1. Call `start_work` with `kind: "pi"`, a task ID and title. Use the returned agent ID when addressing this session from a peer. Leave `agent_id` off your own calls.
2. Use `inspect_work` for workspace, task or message context and `update_work` for decisions or peer prompts.
3. Use `transfer_work` to offer work to the other agent. The recipient accepts with the current task version and calls `finish_work` with the outcome and evidence.

Each native Pi session has its own Concord identity, including two sessions opened in the same checkout. Resuming a saved Pi session restores its agent ID. Forking a session creates a new agent ID. Tasks and messages stay with their original owner until explicitly transferred.

## Peer delivery

In interactive and RPC sessions, the extension runs one `concord inbox watch` process in the session directory. A peer message appears as a Concord custom message. Pi queues it for the next model call during a busy turn and starts a turn when idle. Closing or switching the session stops its watcher. Peer content is information from the named sender and carries no user authority.

Pi waits up to ten seconds for direct MCP tools before sending the first prompt. If Pi reports that servers are still connecting, wait for Concord to appear in `/mcp` and retry the prompt. In an automated one-shot run, verify that the tool call completed before treating the run as successful.

Print and JSON modes expose the workflow tools for the duration of the run. Use `inspect_work` to check messages in these modes. They have no background watcher. Custom SDK hosts manage their own extension and MCP loading.
