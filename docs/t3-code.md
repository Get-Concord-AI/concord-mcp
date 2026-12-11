# Using Concord with T3 Code

[T3 Code](https://t3.codes) ([github.com/pingdotgg/t3code](https://github.com/pingdotgg/t3code))
is an open-source control plane that runs coding agents — Claude Code, Codex,
Cursor, OpenCode, Grok Build, Antigravity, Kiro, and ACP agents — in threads on
your machine, each optionally in its own git worktree. T3 Code is not an agent
itself: it launches the same vendor CLIs you would run by hand, with your own
logins and config directories, and adds its own interface on top. Concord works
inside T3 Code threads through each harness's existing integration — there is
no T3-specific setup.

T3 Code is the same kind of app as [Conductor](./conductor.md): an orchestrator
that drives other agents. The differences that matter for Concord are noted
below.

## Set up

```bash
npm install -g @concord-ai/concord-mcp
concord setup
```

Because T3 Code threads often run in fresh git worktrees, where untracked
files do not exist, user-level registration is the robust path:

```bash
concord setup --global
```

Global mode writes each harness's user-level MCP registration and instructions
(`claude mcp add --scope user`, `~/.codex/config.toml`, `~/.cursor/mcp.json`,
`~/.grok/config.toml`, `~/.kiro`, and so on), so it applies in every directory
and every worktree. Add `--repo-files` if you also want the project files.

Each T3 provider instance uses the vendor's own binary and config:

- **Claude** runs through the Claude Agent SDK with your `CLAUDE_CONFIG_DIR`.
  User and project settings load, `~/.claude.json` and `.mcp.json` MCP servers
  load, and plugins under `~/.claude/skills/` — including `concord-relay` —
  load. T3 adds its own `t3-code` MCP server alongside them; it does not
  replace yours.
- **Codex** runs `codex app-server` against `CODEX_HOME` (`~/.codex` by
  default), so `[mcp_servers.concord]` and the `[[hooks.*]]` tables in
  `config.toml` apply.
- **OpenCode, Grok, Kiro, and Cursor** run their usual CLIs and read their
  usual user-level config. **Antigravity** is different: even when T3 uses a
  manual `agy` binary, T3 manages its own Antigravity profile/sign-in, so a
  terminal login that works for `agy models` does not by itself authenticate
  T3's provider instance.

## Coverage by provider

Coverage follows whichever vendor agent the thread runs — T3 contributes the
launch, not the integration. Live smoke validation in T3 Code 0.1.12 has
exercised Claude Code, Codex, and OpenCode registration through Concord MCP,
shared workspace resolution across a T3-created git worktree, and Claude
mid-turn hook delivery. The remaining rows and idle-wake behavior are still
inferred from each harness's own documentation. Check `concord status` inside
a thread before relying on a given provider; do not treat an unmarked row as
live-verified.

| T3 provider         | Concord path                                           | Delivery                                                                                                                                                                     |
| ------------------- | ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code         | MCP + `concord-relay` plugin (SDK session)             | MCP registration and busy-turn PostToolUse delivery verified; idle `asyncRewake` wake still unverified under T3                                                              |
| Codex               | `[mcp_servers.concord]` + `[[hooks.*]]` in config.toml | MCP registration and hook-derived identity verified; payload-derived inbox delivery verified on a later prompt; threads in T3's own app-server use hook delivery — see below |
| OpenCode            | `opencode.json` MCP + request-metadata identity        | MCP registration verified; still not hosted — agent reads its inbox via `inspect_work`                                                                                       |
| Grok Build          | `~/.grok/config.toml` MCP + hooks                      | Hooks while busy; agent-started monitor for idle                                                                                                                             |
| Kiro                | `~/.kiro` user MCP + hooks                             | Next prompt only — Kiro has no mid-turn hook                                                                                                                                 |
| Cursor              | `~/.cursor/mcp.json` MCP                               | Unverified — T3 drives `cursor-agent`, not the `cursor` binary                                                                                                               |
| Antigravity (`agy`) | `.agents/mcp_config.json` + `~/.gemini/config`         | Unverified under T3 — T3 uses its own Antigravity sign-in/profile, so local `agy` authentication is not evidence of T3 access                                                |
| ACP agents          | Agent-dependent                                        | Unverified per agent — see below                                                                                                                                             |

## Identity

Each T3 thread is its own agent session, so each becomes a distinct Concord
agent: a Claude thread is `claude-code:<hash of its session id>`, a Codex
thread is `codex:<hash of its thread id>`, and so on. Two threads in the same
project are two agents that can message each other. Resuming a thread keeps
its native session id, so the Concord agent id survives restarts.

## Worktrees and untracked files

T3 Code can run a thread in the project folder or in a dedicated git worktree.
Concord resolves a linked worktree to the repository's primary `.concord/`
store, so every thread of a repository shares one Concord workspace — claims
and messages are visible across threads.

Gitignored or untracked files are not copied into a new worktree. The shared
`.concord/` store itself resolves to the primary checkout, so it is not at
risk — but Concord's per-client config files are. If you keep them (`.mcp.json`,
`.cursor/mcp.json`, `.claude/` hooks) out of git, they will be missing inside
worktree threads. Prefer `concord setup --global`, or commit the project files
you want shared.

