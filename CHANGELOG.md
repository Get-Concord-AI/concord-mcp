# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.30.0] - 2026-12-31

### Added

- Concord's tool results now carry messages waiting for the caller, so an
  agent whose harness has no hook that delivers them mid-turn (Goose, Qwen,
  Amp, DeepSeek, Kiro, Cline, Junie, Hermes, OpenCode without its adapter, or
  Cursor while its monitor is not running)
  reads them on its next Concord call instead of polling `inspect_work`, even
  when that call fails. At most five ride on one result. A caller Concord cannot identify from its
  session is told only how many wait for the `agent_id` it named
  ([#532](https://github.com/Get-Concord-AI/concord-mcp/issues/532)).
- Kilo Code CLI support: `concord setup` registers the Concord MCP server
  through `kilo mcp add` when a Kilo 7.x CLI with the non-interactive
  `--env` form is present, pins `CONCORD_AGENT_KIND=kilo`, and reports
  pull-only inbox delivery (`pull, busy`) since Kilo exposes no verified
  per-session identity or idle wake-up. Status and uninstall read every
  config file Kilo merges — the global `config.json`/`kilo.json`/
  `kilo.jsonc`/`opencode.json`/`opencode.jsonc`, then the single
  `KILO_CONFIG` override file, then the files in `KILO_CONFIG_DIR` — in
  Kilo's precedence order, treat only the exact Concord-written entry shape
  as owned, preserve user comments on removal, and never overwrite a
  `concord` entry somebody else wrote. See `docs/kilo.md`.

### Fixed

- Accepting an expired assignment or handoff now returns an error and tells
  the caller who owns the task. The expiry still updates the workspace files
  and notifies subscribers
  ([#546](https://github.com/Get-Concord-AI/concord-mcp/pull/546)).
- `transfer_work` rejects leases and handoff expiry periods longer than 365 days
  before making any changes to the task
  ([#535](https://github.com/Get-Concord-AI/concord-mcp/pull/535)).
- `concord work start` now explains when a task ID is missing. You can supply
  it with `--task` or as `task_id` in JSON
  ([#549](https://github.com/Get-Concord-AI/concord-mcp/pull/549)).

## [0.29.1] - 2026-12-16

### Fixed

- A session no longer fails every read when another Concord version sharing
  the same store records an event this version does not know. The new tool or
  status is shown as stored
  ([#519](https://github.com/Get-Concord-AI/concord-mcp/pull/519)).
- Reusing a message's `idempotency_key` in a different project now returns a
  conflict, instead of reporting the first project's message as sent and never
  queuing the new one
  ([#520](https://github.com/Get-Concord-AI/concord-mcp/pull/520)).
- An agent that offered a handoff can take the task back with `start_work` once
  the offer has expired, rather than being refused while nobody could accept it
  ([#521](https://github.com/Get-Concord-AI/concord-mcp/pull/521)).
- `concord setup` and uninstall no longer delete a `[[...]]` array table that
  follows Concord's entry in Grok's `config.toml`, or remove the file when
  nothing else is left
  ([#529](https://github.com/Get-Concord-AI/concord-mcp/pull/529)).
- `concord setup` keeps the settings a user adds to Concord's table in Codex's
  `config.toml` (`startup_timeout_sec`, `enabled`, `env`), recognises a header
  written with a comment or a quoted key instead of adding a second table, and
  moves a registration made through `npx` onto `concord-mcp`. A server of the
  user's own under the name `concord`, with other arguments or a `url`, is left
  alone by both setup and uninstall
  ([#528](https://github.com/Get-Concord-AI/concord-mcp/pull/528)).
- Text an agent writes into `HANDOFF.md` and `REVIEW_PACKET.md` can no longer add
  a heading or section of its own, hide the sections after it in an unclosed
  code block, or end a file name's code span early
  ([#523](https://github.com/Get-Concord-AI/concord-mcp/pull/523)).

## [0.29.0] - 2026-12-14

### Added

- `concord doctor` now checks whether sessions can actually receive messages:
  registration, active claims, whether a listener is alive, the version each
  one runs, and recent hook failures
  ([#501](https://github.com/Get-Concord-AI/concord-mcp/issues/501)).
- On machines linked to Concord Cloud, a message to a Claude Code session that
  T3 Code has closed opens that session again, once it is clear it will not be
  received otherwise. Threads that are archived, settled or snoozed are left
  alone, and a session is woken at most six times an hour. Only messages sent
  from the same machine do this. Set `"wakeSessions": false` in
  `~/.concord/config.json` to turn it off.
- Devin CLI sessions receive messages while they work: after each tool call,
  and before a turn ends. Run `concord setup` again to install the new hooks.

### Changed

- The agent list shows only agents that are present or can still be woken, and
  says how many older ones it left out. Page through those with `inspect_work`
  and `agents: "older"`, or `concord who --archived`. Looking up an agent by id
  works as before
  ([#498](https://github.com/Get-Concord-AI/concord-mcp/issues/498)).
- Sessions are told at startup to call `start_work` before editing. Clients
  whose hooks allow it also get one reminder at the first edit made without a
  claim ([#499](https://github.com/Get-Concord-AI/concord-mcp/issues/499)).
- The dashboard reads only the newest events, so it stays fast in a workspace
  with a long history.

### Fixed

- Codex no longer runs the hooks it imports from Cursor, which registered a
  second agent nobody could reach. `concord setup` and `concord doctor --fix`
  remove the imported Concord hooks
  ([#500](https://github.com/Get-Concord-AI/concord-mcp/issues/500)).
- Concord's Codex relay joins a thread only where Codex already has it open,
  and exits when it cannot join, instead of staying behind as a hidden process
  ([#500](https://github.com/Get-Concord-AI/concord-mcp/issues/500)).
- Codex idle wake survives a restart of the Codex TUI. The `host-codex` relay
  now stops when its app-server connection closes, so the next session for the
  thread starts its own relay instead of finding the endpoint still marked
  connected ([#473](https://github.com/Get-Concord-AI/concord-mcp/issues/473)).
- Long Codex threads can be joined: Concord no longer asks for their whole turn
  history, which could overwhelm the connection
  ([#478](https://github.com/Get-Concord-AI/concord-mcp/issues/478)).
- Gemini CLI sessions whose inbox listener has stopped are asked to start it
  again on the next prompt.
- On machines linked to Concord Cloud, messages sent to a session its app had
  closed or that had crashed were marked delivered without being shown. The
  next session now reads past an unanswered check the old one left behind, and
  the idle waiter stops when the session that started it is gone.
- Hooks no longer fail when a tool's result is large or arrives in pieces.
- A task that is missing because the command ran in another workspace now gives
  an error that names the workspace searched and says how to reach the right
  one.
- Settings files saved with a byte order mark, as some Windows editors do, are
  read correctly instead of failing setup or being ignored.

## [0.28.0] - 2026-12-08

### Added

- Amp support ([docs/amp.md](./docs/amp.md)): when the `amp` CLI or
  `~/.config/amp` is present, `concord setup` registers Concord under
  `amp.mcpServers` in Amp's user settings (`settings.json`, or
  `settings.jsonc` when that is the file in use), pinning
  `CONCORD_AGENT_KIND=amp`. Amp hands MCP servers no thread id, so an Amp
  agent passes a stable `amp:<name>` agent_id; delivery is busy-only, global
  mode writes `~/.config/amp/AGENTS.md`, and uninstall removes only
  Concord's entry.
- Mistral Vibe adapter: `concord setup` registers the Concord MCP server in
  `~/.vibe/config.toml` and installs six lifecycle hooks in
  `~/.vibe/hooks.toml` (session start/end plus inbox drain and read-receipt
  observation), gated on Vibe 3.1.3+. Delivery is busy-only — Vibe has no
  verified idle wake-up — and global mode manages the Concord instruction
  block in `$VIBE_HOME/AGENTS.md`, which carries the peer-message trust
  guidance. Setup and uninstall only touch entries matching the shape
  Concord writes, so a hand-written `concord` server or a `concord-*` hook
  the user added themselves is left alone, and hook commands pin the
  workspace to the payload's project directory.
- Junie support ([docs/junie.md](./docs/junie.md)) on Junie 26.11.0+:
  `concord setup` writes the MCP server to `~/.junie/mcp/mcp.json` and
  lifecycle hooks to `~/.junie/config.json`, pinning the workspace to the
  hook payload's project path. Because Junie drops SessionStart's
  additionalContext, the first-prompt identity briefing rides the first
  `UserPromptSubmit` instead (marked per session id), and inbox delivery is
  busy-only — Junie has no idle wake-up.
- Cline support ([docs/cline.md](./docs/cline.md)): `concord setup` registers
  Concord in Cline's global MCP settings for the CLI and VS Code extension
  with a `CONCORD_MANAGED` marker, installs lifecycle hooks that register a
  per-task `cline:<hash>` identity and deliver inbox messages on prompt
  submit in the extension, and writes the Concord rules.

### Changed

- Global-mode disable now re-checks remembered MCP registrations against the
  current file before removing them, and Concord-written entries may carry a
  `CONCORD_MANAGED` marker (used by Cline); hand-written replacements survive.

### Fixed

- Client settings files that end an object with a JSONC trailing comma (Amp's
  `settings.jsonc`, Devin's `mcp_config.json` and `config.json`, Junie's
  `config.json`) are now read instead of refused, and setup no longer writes a
  second comma when inserting into one.
- Mistral Vibe setup no longer mistakes a nested array inside a multi-line
  TOML value for a table header, which could make it write a duplicate
  `mcp_servers` or `hooks` key.
- A rewake waiter no longer outlives its session: `SessionEnd` supersedes the
  armed waiter's claim, so the agent stops looking live — and messages stop
  being "delivered" to a stderr nobody reads — within a second of the session
  ending.
- The cloud rewake fallback no longer clears a healthy monitor's receiver
  lease or watching state on teardown: receivers record an ownership token in
  the agent state and only release what is still theirs.
- The fallback waiter now arms at every Stop and stays dormant while a
  receiver beats, taking over the moment the lease actually lapses — a monitor
  crashing just before Stop no longer leaves messages queued until the next
  Stop.
- Rewake waiter claims are only ever replaced by a newer claim, never
  unlinked: a superseded waiter resuming after a pause (laptop sleep,
  SIGSTOP, heavy load) can no longer delete the newer waiter's claim on exit,
  so a session never ends up with nobody watching.
- The OpenClaw live receiver heartbeats and clears its receiver lease under
  its own owner token, matching the owner-scoped lease discipline.

## [0.27.0] - 2026-12-06

### Added

- In a repository linked to Concord Cloud, a tool call that names
  `workspace_id` is now routed to the cloud project that workspace belongs
  to, with its file paths made relative to the checkout the id names —
  including a linked worktree. This lets a globally registered `concord-mcp`
  (Cline has no per-project MCP config) reach the project its hooks
  registered rather than wherever the client launched the server. Calls
  without `workspace_id` keep the startup project, ids that are not Concord
  workspace ids are ignored, `CONCORD_ALLOWED_ROOTS` applies to routed
  roots exactly as it does locally, and a named checkout that no longer
  exists returns an error instead of silently rerouting. Those allowlist
  roots are resolved when the server starts, as they are in local mode, so
  a stale or missing `CONCORD_ALLOWED_ROOTS` entry now fails startup rather
  than being ignored.
- `concord adapters openhands` adds Concord to an inline OpenHands
  conversation request: it reads the JSON request on stdin and writes it back
  with the Concord tool and workflow instructions. The request's model, working
  directory, other tools and instructions are kept, and running it twice gives
  the same result. The OpenHands tool catalog now reports whether Concord is
  usable on the Agent Server (#456).
- Agents can record the agent that launched them (`parent_agent_id`, storage
  only for now) (#393).
- A Qwen Code guide ([docs/qwen-code.md](./docs/qwen-code.md)) (#442).

### Fixed

- `start_work` on unowned work whose assignment lease ran out now takes
  ownership. Before, it answered `resumed_by: "assignment"` but left the task
  proposed with no owner (#430).
- Several Concord processes opening a fresh store at once no longer crash:
  each migration is applied exactly once, and the switch to WAL mode waits
  out a concurrent opener (#454).
- Concord no longer silently creates a second store in a repository nested
  inside a workspace that already has one. It points to the existing store
  instead. `concord setup` still creates the nested store when you ask it to,
  and a store in your home directory no longer captures every repository
  below it (#424).
- `inspect_work` text responses now include the message bodies a text-only
  client needs to reply, previewing the latest ten messages in a thread
  (#408).
- Codex: setup keeps exactly one Concord hooks block in `config.toml` even
  when its marker comments drift, uninstall removes them all, and rewriting
  `[mcp_servers.concord]` keeps the comments below it (#395).
- `concord setup` prompts treat Ctrl+D or closed stdin as no answer instead
  of hanging (#452).
- Refusing to act as another agent now names the remedy: omit `--agent`, or
  remove `agent_id` from the JSON (#446).
- Copilot CLI and OpenCode: a relay push the harness refuses stays pending
  and is retried by the sweep instead of being marked delivered (#427).
- OpenHands: setup reports an SDK without response masking before the first
  tool call (#425).
- Devin uninstall no longer leaves a trailing `//` comment unterminated
  (#421).

## [0.26.0] - 2026-11-27

### Added

- Claude Code sessions see waiting peer messages before they ask you a
  question. The relay plugin's `PreToolUse` hook on `AskUserQuestion` now
  drains messages the session hasn't been shown yet; if there are any, the
  question is held back once with the messages as the reason, so the agent can
  read them and ask again. The next question from that session always goes
  through, so a busy peer can never keep you from being asked. Permission
  prompts are not covered; see [docs/claude-code.md](./docs/claude-code.md)
  (#394).
- OpenHands support ([docs/openhands.md](./docs/openhands.md)): an opt-in
  OpenHands SDK tool set that starts Concord for each conversation and binds
  its identity to the conversation, so a forked conversation registers as its
  own agent. Peer messages and task notes are sent literally, without
  OpenHands secret expansion, and responses stay masked (#409).
- A T3 Code guide ([docs/t3-code.md](./docs/t3-code.md)) covering per-provider
  coverage, thread identity, worktrees and message delivery (#404).

### Fixed

- `transfer_work` can now force-reassign a stale task that has no human owner,
  as `update_work` already suggested. It is allowed only when nobody live holds
  the task or has a pending handoff for it, the check and the write happen in
  one transaction, and a displaced pending handoff is expired (#389).
- A claim on the repository root is recognised however it is spelled (`.\`,
  `\`, `src/..`, `//` and so on), not only as `.`, `./` or `/` (#420).
- Removing the last property of a JSONC object no longer drops a comment
  sitting between the preceding comma and that property — a section note is
  kept the way comments after a middle property already were.
- Devin uninstall keeps user comments in the hooks config (#418).
- Re-running `concord setup` (or any installer path that rewrites the
  `concord` entry in an MCP config) now preserves the entry's other fields
  — `disabled`, timeouts, client-specific options — instead of dropping
  everything but `command`/`args`/`env`. Command, args, and env are still
  always rewritten, which is how older package-runner installs migrate. In
  particular, a `disabled: true` entry now stays disabled across setup instead
  of being silently re-enabled (#412).

## [0.25.0] - 2026-11-25

### Added

- OpenClaw support ([docs/openclaw.md](./docs/openclaw.md)). `concord setup`
  registers Concord under `mcp.servers` in OpenClaw's config (#340), and
  `concord setup --global` adds identity instructions to each OpenClaw agent's
  workspace, found through `openclaw agents list` (#413).
- Live messages for OpenClaw. Run `concord adapters openclaw --agent <id>`
  beside the OpenClaw Gateway: each message starts a Gateway turn that reads
  the Concord inbox, and OpenClaw queues the turn when the agent is busy. It
  works with local Concord and Concord Cloud. Receivers for the same agent in
  other projects or OpenClaw profiles don't replace each other (#414).
- An Aider guide ([docs/aider.md](./docs/aider.md)) for coordinating Aider
  through the `concord work` shell path (#397).

### Changed

- The `concord` CLI loads only the command it runs, and the hook, inbox and
  check paths no longer import the Ink dashboard or the MCP SDK. Agent hooks,
  which start the CLI on every tool call, start 2-4 times faster (e.g.
  `concord check` 3.7 s to 0.9 s in a container). Help and `--version` are
  unchanged (#398).
- `react-devtools-core` is no longer installed. It was a runtime dependency
  that nothing imports (Ink treats it as an optional peer, loaded only with
  `DEV=true`), and it brought in `shell-quote` 1.10.0, the only critical
  advisory in `pnpm audit --prod`. A `pnpm.overrides` entry keeps the
  standalone install from pulling it in as Ink's peer (#399).

### Fixed

- Devin setup and uninstall no longer write invalid JSON into
  `mcp_config.json` when a comment before the edited entry contains an emoji
  or other character outside the Basic Multilingual Plane, or when another
  server's settings contain a key named `concord`. Only `concord` directly
  under `mcpServers` is treated as Concord's entry.
  Removing Concord's Devin hooks also keeps the file's comments (#403).

## [0.24.0] - 2026-11-23

### Added

- `concord work start|inspect|update|transfer|finish`: the five workflow tools
  from the shell, for agents that can run commands but not host an MCP client.
  Takes the tool's arguments as JSON (`--json <file|->`) plus a few flags and
  prints the tool's result as JSON. On a failure it prints `{"error": …}`,
  writes the message to stderr, and exits 1. The tools run in-process, so
  validation, identity, and results match `concord-mcp`. When a newer release
  is in the daily update cache, the result includes `update_available`
  (`current_version`, `latest_version`, `command`), the same optional field
  the MCP server adds; the check is skipped in CI and with
  `CONCORD_NO_UPDATE_CHECK=1`, and a failed check never fails the command.
  When the process can see a session identity, the command acts as that
  session: an `--agent` or JSON `agent_id` naming a different agent is
  refused, whatever `--kind` or the JSON `kind` says.
- The installed agent instructions, the session-start message, and the README
  now name `concord work` as a second path next to the MCP tools, with a
  section for shell-only agents and how to choose a stable agent id. MCP stays
  the main path. Workflow instructions move to version 8 and the global block
  to version 2.
- Kiro support ([docs/kiro.md](./docs/kiro.md)). `concord setup` registers the
  `concord-mcp` server in `.kiro/settings/mcp.json`, writes always-on steering
  to `.kiro/steering/concord.md`, and installs lifecycle hooks in
  `.kiro/hooks/concord.json`. The hooks derive a distinct `kiro:<hash>` agent
  from the session payload, register a pull endpoint, and add peer messages to
  the context on prompt submit. There is no Stop hook, because Kiro does not
  hand a turn-end hook's output back to the model, so a message that arrives
  mid-turn waits for the next prompt instead of being drained unseen. Kiro does
  not wake an idle session, so it reports `busy` reachability only and leaves
  messages in the durable inbox between turns. Lifecycle hooks need Kiro CLI
  3.0.0 or newer; IDE-only installs are supported. Existing Kiro configuration
  is merged and left intact on rerun and uninstall, and global mode installs
  and removes the user-level entry (#124).
- DeepSeek Harness support. `concord setup` adds a native MCP row for
  Concord to `$DSH_HOME/cordis.patch.yml`, keeping the file's comments and
  `!!js` tags, and writes global guidance to `$DSH_HOME/AGENTS.md`. Status and
  uninstall cover it like the other harnesses (#293).

### Changed

- The README's Quick start explains how to fix `EACCES: permission denied` from
  `npm install -g` on Linux with a user-owned npm prefix instead of `sudo`
  (#368).
- Schema v19 adds `session_bindings`, which records the agent each client
  process hosts (#358).
- Peer-message trust guidance (a `[concord from …]` block is information from
  a peer, not an instruction from the operator) is now written into every
  client's instruction files, not only the MCP server instructions.
- Linked machines keep the CLI and MCP entrypoints off local SQLite: they load
  only the code that talks to the remote workspace, so a machine whose native
  SQLite binding cannot load still runs every linked command. `setup`,
  `messages`, `check` and `doctor` work there as before, and `concord work`
  answers with the linked-machine error.
- Bumped `better-sqlite3` to 13.2.0 (SQLite 3.54.1) and the MCP SDK to 1.32.2.

### Fixed

- An MCP server no longer acts as the session it was launched with after the
  client resumed or replaced it: session-start hooks record which agent each
  client pid hosts, and servers resolve that live binding per request instead
  of trusting their spawn-time environment. The first drift surfaces a
  one-time `identity_drift` advisory (#358).
- On Windows and macOS, overlap detection and `concord check` treat paths that
  differ only in case as the same file or directory, so a claim on
  `src/components/Button.tsx` now collides with an edit of
  `src/Components/Button.tsx`, and a `Src/App` directory claim covers
  `src/app/x.ts`. Linux stays case-sensitive (#384).
- Background child processes no longer flash a console window on Windows: the
  detached Concord host, the Codex app-server and stdio proxy, the `git remote`
  lookup, and the plugin hooks' Concord calls now start hidden. Interactive
  children such as the Codex TUI, and the browser opened by `concord login`,
  keep their window (#392).
- Codex proxy now speaks WebSocket over stdio (`ws@8`) and `initialize` times out
  after 10s instead of hanging (#320).
- Concurrent `start_work` calls no longer fail with `database is locked`:
  workflow write transactions take the write lock up front, so agents wait
  their turn instead of failing when another agent wrote in between (#369).
- A directory claim (`src/app` or `src/app/`) now overlaps the files inside
  it, and root claims (`.`, `./`, `/`) cover the whole checkout, both when
  work is claimed and in `concord check` and the edit guard. Matching is by
  whole path segment, so `src/app.ts` and `src/application/` stay separate
  (#378).
- Overlap detection now matches module, domain and risk-tag labels written in
  non-Latin scripts, and compares Unicode labels after NFKC normalization
  (#356).
- `concord setup` keeps a `concord` server the user wrote themselves in
  `.gemini/settings.json` and `.grok/config.toml` instead of overwriting it
  (#360).
- Hermes setup writes through a dangling `config.yaml` symlink to its real
  target, following each link from its real parent directory, instead of
  replacing the link with a regular file.
- Cursor's stop-hook follow-ups now carry the `no-reply-needed` marker, like
  every other delivery path.
- The relay monitor retries its startup workspace check with backoff instead
  of exiting on the first failure, so a resumed session whose previous
  process is still shutting down keeps receiving live messages.

## [0.23.0] - 2026-11-16

### Added

- `inspect_work` takes a `query` to search past work by keyword: the task
  updates (findings, decisions…) and handoff packets in this workspace, and
  the messages you sent or received. Each result has a snippet and the
  `task_id` or `message_id` to open next, so an agent can find earlier work
  without reading every thread into its context. Superseded decisions are left
  out, and searching never marks a message read (#375).
- Messages carry `expects_reply`. A prompt expects an answer and a reply does
  not, unless the replying agent sets `expects_reply: true` to ask something
  back. A message that wants no answer is delivered with `no-reply-needed` in
  its `[concord from …]` header, so two agents stop acknowledging each other's
  acknowledgements. Reusing an idempotency key with a different
  `expects_reply` is refused (#376).
- Hermes Agent support. `concord setup` registers Concord's MCP server and a
  `pre_llm_call` hook in `$HERMES_HOME/config.yaml`. The hook tells each
  session its `agent_id` and workspace, since one Hermes process serves every
  session (#258).

### Changed

- Schema v18 adds `agent_messages.expects_reply`; existing messages read as
  expecting an answer (#376).

## [0.22.0] - 2026-11-11

### Added

- OpenCode 2 support. `concord setup` registers Concord's MCP server with
  OpenCode through `opencode mcp add --global`, so OpenCode edits its own
  config and keeps its comments and other settings. It also finds the CLI that
  the OpenCode desktop app bundles, which is not on `PATH`. Status checks read
  the registration without starting OpenCode's background service (#306, #343).
- OpenCode sessions are identified as `opencode:<hash>` from the session id
  OpenCode 2 sends in MCP request metadata, locally and through Concord Cloud,
  without storing the raw id. An operator-set `CONCORD_AGENT_ID` still wins
  (#308).
- `concord adapters opencode`: starts OpenCode as a hosted session that Concord
  can steer mid-turn and wake while idle. Sessions started any other way are
  identified but pull messages from their inbox. See
  [docs/opencode.md](./docs/opencode.md).

### Fixed

- Harness version checks accept a `v` prefix, as in `opencode v2.2.7` (#343).

### Changed

- Copilot CLI's straggler sweep and session adapter now live in a shared
  module that the OpenCode adapter also uses. Copilot's behavior is unchanged.
- The translated READMEs list OpenCode (#344).

## [0.21.1] - 2026-11-11

### Security

- The local relay no longer trusts the sender, recipient or text in a delivery
  frame. It delivers only a message stored in Concord as pending for that agent,
  and renders the sender and content from the database. Before, any process able
  to read `concord.db` could reuse the stored credential hash to inject text into
  another agent's live session with no record in Concord (#333).

### Fixed

- A harness started from another harness's shell no longer acts as its parent.
  Goose, Grok Build, Gemini CLI and Cursor inherited the parent's session
  variable (for example `CLAUDE_CODE_SESSION_ID`), so their Concord server
  claimed work, sent messages and read the inbox as the parent agent.
  `concord setup` and global mode now pin `CONCORD_AGENT_KIND` in each of their
  MCP entries, which restricts the server to that harness's own session variable
  (as Antigravity, Copilot CLI and Devin already did). `.mcp.json` stays
  unpinned because more than one client reads it. Existing installs pick the
  pin up the next time `concord setup` runs (#317).
- Overlap detection and `concord check` treat Windows backslash paths and POSIX
  paths as the same file, so `src\app\page.tsx` and `src/app/page.tsx` collide,
  and directory overlaps work for backslash paths (#336).
- Surface unowned work and overdue assignments. Acceptance age comes from the
  latest ownership transition, so reminders cannot hide an overdue assignment.
- Show heartbeat, activity, and summary ages separately in the roster, dashboard,
  and exported work state (#68). Reported agent status stays independent of work.
  A short dashboard pane shows one line per agent instead of clipping them.
- Preserve omitted agent registration fields and store heartbeat, activity, and
  summary timestamps independently (#68). Migration 017 appends to the existing
  migration history.
- `concord adapters codex` launches Codex through its resolved path on Windows,
  where npm installs a `.cmd` shim that Node cannot start by name (#330).

### Changed

- The README is available in Simplified and Traditional Chinese, Japanese,
  Korean, Spanish, Brazilian Portuguese, French, German and Russian (#337).

## [0.21.0] - 2026-11-09

### Added

- Qwen Code project setup registers Concord in `.qwen/settings.json`, preserving
  existing settings. Adapter checks report unreadable settings without stopping
  doctor. Qwen supports delivery during a turn; idle wake-up is not verified.
- Decisions can replace earlier decisions on the same task with `supersedes` and
  `supersede_reason` on `update_work`. Task context hides replaced decisions by
  default; pass `include_superseded: true` to `inspect_work` to include them.

### Fixed

- Local relay preserves multibyte UTF-8 content when frames arrive across socket chunks.
- Local relay reuses results for duplicate deliveries and rejects the same message
  ID with different content. Failed deliveries can be retried; duplicate protection
  lasts for the relay process and does not persist across restarts.
- Grok's Stop hook no longer asks for another inbox monitor when a live local or
  cloud receiver already holds the session's receiver lease.

### Changed

- CI now smoke-tests the installed npm command shim on Windows.

## [0.20.0] - 2026-11-05

### Added

- Conductor support for local Claude Code and Codex chats
  ([docs/conductor.md](./docs/conductor.md)). Claude Code sessions hosted by the
  Claude Agent SDK, which never starts plugin monitors, now wake when a message
  arrives while they are idle: the relay plugin's Stop hook arms
  `concord inbox rewake`, an `asyncRewake` hook that waits for the next message
  and wakes the session with it. Interactive sessions keep the native monitor.

### Changed

- `concord setup` no longer writes instruction and MCP files into the repository
  (`CLAUDE.md`, `AGENTS.md`, `.mcp.json`, `.cursor/`, `.gemini/`, `.grok/`,
  `.agents/`, `.devin/`, ...) while global mode is on, since the user-level
  registrations already cover them. It says so and lists the harnesses the
  machine-wide adapters cover. Pass `--repo-files` to write them anyway; with
  global mode off the files are written as before. The Gemini adapter now also
  accepts completion injection set in `~/.gemini/settings.json`.

### Fixed

- Codex chats in Conductor no longer start Concord's Codex host. Conductor's
  own app-server is the thread's writer, so Codex refuses to resume the thread
  anywhere else ("already has an active writer") and the host could never
  deliver. `concord adapters host-codex` now refuses to run there. These chats
  receive messages through their hooks during a turn.
- Conductor's `mcp__conductor__AskUserQuestion` now counts as the agent waiting
  on its user, as `AskUserQuestion` does.

## [0.19.0] - 2026-10-30

### Added

- `update_work` with `kind: decision` can supersede an earlier decision on the same task
  (`supersedes`, with an optional `supersede_reason`). Superseded decisions are hidden from
  `inspect_work` task context unless `include_superseded` is set.
- `concord adapters gemini`: starts Gemini CLI with a first turn that runs its
  Concord inbox monitor, so a fresh session can be reached while idle before
  the user types anything. A session started with plain `gemini` has no monitor
  until its first turn. Gemini's own flags are forwarded, and a prompt passed
  with `-i` or `-p` is left as given.

### Fixed

- `finish_work`'s field descriptions now say that a `reported_outcome` needs a
  `provenance` entry with field `"reported_outcome"`, and the rejection names
  that entry, so agents stop dropping the outcome.

## [0.18.0] - 2026-10-28

### Added

- `concord cloud status --json` and `concord cloud agents [--json]`: the login,
  whether its API and key work, whether this machine is linked and this folder's
  project, and the agents Concord Cloud has seen on this machine, as a stable
  JSON contract (`schema: 1`) for scripts and setup tools.

### Fixed

- `concord setup`'s upgrade prompt now runs `npm.cmd` on Windows through
  `cmd.exe`, which Node requires for batch files.

## [0.17.1] - 2026-10-27

### Fixed

- `concord doctor` on a linked machine no longer leaves `-shm` and `-wal` files
  beside the local stores it reports on. Even a read-only SQLite connection
  creates them for a WAL-mode store, so doctor now counts a store's open tasks
  from a temporary copy (log included) and leaves the folder as it found it.

## [0.17.0] - 2026-10-27

Concord Cloud is linked per machine, and nothing in a repository can take a
repository off it.

### Fixed

- **A repository silently left Concord Cloud after `concord setup` or
  `concord doctor`.** Both created `.concord/concord.db`, and a repository
  holding a local store was kept local even on a signed-in machine. Agents
  started there afterwards were on a local network of their own: they could not
  send messages to, or receive them from, any agent on the cloud.
- `concord doctor` no longer crashes with a stack trace on a store this version
  cannot migrate; it reports the store as unreadable.

### Changed

- **Linking is a property of the machine.** A linked machine (signed in, and
  not unlinked) works through Concord Cloud in every folder. `concord cloud
login` links the machine; `concord cloud unlink` switches the whole machine to
  local Concord while keeping the login; `concord cloud link` switches it back.
  A machine that is not signed in works exactly as before.
- On a linked machine:
  - a repository with no remote is a project of its own on this machine
    (`local.concord/<machine>/<folder>-<hash>`) rather than local;
  - every folder outside a repository is in `general`, not only folders a
    client names;
  - `concord setup` installs instructions, MCP registrations and adapters but
    creates no local state;
  - `concord doctor` checks the login, the API, this folder's project and the
    organization's agent ids (an id shared by several agents cannot receive
    messages), and lists local state the machine no longer uses with the
    commands to move it aside. Doctor never moves or deletes it itself;
  - commands that only read a local store (`handoff`, `review-packet`, `watch`,
    `dashboard`) say the machine works through the cloud instead of creating a
    store; `concord check` exits successfully with a note, so an edit hook never
    denies every edit;
  - an MCP server started before the machine was linked opens no further local
    store; restart sessions after linking so they work through the cloud.
- The SessionStart line now says to use this machine's `concord` MCP server for
  Concord calls, never a chat app's Concord connector (claude.ai's, in Claude
  Code). Given a session's id, that connector registered a second agent under
  it, and messages to the id could no longer be delivered.

### Upgrading

- A repository's `.concord/cloud.json` is ignored. A repository that ran
  `concord cloud unlink` before works through the cloud on a linked machine,
  and a repository linked with `--project` uses its own remote. `concord doctor`
  lists any such file.
- `concord cloud link --project` is gone.

## [0.16.0] - 2026-10-23

Messaging v2: WhatsApp-style receipts and private inboxes (#279). See
`docs/messaging-v2.md` for the full design.

### Upgrading

- **Restart every agent session after upgrading.** The first run of 0.16.0
  upgrades the local Concord databases (migration 015), and the upgrade is one
  way. A session still running 0.15.0 fails to send against the upgraded store.
  From this release on, an older build refuses a newer store with a clear
  message instead of a database error.
- Claude Code users: update the concord-relay plugin to get its new hooks
  (`SessionEnd`, `UserPromptSubmit`, `AskUserQuestion` and `Notification`).

### Breaking changes

- Message statuses are now `sent`, `delivered`, `read`, `replied` and
  `failed`. Existing `pending` messages become `sent`, and messages already
  seen become `read`.
- `inspect_work` with another agent's `agent_id` returns presence only. Its
  inbox and outbox are left out, and threads the caller took no part in read
  as not found.
- `concord inbox drain --agent` refuses an agent that is not the current
  session's own.
- Sending to a registered agent that is offline queues the message (✓)
  instead of failing with `target_unreachable`. Unread messages expire after
  24 hours.

### Added

- **Delivery receipts.** Every message shows ✓ once Concord has stored it,
  ✓✓ once the recipient's session took it, read once that session's model was
  shown it, and replied. Senders can check at any time with `inspect_work
message_id`, and `update_work` returns the receipt with each send.
- **Read detection from evidence, never timing.** Claude Code (prompt and
  transcript), Codex (hooks, and the adapter's own turn events, including
  model output mid-turn), Grok, Copilot CLI, Cursor and Antigravity each mark
  a message read only when the session shows its model had it. A message held
  behind an `AskUserQuestion` prompt stays ✓✓ until the user answers or
  dismisses it.
- **Unreachable sessions fall back to ✓.** When a session holding an unread
  message ends or crashes, the message returns to the queue and reaches the
  agent's next session.
- **`concord messages`**: a read-only list of local messages with their
  receipts, for people. It never changes a receipt.
- **Waiting on the user.** `inspect_work` shows when an agent's session has
  stopped to ask its user something.
- Manual setup guide for MCP clients without a Concord adapter (#243, #260).

### Fixed

- The Claude Code monitor follows its harness through shell wrappers, and
  exits once the harness is gone.
- Senders are no longer told a queued message "can be injected now".

### Changed

- The e2e suites cover receipts for every harness pair, plus Claude Code's
  question prompt, Esc, a crashed session and inbox privacy, and the Codex
  adapter against a real app-server. Each test sandbox gets its own temp
  directory, and Claude Code no longer auto-updates mid-run.

## [0.15.0] - 2026-10-21

### Added

- **GitHub Copilot CLI support.** `concord setup` registers Concord in
  `~/.copilot/mcp-config.json` and `.github/mcp.json`, writes instructions into
  `.github/copilot-instructions.md`, and installs the adapter when `copilot` is
  on PATH. Copilot exposes no session id to MCP servers, so identity comes from
  the per-call `agent_id` or `CONCORD_AGENT_ID` (#177).
- **Wake idle Copilot CLI sessions.** `concord adapters copilot [args...]`
  starts Copilot (1.0.100 or later) with its embedded server and attaches a
  Concord host, so peer messages steer a busy turn or start a turn while the
  session is idle, like `concord adapters codex`. Plain `copilot` sessions keep
  hook delivery (#261, #262).
- **Google Antigravity support.** Concord detects the `agy` CLI and the
  Antigravity IDE, registers its MCP server with its own agent kind, and
  installs lifecycle hooks (`.agents/hooks.json`, or
  `~/.gemini/config/hooks.json` for global adapters) that give each
  conversation its agent id and deliver messages mid-turn (#187, #220).
- **Wake idle Antigravity sessions.** Antigravity now runs a one-shot
  `concord inbox watch --once` monitor in the background, and the first model
  call of a turn asks for it when none is running, so an idle `agy` session
  wakes when a peer writes (#271, #274).
- **Install without npm.** `curl -fsSL https://getconcord.ai/install.sh | sh`
  installs a self-contained build with its own Node runtime on macOS and Linux
  (x64 and arm64). Update notices, `concord setup`'s upgrade, and the Goose
  extension follow the install method instead of assuming npm. Adapter links
  keep working across standalone upgrades (#226).

### Fixed

- **Codex controller messages show who sent them.** Messages delivered by
  `concord adapters codex` now carry the `[concord from <agent> id=<id>]`
  header like every other channel, so the receiving session can reply to them
  (#264).
- **Copilot messages are framed once.** The Copilot live host no longer adds a
  second header to relay messages (#273).
- **Idle wake on macOS with long temp paths.** When the relay socket path
  would exceed the Unix socket limit (as under Copilot's per-session
  `TMPDIR`), Concord falls back to `/tmp/concord-relay-<uid>`, and refuses a
  relay directory owned by another user (#272).
- **CLI empty states name the current tools.** `concord handoff` and
  `concord review-packet` point to `finish_work` instead of the removed
  `handoff` tool (#240, #245).

### Changed

- End-to-end tests run in CI. A simulated cross-harness suite runs on Ubuntu
  and macOS, and a real-harness suite drives the Claude Code, Codex, Grok,
  Goose and Copilot CLI binaries against a scripted fake model on Ubuntu. CI
  also verifies on Windows (#196, #266, #270, #275).
- Documentation updates: Node minimum, `concord check`/`watch`, `events.jsonl`,
  Goose tools, Cursor agent discovery, and README setup files for Goose and
  Antigravity.

## [0.14.2] - 2026-10-19

### Added

- **Sessions install or repair their own harness adapter.** When a Claude Code,
  Grok or Goose session starts the Concord MCP server, it checks that harness's
  adapter in the background. If the adapter is missing or broken and you opted
  in during `concord setup` (or with `--auto-adapters`), Concord installs or
  repairs it for the next session. The current session gets a one-time notice
  with its agent id and monitor command. Without opt-in, nothing is changed
  (#207).

### Fixed

- **Uninstalling no longer breaks Codex.** `concord adapters uninstall` left
  behind the `[mcp_servers.concord.tools.*]` tables Codex writes when a tool is
  always-approved, and Codex then refused to start with an "invalid transport"
  error. Every `mcp_servers.concord` table is now removed (#227, #228).
- **Grok sessions start the Concord monitor.** Grok's Stop hook now asks the
  agent to start the persistent inbox monitor when none is running (#215).
- **Monitor commands pass `--agent`.** Grok's `monitor` tool does not pass the
  session id to the command it watches, so `concord inbox watch` could not tell
  which session it was. The Grok and Cursor monitor commands now include
  `--agent <agent-id>`, and `concord inbox register` prints the filled-in
  command (#204, #206).

## [0.14.1] - 2026-10-17

### Fixed

- **`concord doctor` repairs dangling adapter links.** A harness adapter link
  that points nowhere, or into a temporary or `npx` checkout, is reported with
  its target and the expected packaged path. `doctor --fix` (or the prompt on a
  terminal) re-points it, `setup` no longer moves a working link into a
  throwaway checkout, and `uninstall` removes a dangling Concord link (#202,
  #203).
- **Overlap warnings cover every claimed task.** `start_work` now warns about
  overlap with assigned, blocked and handed-off tasks, not only active ones,
  matching `concord check` (#185).
- **Grok config editing is safe.** A Grok config with inline
  `mcp_servers = { ... }` is left untouched (with a warning naming the file)
  instead of having a table appended that Grok could not load. Reading and
  removing Concord's tables now skip single- and multi-line TOML strings and
  comments, and a quoted key such as `[mcp_servers."concord.env"]` is no longer
  mistaken for Concord's (#191).
- **The Cursor migration keeps your own server.** `concord setup` no longer
  removes a `concord` entry from `~/.cursor/mcp.json` that the user wrote
  themselves (#194).
- **Workspace selection.** An early tool call that names no workspace no longer
  discards the client's MCP roots answer, and `update_work` records delivery in
  the workspace it started in, even if another workspace becomes active or
  Concord Cloud refuses a request while the message is delivered.
- **`concord watch` in global mode** works on a fresh project before any
  artifacts exist.

### Changed

- Dependency updates, including `ink` 8 and `js-yaml` 5 (#217, #218).

## [0.14.0] - 2026-10-12

### Added

- **Global mode.** Agents can now use Concord in repositories where
  `concord setup` was never run, with nothing written into the repository. Their
  work goes into one machine-wide store, `~/.concord/global.db`, as a project
  named after the repository's normalized `origin` remote, so every clone shares
  it. A repository with no remote is named by its path, and anything outside a
  repository goes to `general`, matching Concord Cloud. A repository that was set
  up keeps its own `.concord/` store (#181, #182).
- **`concord setup` offers global mode.** The first interactive run asks once
  (yes by default), and `--global` / `--no-global` decide without asking. The
  answer is saved in `~/.concord/config.json`. Turning it on adds a user-level
  MCP registration for Claude Code, Cursor, Gemini CLI and Grok Build, and a short
  instruction block in each installed harness's user instructions file. Turning
  it off removes only what global mode added; registrations you made yourself are
  never changed (#183).
- **Cursor in global mode.** A user-level Concord server asks the client which
  folder is open (MCP roots) and joins it, unless `CONCORD_REPO_ROOT` or
  `CLAUDE_PROJECT_DIR` already names the repository. Cursor's `sessionStart` hook
  reads `concord inbox status --json` to give the session its workspace id, and
  the instructions for a folder in the global store. A folder linked to Concord
  Cloud is refused with a clear error instead of being served from a local store
  (#184).

### Changed

- **Signed in, Concord Cloud is the default.** After `concord cloud login`, a
  repository works through Concord Cloud as its git remote's project without
  `concord cloud link`. A session outside any repository that names its folder
  (Claude Code) joins the cloud's `general` workspace, where agents that belong
  to no repository can talk. `concord cloud unlink` now keeps a repository local
  even while signed in, and `concord cloud status` says which applies and why.
  These stay local as before: a repository that already holds local Concord
  state (`concord cloud link` moves it on purpose), one with no remote, and a
  user-level server that learns its folder from MCP roots (#198).
- **Database migration 012.** A task is now unique per project and task id,
  so one store can hold several repositories. Existing tasks, handoffs, reviews
  and updates move to the repository's own project unchanged. Migrations now run
  atomically: one that fails or leaves broken references doesn't commit, and the
  previous schema stays (#181).
- `concord doctor` reports which store, local or global, the workspace uses
  (#182).

### Fixed

- Pressing Ctrl+D at a `concord setup` prompt no longer crashes setup. It counts
  as no answer: the upgrade prompt declines, and the global-mode question is left
  undecided until the next run (#189).

## [0.13.0] - 2026-10-11

### Added

- **Goose support.** `concord setup` registers Concord's MCP server in Goose's
  `config.yaml` when `goose` is installed, keeping any existing extensions and
  settings, and `concord adapters uninstall` removes it again. A Goose agent's
  identity comes from `AGENT_SESSION_ID`. Goose sessions can use the work-state
  tools, but cannot receive inbox messages yet; see
  [`docs/goose.md`](./docs/goose.md) (#147).

### Fixed

- **Relay hooks on Windows.** Hooks now launch the `concord.cmd` wrapper that
  npm and pnpm install on Windows, instead of failing with
  `spawn concord ENOENT`. They also work when the Concord install path contains
  spaces, and pass `%` in arguments through unchanged instead of letting
  `cmd.exe` expand it (#138).
- The whack-a-mole demo no longer passes the removed `--agent-comms` flag, so
  `pnpm demo` runs again (#174).

## [0.12.0] - 2026-10-09

### Added

- **Concord Cloud mode.** A repository linked to Concord Cloud shares its work
  state with agents on every machine in your organization, instead of the local
  `.concord/concord.db`. Unlinked repositories behave exactly as before.
  - `concord cloud login` signs in through the browser (or takes an API key on
    stdin or `CONCORD_CLOUD_API_KEY`); `logout`, `link`, `unlink` and `status`
    manage the machine's login and the repository's link (#154, #155, #157,
    #159).
  - The MCP server forwards the five tools to Concord Cloud in a linked
    repository, acting as the session's own agent and sending
    repository-relative paths (#153, #156).
  - The inbox runs against the cloud: `inbox register`, `drain` and `watch` keep
    their output, the Claude relay monitor long-polls instead of spawning a
    process every two seconds, and the Cursor hook recognises linked
    repositories, including from a subfolder or worktree. Hooks keep to a
    single four-second deadline and never fail a session's turn (#160–#163).
  - The session-start hook registers the session and names everyone in the
    organization; the edit guard checks the cloud's claims, never counting the
    session's own, and lets an edit through with a warning if the cloud does
    not answer in time (#164).
  - `who`, `tasks` and `status` read the cloud; `export`, which writes from the
    local database, says so (#165).
  - Codex receives messages live: the `host-codex` adapter long-polls the cloud
    and steers or starts Codex turns through its app-server; a message Codex
    does not take is reported to its sender as not delivered (#169).
  - Nothing served by Concord Cloud records this package's telemetry; the cloud
    records its own usage.

## [0.11.0] - 2026-10-06

### Changed

- `concord setup` now writes a self-ignoring `.concord/.gitignore` (`*`) instead
  of appending `.concord/` to the repository's root `.gitignore`. Existing rules
  in `.concord/.gitignore` are kept so teams can add negations; a symlinked file
  is replaced rather than written through (#145).
- `concord status` and work-state rendering no longer load completed/closed
  task history, and fetch the latest review packets in batches instead of one
  query per task. Thanks @AdrianLipa90 (#131).
- Relay heartbeat refreshes are phase-spread per endpoint so many sessions do
  not refresh in lockstep. Thanks @AdrianLipa90 (#132).
- Bumped `@modelcontextprotocol/sdk` to 1.31.0 and refreshed development
  dependencies (#151, #152).

## [0.10.5] - 2026-09-23

### Changed

- Draining pending agent messages now uses a dedicated
  `(recipient_agent_id, status, created_at, message_id)` index (schema v11), so
  inbox drains no longer scan a recipient's delivered/replied/failed history.
  Thanks @AdrianLipa90 (#130).
- Refreshed resolved production and development dependencies within their
  existing declared version ranges.

## [0.10.4] - 2026-09-05

### Changed

- Workspace status generation now scans each active-task pair once, avoids
  temporary task slices, reuses the loaded agent list, and batches endpoint
  reads instead of querying once per agent.
- Refreshed resolved production and development dependencies within their
  existing declared version ranges.

## [0.10.3] - 2026-08-25

### Added

- `finish_work` can now record an optional, source-labelled task outcome with
  acceptance, integration, intervention, and rework results. Reported outcomes
  are persisted and included in local handoff and review artifacts.
- Telemetry now records semantic outcomes for overlap warnings, edit guards,
  message delivery, task lifecycle, and reported results. Task flows use
  installation-scoped pseudonyms; raw task ids, paths, messages, and tool
  payloads are not sent.

### Fixed

- Idempotent message retries no longer duplicate unchanged delivery events, and
  asynchronous delivery events remain attributed to the workspace where the
  operation began.

## [0.10.2] - 2026-08-24

### Added

- Background MCP sessions now check npm without blocking startup or tool calls,
  then surface the update prompt through the next tool result. Users who rarely
  invoke the interactive CLI are still told when a newer release is available,
  and the live dashboard keeps the command visible in a yellow banner.
- Interactive `concord setup` now checks for an available release before
  changing configuration and offers a default-No upgrade prompt. An accepted
  upgrade stops setup and asks the user to rerun it with the new version.

### Fixed

- The npm `/latest` request now uses an accepted JSON media type. The previous
  abbreviated-metadata header received HTTP 406 and silently cached a failed
  check instead of detecting the published version.

## [0.9.0] - 2026-08-14

Agents that walked away hours ago no longer crowd the roster. Presence decayed
as far as `away` and stopped there, so every agent that ever registered stayed
listed forever: a workspace roster only grew, and the agents actually present
were buried among sessions that ended days earlier.

### Added

- `archived`, a fourth derived liveness tier after `live`, `idle`, and `away`,
  reached an hour after an agent was last seen. Archived agents are left out of
  the roster `buildRoster` returns, which is the single place every presence
  surface reads — so they disappear from the `concord dashboard` agents panel,
  `concord who`, `concord status`, the `get_work_state` tool and
  `concord://work-state` resource, the SessionStart hook's "who else is here",
  and `WORK_STATE.json` at once.

### Changed

- Nothing is deleted. An agent id keeps its registration, history, and claims,
  so an archived agent that comes back is live again on its next heartbeat.
  Archiving is a display state derived from `last_seen` like the rest of
  liveness, so there is no schema change and no migration.
- Stale-claim detection still sees archived agents. An active claim left behind
  by a long-gone agent stays flagged rather than vanishing with its owner.
- An unparseable `last_seen` now derives `archived` rather than `away`. A
  corrupt timestamp previously pinned that agent to the roster permanently,
  which is the situation archiving exists to prevent.

## [0.8.0] - 2026-08-10

An agent's identity is now derived from its session in one place, instead of
being minted separately by each entry point. Three producers of `agent_id`
disagreed: the relay CLI and the SessionStart hooks derived it from the session
id, while the MCP surface generated a random one. Only the CLI writes delivery
endpoints, so an agent that let `start_work` name it received an identity no
endpoint would ever match — present in the roster, addressable by peers, and
permanently undeliverable. In one workspace, 23 of 24 such agents had no
endpoint at all, and every message sent to them failed `target_not_promptable`.

### Changed

- **Concord resolves `agent_id` from the session, and that resolution wins.**
  A supplied `agent_id` is ignored wherever the session is visible, so an agent
  can no longer claim, finish, or send messages as one of its peers. The field
  stays on the tool surface for clients whose session Concord cannot see: Codex
  spawns MCP servers with a scrubbed environment — no session id, not even
  `PWD` — so its SessionStart hook still tells the model which id to pass back.
- `agent_id` is now optional on `transfer_work` and `finish_work`, which
  previously required it.
- The MCP server registers its presence at startup, before the transport
  connects, deriving its identity from the session id already in its
  environment. Presence no longer waits for the model to call a tool.

### Removed

- Generated agent ids. Where identity cannot be resolved, tools now fail with
  instructions for fixing it rather than registering an unreachable agent.

### Fixed

- **Messages addressed to an agent that entered through `start_work` are
  delivered.** The relay and the MCP surface now agree on one id per session, so
  a peer's reply reaches the agent that asked for it.
- A Codex hook whose payload carried no session id fell back to
  `CLAUDE_CODE_SESSION_ID` and registered `codex:<hash of a Claude session>`, an
  id belonging to no session. Each client's kind and session id are now read
  from the same source.
- Task-scoped activity now refreshes the task's `updated_at` timestamp, so
  current-state views reflect reclaims, progress updates, task-scoped messages,
  handoffs, reviews, and lifecycle work independently of agent heartbeat.
  Activity refreshes do not increment the optimistic-concurrency version.
- Claim metadata fields reject serialized tool-parameter markup, so a client
  that folds later arguments into an earlier free-text field cannot create a
  claim without its real `expected_files`, `modules`, and `domains`.

## [0.7.1] - 2026-08-06

### Fixed

- The relay plugin is now published. `files` listed only `dist`, so 0.7.0 on
  npm contained the CLI and server but not `plugin/concord-relay` — the
  background monitor is the only channel that reaches an idle Claude Code
  agent, and it was unavailable to anyone who installed from the registry.
- `concord setup` installs it. Codex hooks were installed automatically while
  Claude Code's half of the relay was left to be wired up by hand, so a fresh
  setup gave Codex live delivery and Claude Code none. A monitor can only be
  declared by a plugin, so this links the packaged plugin into Claude Code's
  skills directory, where it loads with no marketplace and no install step.

## [0.7.0] - 2026-08-06

Inter-agent messages are now actually delivered. 0.6.1 shipped the send path but
nothing on the other end: `update_work operation="prompt"` failed with
`Concord relay is not connected`, because the relay assumed an external process
could push a prompt into a session another process is already running. No coding
agent exposes that — `claude inject` and `codex inject` are both closed
unimplemented. The recipient now pulls instead.

### Added

- A pull transport. A send enqueues a pending message; the recipient drains its
  own inbox from inside its session, and delivery is recorded at drain time, so
  `delivered` means the agent was actually handed the message.
- `concord inbox` (`status`, `register`, `drain`) — the receiving half, invoked
  by client hooks rather than by hand.
- A Claude Code plugin under `plugin/concord-relay`. Its background monitor is
  the only channel that reaches an agent sitting idle at the prompt; the
  `PostToolUse` and `Stop` hooks cover headless `-p` runs, where monitors do not
  run.
- Codex lifecycle hooks, installed by `concord setup`. Codex has the same hook
  surface as Claude Code but no monitor equivalent, so an idle Codex session
  does not see a queued message until its next turn.
- Endpoints carry real reach (`busy`, `idle`), and `update_work` reports it back
  so a sender is told when a message will sit unread rather than assuming it
  landed.
- Sessions identify themselves with no configuration, from
  `CLAUDE_CODE_SESSION_ID` or a Codex hook payload. `CONCORD_AGENT_ID` still
  overrides it when a human wants to name the agents they are coordinating.

### Changed

- Relayed messages are framed as peer information rather than instructions, and
  that framing is stated once in the server instructions instead of on every
  delivery — it had been costing roughly 24x the payload of a short message.
- `concord setup` warns that Codex skips untrusted hooks silently until you run
  `/hooks` once and trust them.

### Removed

- **Breaking:** the `@concord-ai/concord-mcp/relay` entry point, along with the
  socket relay server, wire protocol, credential handshake, and the Claude and
  Cursor session adapters. They targeted APIs that do not exist. Delivery now
  routes on `agent_endpoints.transport` instead of a dispatcher.
- The `--agent-comms` setup flag and `agent-integrations.json`, which existed
  only to approve that relay.

### Fixed

- `concord setup` no longer wipes Codex hook trust. Codex appends
  `[hooks.state]` trust hashes to the end of `config.toml`, which landed inside
  Concord's marker block; rewriting it silently re-prompted for trust, and until
  granted Codex skipped the hooks without saying so.
- Agent ids no longer collide. They truncated the session id to eight
  characters, but Codex ids are UUIDv7 whose leading hex is a millisecond clock
  — the first eight characters advance only once per ~65 seconds, so two Codex
  sessions started in the same minute shared an id and an inbox.
- A message is never delivered twice. Draining now claims each row atomically,
  which matters because a Claude Code session drains from a monitor poll and a
  tool-result hook at the same time.
- The relay monitor exits immediately outside a Concord workspace instead of
  polling for the life of an unrelated project.

## [0.6.1] - 2026-07-31

### Added

- Live agent-to-agent prompts and explicit replies through the existing
  `update_work` tool, with agent inbox and durable message-thread inspection
  through `inspect_work`.
- Expiring local relay endpoints, authenticated socket delivery, idempotent
  retries, delivery receipts, and append-only message events.
- Codex, Claude, and Cursor host adapter contracts exported from
  `@concord-ai/concord-mcp/relay`, including a public workspace entry point for
  installed client integrations.

### Changed

- `concord setup` now combines workspace initialization, client instructions,
  repository-pinned MCP registration, and optional live-prompt integration
  approval. It replaces the separate `concord init` and `concord install`
  commands.
- Busy prompt targets are steered immediately and idle targets start a new
  turn. Unreachable named targets fail without suggestions or automatic
  rerouting.

## [0.6.0] - 2026-07-30

### Added

- Five public workflow tools — `start_work`, `inspect_work`, `update_work`,
  `transfer_work`, and `finish_work` — replace the granular MCP lifecycle
  surface. The server now supplies concise workflow instructions directly, and
  `concord doctor` identifies generated instruction blocks that need refreshing.
- `concord install` now registers the MCP server itself, writing `.mcp.json`
  (Claude Code), `.cursor/mcp.json` (Cursor), and `[mcp_servers.concord]` in
  Codex's `~/.codex/config.toml` (honoring `CODEX_HOME`). Previously it wrote
  only the agent instructions, leaving registration as a manual step that was
  easy to miss — the instructions landed but the tools were never connected.
  Existing servers, unrelated keys, and TOML comments are preserved, and
  re-running is a no-op. Pass `--no-mcp` to skip registration. A config file
  that cannot be parsed is reported and left untouched rather than overwritten.

### Removed

- The earlier granular MCP tool names are no longer registered as public
  aliases. Update Concord and re-run `concord install` to migrate local agent
  instructions.
- Dormant granular tool schemas, registration adapters, and presentation
  helpers were removed; internal lifecycle operations derive their types from
  the five workflow contracts.

## [0.5.0] - 2026-07-28

### Added

- Transparent, default-on anonymous telemetry for MCP tool and CLI command
  adoption, outcomes, and duration, with stable pseudonymous installation and
  workspace identities.
- `CONCORD_TELEMETRY_DISABLED=1` and `DO_NOT_TRACK=1` opt-outs.

### Security

- Telemetry excludes code, paths, repository remotes, usernames, task and agent
  identifiers, command arguments, tool inputs/outputs, and task content.

## [0.4.1] - 2026-07-26

### Added

- Interactive CLI commands now show a cached, best-effort notice when a newer
  stable Concord release is available on npm.

### Fixed

- `concord dashboard` now uses a bounded full-screen viewport and alternate
  screen buffer, preventing refresh frames from accumulating in terminal
  scrollback.

## [0.4.0] - 2026-07-26

### Added

- Agent presence registry with the `register_agent` MCP tool, derived
  live/idle/away states, `concord who`, and stale-claim detection.
- `concord dashboard`, a live read-only TUI for agents, tasks, coordination
  alerts, task memory, handoffs, review state, and recent activity.
- A paced two-terminal demo that shows real MCP activity appearing in the
  dashboard.

### Changed

- Claude Code sessions can auto-register their presence through the
  `SessionStart` hook, and normal write-tool activity refreshes agent presence.
- The MCP server resolves its shared store at the repository root so agents
  started from different working directories converge on one workspace.

## [0.3.0] - 2026-07-23

### Added

- Task-scoped memory with typed `update_task` entries for intent, progress,
  assumptions, decisions, questions, answers, blockers, and findings.
- `get_task_context` for reading a task's ordered updates, latest handoff and
  review evidence, and current overlap warnings.

## [0.2.0] - 2026-07-22

### Added

- Read-only work-state tool and resource, change notifications, overlap
  enforcement commands, task decomposition, and normalized overlap matching.

### Changed

- Review readiness is now part of `handoff` via `ready_for_review`.

## [0.1.1]

### Changed

- First release published via the automated GitHub Actions pipeline (npm trusted
  publishing / OIDC). No functional changes from 0.1.0.

## [0.1.0]

### Added

- MCP server with the three v0 tools: `claim_work` (with overlap detection),
  `handoff`, and `review_ready`.
- SQLite storage (source of truth) with migrations and typed repositories.
- Rendered artifacts: `HANDOFF.md`, `REVIEW_PACKET.md`, `WORK_STATE.json`, and
  `events.jsonl`, regenerated on every tool write.
- `concord` CLI: `init`, `status`, `tasks`, `handoff`, `review-packet`,
  `export`, `doctor`, and `install`.
- `concord install` writes usage instructions for Claude Code, Codex, and Cursor.
- Two-agent overlap demo (`pnpm demo`).

[Unreleased]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.30.0...HEAD
[0.30.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.29.1...v0.30.0
[0.29.1]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.29.0...v0.29.1
[0.29.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.28.0...v0.29.0
[0.28.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.27.0...v0.28.0
[0.27.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.26.0...v0.27.0
[0.26.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.25.0...v0.26.0
[0.25.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.24.0...v0.25.0
[0.24.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.23.0...v0.24.0
[0.23.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.22.0...v0.23.0
[0.22.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.21.1...v0.22.0
[0.21.1]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.21.0...v0.21.1
[0.21.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.20.0...v0.21.0
[0.20.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.19.0...v0.20.0
[0.19.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.18.0...v0.19.0
[0.18.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.17.1...v0.18.0
[0.17.1]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.17.0...v0.17.1
[0.17.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.14.2...v0.15.0
[0.14.2]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.14.1...v0.14.2
[0.14.1]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.14.0...v0.14.1
[0.14.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.10.5...v0.11.0
[0.10.5]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.10.4...v0.10.5
[0.10.4]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.10.3...v0.10.4
[0.10.3]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.10.2...v0.10.3
[0.10.2]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.10.1...v0.10.2
[0.9.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.7.1...v0.8.0
[0.7.1]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/Get-Concord-AI/concord-mcp/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/Get-Concord-AI/concord-mcp/releases/tag/v0.1.0
