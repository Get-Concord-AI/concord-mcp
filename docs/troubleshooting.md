# Troubleshooting

Start with `concord doctor` in the repository: it checks the workspace, the
instruction file, the MCP entries and the harness adapters, and it reports which
workflow tools this project's agents have actually used. `concord who` shows the
agents it can see, and `concord status` shows the work.

## `concord setup` says a config file is not valid JSON

Setup edits client configs in place (`.mcp.json`, `.cursor/mcp.json`,
`.claude/settings.json`, `.kiro/…`, `.gemini/…`) and leaves a file it cannot
parse untouched rather than overwriting hand-written config. The message names
the file.

- These files are parsed as plain JSON, not JSONC: comments and trailing commas
  are rejected. Remove them before re-running `concord setup`.
- Check the file with a JSON validator. Back it up, fix the syntax, and re-run
  `concord setup`.
- Some editors on Windows save a UTF-8 byte order mark. The user config and
  `~/.concord/credentials.json` strip one; the client config files listed above
  do not. Re-save the file as UTF-8 without a BOM.

## The agent never appears in `concord who`, or the hooks do not fire

- Restart the client after `concord setup`: MCP clients read their server list
  at start-up.
- Run `concord doctor` and check the harness's adapter line.
  `concord doctor --fix` repairs broken adapter links and links into temporary
  folders. To replace a working link to an older install, run
  `concord adapters install`.
- Hooks are per client. `docs/<client>.md` lists the lifecycle events that
  client exposes and how to wire them. A client without hooks still works
  through the MCP tools, but it will not auto-register on session start.
- Codex scrubs the environment of the processes it starts, so its hooks print
  the agent id for the model to pass as `agent_id` on workflow writes.

## `database is locked`

Concord waits up to five seconds for another writer. Several agents calling
`start_work` at the same instant can still exceed that window; retry the call.

## `concord dashboard` is empty

The dashboard reads the store of the repository it runs in. Run it inside the
repository (or pass `-C <path>` to the top-level command) after `concord setup`.
Outside any repository, Concord records work in the `general` workspace only
when global mode is on (`concord setup --global`); otherwise it keeps that
folder's own `.concord/`. The dashboard shows whichever store applies; an empty
view usually means no agent has registered yet.

## Messages are not delivered, or a receipt stays at one tick

Delivery is a client capability, not a Concord guarantee: some clients wake an
idle session with a prompt, some deliver only on the next prompt, and some need
a hook to drain their inbox. `docs/<client>.md` states what that client
supports.

- `concord messages` shows the receipts for what was sent.
- Read is never inferred from timing — a client can hold a delivered message
  while its agent waits on a permission prompt. A message is marked read only
  when the recipient's own session shows it in the prompt, transcript or a
  completed turn.
- For clients without hooks, drain the inbox by hand:
  `concord inbox drain --agent <id> --provider <client>`.

## Concord Cloud

`concord cloud status` reports the login, whether the machine is linked and
whether the API is usable. `concord cloud login` signs in again;
`concord cloud logout` forgets the saved key. Credentials live in
`~/.concord/credentials.json` with owner-only permissions; if that file is
unreadable to you, sign in again rather than editing it.

## Updating

`concord doctor` reports an available update. With npm, update with
`npm install -g @concord-ai/concord-mcp`. With the standalone install, re-run
the installer; `CONCORD_VERSION` pins a release. The previous version is kept
because MCP servers that are already running may still be loading from it.