## Message delivery

| Harness     | Busy turn                                | Idle session                                                                      |
| ----------- | ---------------------------------------- | --------------------------------------------------------------------------------- |
| Claude Code | PostToolUse verified; Stop inferred      | `asyncRewake` waiter — not observed in live T3 smoke; treat idle as unproven      |
| Codex       | Hook drain into payload-derived inbox    | Next prompt — verified for payload-derived id; explicit-id inboxes stay pull-only |
| OpenCode    | Agent reads its inbox via `inspect_work` | Waits until the agent checks — registration verified, delivery unverified         |
| Grok Build  | Hooks                                    | Agent-started `concord inbox watch` monitor                                       |
| Kiro        | None — no mid-turn hook                  | Next prompt (`UserPromptSubmit` drain)                                            |
| Antigravity | Hooks                                    | One-shot `inbox watch --once` monitor wakes idle — unverified under T3            |

**Claude Code.** T3 Code drives Claude through the Claude Agent SDK
(`CLAUDE_CODE_ENTRYPOINT=sdk-ts`). Live validation observed Claude loading
Concord MCP, registering in a T3-created git worktree, resolving the same
workspace as threads in the project checkout, and receiving a queued peer
message mid-turn through the PostToolUse hook. The send operation still
reported `queued_pull`: this is hook-mediated delivery into the active turn,
not proof that Concord can wake an idle T3 Claude thread. The `concord-relay`
`asyncRewake` waiter should provide idle wake-up in a normal Claude Code
session, but live T3 smoke did not reproduce it: after the turn completed, a
message to the registered Claude agent stayed queued, no new T3 run started,
and no `concord inbox rewake` process was present. Treat idle Claude wake-up
under T3 as unproven until a positive observation exists.

**Codex.** T3 Code runs its own `codex app-server`. Codex lets one process
write a thread, so Concord's managed host joins a thread only if the app-server
it connects to already has that thread open. A terminal session, new or
resumed, normally runs in Codex's shared background server, so it is hosted and
can be woken while idle. A thread in T3 Code's own server is not; it stays with
hook delivery. Concord asks Codex rather than deciding by the app's name, so
this holds for any app.

Keep all three Concord hooks in `~/.codex/config.toml`. The `SessionStart` hook
registers the session and tells the model its Concord identity; `PostToolUse`
and `Stop` deliver waiting messages into the active turn. No manual config
changes are needed for T3 Code. Use the identity reported by SessionStart for
workflow calls and message delivery; explicit unrelated ids are pull-only.

### Closed Claude threads

T3 Code closes a Claude session a few minutes after it goes idle, and opens it
again for the thread's next message. On a machine linked to Concord Cloud, a
message from another agent does that too: if the message is still undelivered
after a few seconds, the sender's Concord asks T3 to send the thread a short
fixed notice, which T3 marks as not typed by you. The agent's message is never
in that notice; it arrives through the hooks like any other.

- **Left alone:** threads you have archived, settled or snoozed.
- **Limits:** once a minute and six times an hour for each session. A thank-you
  reply wakes nobody.
- **Same machine only:** a message sent from another machine or a chat app waits
  until the thread is next used.
- **Turning it off:** set `"wakeSessions": false` in `~/.concord/config.json`.

## Caveats

- **Codex idle delivery.** A thread in T3 Code's own app-server uses hook
  delivery, not Concord's managed host. An idle thread receives messages when it
  next runs a hook or checks its inbox. Hosts left running by older releases are
  not automatically stopped by this change.
- **Managed provider runtimes.** T3 Code's "Connect with ChatGPT" Codex
  instance and managed Antigravity use T3-managed config directories, not
  `~/.codex` or `~/.gemini/config`. Concord's registrations do not reach them.
  Use provider instances backed by your own CLI login where T3 actually
  reuses it ("Configure manually", or the installed `codex` binary). For
  Antigravity, using the installed `agy` binary is not enough by itself: T3
  still keeps its own Antigravity sign-in/profile, so complete that sign-in
  in T3 before expecting Concord coverage.
- **ACP agents.** Registry and local-command ACP agents (Pi, Muse Code, fx,
  `dsh --profile acp`, and others) are driven over the Agent Client Protocol.
  Which MCP servers they load is decided per agent — some take them from the
  ACP client (T3 Code), some read their own config. Coverage is per-agent and
  unverified; an agent that cannot host MCP can still use
  [`concord work`](../README.md#shell-only-agents-concord-work) from a shell.
- **Cursor.** T3 Code drives the `cursor-agent` binary. Concord's Cursor
  integration targets the `cursor` harness, so coverage under T3 Code is
  unverified.
- **T3 Code's own MCP server.** T3 Code exposes `/mcp` so that _outside_ agents
  (Claude Code in your terminal, ChatGPT, bots) can read and drive T3 threads.
  That is the reverse direction from Concord and does not interact with it.
- **Remote environments.** When T3 Code runs agents on another machine (T3
  Connect, LAN, Tailscale, WSL), Concord state lives on that machine — install
  and set up Concord there, not on the client you connect from.

## Not covered

- T3-managed provider runtimes (ChatGPT-connected Codex, managed Antigravity).
- ACP agents that do not read their own MCP configuration.
- Anything specific to T3 Code's UI, worktree management, or `t3 thread`
  scripting — those are T3's features, not Concord's.

## Check it

```bash
concord doctor
concord status
concord adapters status
```

Then start two threads in the same project — a Claude thread and a Codex
thread, say — and have each run `start_work` on a small task so both register
as Concord agents. Send a message from one thread to the other.

Reading it back in the receiving thread with `inspect_work` proves the shared
workspace, registration, and the pull path — nothing more: that read succeeds
even if every push path is broken. To verify push delivery, watch the
receiving thread without pulling. A message sent to a thread mid-turn should
surface in the turn on its own through the `PostToolUse` or `Stop` hook. If
idle wake-up works, a message sent to an idle Claude thread should start a new
turn within seconds through the `asyncRewake` waiter; if nothing starts, that
path is not working in this embedded host. Live validation has now observed MCP
registration, cross-worktree shared workspace resolution, Claude mid-turn hook
delivery, and Codex payload-derived inbox delivery inside T3. It affirmatively
did not observe Claude idle wake-up after turn completion in the smoke
environment, and it has not observed Antigravity authenticated through T3,
Devin as a local ACP agent, or the Codex managed host writing a hidden turn.
Those rows remain inferred or explicitly blocked rather than verified — which
is why this guide references rather than closes #230.
