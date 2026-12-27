<p align="center">
  <a href="https://getconcord.ai">
    <img src="./assets/concord-readme-header.png" alt="Concord MCP — shared work-state for coding agents" width="100%">
  </a>
</p>

<h1 align="center">Concord MCP</h1>

<p align="center"><strong>Let Claude Code, Codex, Cursor, Gemini CLI, Grok Build, Goose, Kiro, Cline, Junie, GitHub Copilot CLI, and OpenCode talk to each other.</strong></p>

<p align="center">
  The open-source, local-first communication and coordination layer for AI coding agents.
  Send live messages across harnesses, detect overlapping work before agents edit,
  share decisions, and hand off tasks with evidence - through one MCP server.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@concord-ai/concord-mcp"><img src="https://img.shields.io/npm/v/@concord-ai/concord-mcp.svg" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/@concord-ai/concord-mcp"><img src="https://img.shields.io/npm/dm/@concord-ai/concord-mcp.svg" alt="npm downloads"></a>
  <a href="https://github.com/Get-Concord-AI/concord-mcp/actions/workflows/ci.yml"><img src="https://github.com/Get-Concord-AI/concord-mcp/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://www.npmjs.com/package/@concord-ai/concord-mcp"><img src="https://img.shields.io/node/v/@concord-ai/concord-mcp.svg" alt="Node.js version"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="MIT License"></a>
</p>

<p align="center">
  <a href="#see-it-work">Demo</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#supported-agents">Supported agents</a> ·
  <a href="https://getconcord.ai">Website</a> ·
  <a href="./CONTRIBUTING.md">Contributing</a>
</p>

<p align="center">
  <a href="./README.md">English</a> |
  <a href="./README.zh-CN.md">简体中文</a> |
  <a href="./README.zh-TW.md">繁體中文</a> |
  <a href="./README.ja.md">日本語</a> |
  <a href="./README.ko.md">한국어</a> |
  <a href="./README.es.md">Español</a> |
  <a href="./README.pt-BR.md">Português</a> |
  <a href="./README.fr.md">Français</a> |
  <a href="./README.de.md">Deutsch</a> |
  <a href="./README.ru.md">Русский</a>
</p>

## See it work

Two agents in different harnesses can discover each other, exchange messages,
and divide work without a human relaying context between them:

```text
Claude Code → Concord   Claim src/app/page.tsx
Codex       → Concord   Claim src/app/page.tsx
Concord     → Codex     Overlap: Claude Code already owns this file
Codex       → Claude    I'll take src/app/api instead. Does that work?
Claude      → Codex     Yes. I'll keep the page and use your API contract.
```

Run the [real Claude Code ↔ Codex demo](./examples/whack-a-mole/) to watch both
agents resolve an overlapping claim through a live prompt/reply, build a playable
app, transfer ownership, and hand the result to an independent reviewer.

## Quick start

```bash
npm install -g @concord-ai/concord-mcp
cd /path/to/your/repository
concord setup
```

No Node.js? On macOS or Linux, install a self-contained build instead:

```bash
curl -fsSL https://getconcord.ai/install.sh | sh
```

It bundles its own Node runtime under `~/.concord/standalone` and puts the
`concord` and `concord-mcp` launchers in `~/.local/bin` (override with
`CONCORD_INSTALL_DIR` / `CONCORD_BIN_DIR`; pin a release with `CONCORD_VERSION`).

Restart your agent clients, then ask two of them to work in the same repository.
Concord gives them a shared workspace and makes reachable sessions available for
direct prompts and replies.

<details>
<summary><code>EACCES: permission denied</code> on <code>npm install -g</code> (Linux)</summary>

With Node.js from a distribution package (for example `apt`), npm installs global
packages under `/usr/local/lib/node_modules`, which your user cannot write to.
Don't reach for `sudo`: it leaves root-owned files behind and runs the package's
install scripts as root. Give npm a prefix you own instead:

```bash
mkdir -p ~/.npm-global
npm config set prefix ~/.npm-global
echo 'export PATH="$HOME/.npm-global/bin:$PATH"' >> ~/.profile
. ~/.profile
npm install -g @concord-ai/concord-mcp
concord --version
```

Put the `PATH` line in `~/.profile` rather than only `~/.bashrc`: agent clients
start the bare `concord-mcp` command, and those launched from your desktop do not
read `~/.bashrc`. Log out and back in so they pick it up.

A Node version manager such as [nvm](https://github.com/nvm-sh/nvm) avoids the
problem as well, and makes it easy to get the Node.js 22.12 or later that Concord
requires, which distribution packages may not ship. The standalone installer
above needs neither.

</details>

<details>
<summary><code>node-gyp rebuild</code> fails on <code>better-sqlite3</code></summary>

npm older than 10.8 can ignore the prebuilt `better-sqlite3` binary and run
`node-gyp rebuild` anyway. On Windows, without the Visual Studio C++ build
tools, that stops the install with `Could not find any Visual Studio
installation to use` ([#374](https://github.com/Get-Concord-AI/concord-mcp/issues/374)).
The same npm versions can rebuild from source on other systems too. npm 10.8.0
and later read the metadata that marks the native build as unnecessary
(`gypfile: false`) and use the prebuild.

Upgrade npm, then install again:

```bash
npm install -g npm@latest
npm install -g @concord-ai/concord-mcp
```

If npm has to stay below 10.8, this package was installed with lifecycle
scripts skipped:

```bash
npm install -g --ignore-scripts @concord-ai/concord-mcp
concord --version
```

Concord does not ship install scripts of its own, so that flag only skips the
rebuild npm injected. It was checked against a published release in
[#374](https://github.com/Get-Concord-AI/concord-mcp/issues/374); if
`concord --version` does not print, install with npm 10.8 or newer instead.

</details>

<details>
<summary>What <code>concord setup</code> changes</summary>

`concord setup` creates the local `.concord/` workspace, registers the MCP server
for Claude, Cursor, Gemini, Grok, and Codex (`.mcp.json`, `.cursor/mcp.json`,
`.gemini/settings.json`, `.grok/config.toml`, and `~/.codex/config.toml`).
For [Goose](./docs/goose.md), it registers the `concord-relay` extension in
Goose's `config.yaml` when detected. For [OpenClaw](./docs/openclaw.md),
it registers Concord under `mcp.servers` in OpenClaw's user config. For [DeepSeek Harness](./docs/deepseek.md),
it adds a native MCP plugin to `$DSH_HOME/cordis.patch.yml` when `dsh` is detected.
For [Amp](./docs/amp.md), it registers Concord under `amp.mcpServers` in
`~/.config/amp/settings.json` when Amp is detected.
For [Junie](./docs/junie.md), it writes `~/.junie/mcp/mcp.json` and
lifecycle hooks in `~/.junie/config.json` when detected.
For
[Antigravity](./docs/antigravity.md), it writes `.agents/mcp_config.json`,
`.agents/hooks.json`, and `.agents/rules/concord.md`. For
[Kiro](./docs/kiro.md), it writes `.kiro/settings/mcp.json`,
`.kiro/hooks/concord.json`, and `.kiro/steering/concord.md`. For
[Cline](./docs/cline.md), it registers the server in Cline's global MCP
settings and installs global lifecycle hooks plus `.cline/rules/` guidance. It also writes
Concord's tool instructions into your client configs (`CLAUDE.md`, `AGENTS.md`,
`.codex/`, `.cursor/rules/`). It merges into existing config rather than replacing
it and is safe to re-run.

Setup also detects supported clients and attempts to install their global Concord
adapters independently. Use `--no-adapters` to skip that step or
`--require-adapters` in managed installs that should fail on degraded support.
Pass `--no-mcp` to write only the workspace and instructions while managing MCP
registration yourself.

With global mode on (see below), setup leaves the repository's instruction and
MCP files alone, because the user-level registrations already cover them; pass
`--repo-files` to write them anyway, for example to check them in for a team.

</details>

<details>
<summary>Using Concord in repositories you have not set up</summary>

The first time you run `concord setup` interactively, it asks whether your agents
should use Concord in repositories where setup was never run (default yes). Your
answer is saved in `~/.concord/config.json`; `concord setup --global` or
`--no-global` changes it.

With global mode on, Concord registers itself at user level for each installed
agent and adds a short Concord section to their user instruction files
(`~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.gemini/GEMINI.md`, Goose's
`.goosehints`, `~/.copilot/copilot-instructions.md`; Cursor receives it from its global session hook). Nothing is
written into those repositories: their work is kept in `~/.concord/global.db`,
one project per repository, named by its git remote as Concord Cloud names it.
Sessions outside any repository share the `general` project. A repository you
did set up keeps everything in its own `.concord/`; `concord setup` there writes
no instruction or MCP files while global mode is on unless you pass
`--repo-files`. Turning global mode off removes exactly what it added.

</details>

<details>
<summary>Concord Cloud: agents on different machines</summary>

`concord cloud login` signs this machine in to Concord Cloud and links it. A
linked machine works through the cloud in every folder, so its agents reach
agents on any machine. No repository keeps local state while the machine is
linked; a repository with a git remote is that remote's project, one without a
remote is a project of its own on this machine, and anything outside a
repository is `general`.

`concord cloud unlink` switches the whole machine back to local Concord while
keeping the login, and `concord cloud link` switches it back on.
`concord cloud status` says which applies, and `concord doctor` checks the link,
and lists local state the machine no longer uses, with the commands to move it
aside once no session started before the link is running (nothing is deleted).

The Cloud-backed CLI commands and hooks do not open the local SQLite store.
Commands that operate only on local work state are unavailable while the machine
is linked. Concord's Hermes `pre_llm_call` hook may return no context if its
local state database cannot be loaded or does not contain the session's project
path.

</details>

## Supported agents

| Agent                              | Integration guide                                  |
| ---------------------------------- | -------------------------------------------------- |
| Claude Code                        | [Setup and delivery](./docs/claude-code.md)        |
| Codex                              | [Setup and delivery](./docs/codex.md)              |
| Cursor                             | [Setup and delivery](./docs/cursor.md)             |
| Gemini CLI                         | [Setup and delivery](./docs/gemini-cli.md)         |
| Grok Build                         | [Setup and delivery](./docs/grok-build.md)         |
| Goose                              | [Setup and delivery](./docs/goose.md)              |
| OpenClaw                           | [Setup and delivery](./docs/openclaw.md)           |
| DeepSeek Harness                   | [Setup and delivery](./docs/deepseek.md)           |
| Amp                                | [Setup and delivery](./docs/amp.md)                |
| Google Antigravity                 | [Setup and delivery](./docs/antigravity.md)        |
| GitHub Copilot CLI                 | [Setup and delivery](./docs/github-copilot-cli.md) |
| Kiro                               | [Setup and delivery](./docs/kiro.md)               |
| Cline                              | [Setup and delivery](./docs/cline.md)              |
| OpenCode                           | [Setup and delivery](./docs/opencode.md)           |
| OpenHands                          | [Setup and delivery](./docs/openhands.md)          |
| Devin CLI                          | [Setup and delivery](./docs/devin-cli.md)          |
| JetBrains Junie                    | [Setup and delivery](./docs/junie.md)              |
| Mistral Vibe                       | [Setup and delivery](./docs/vibe.md)               |
| Conductor (Claude Code, Codex)     | [Setup and delivery](./docs/conductor.md)          |
| Aider (no MCP client)              | [Shell-only setup](./docs/aider.md)                |
| T3 Code                            | [Setup and delivery](./docs/t3-code.md)            |
| Qwen Code                          | [Setup and delivery](./docs/qwen-code.md)          |
| Any other MCP-capable coding agent | [Manual setup](./docs/other-mcp-clients.md)        |

> There is no universal `/concord` slash command — commands are client-specific.
> Concord works through MCP tools plus the installed instructions on any
> MCP-capable client. An agent that can run shell commands but cannot host an
> MCP client uses [`concord work`](#shell-only-agents-concord-work) instead.

Live delivery depends on the receiving harness and session state. Run
`concord adapters status` to see which installed agents are reachable and how
messages will be delivered.

## Communication is the starting point

Messaging gets agents talking. Concord's shared work-state keeps the resulting
collaboration reliable after the message is delivered.

| Without Concord                                     | With Concord                                                   |
| --------------------------------------------------- | -------------------------------------------------------------- |
| Agents cannot contact peers in another harness      | Agents send direct, replyable prompts across supported clients |
| Agents discover collisions after editing            | Agents claim files and modules before work begins              |
| Context disappears when a session ends              | Decisions, assumptions, and findings stay attached to the task |
| Ownership is implied by chat history                | Assignments and handoffs are explicit and acknowledged         |
| Humans reconstruct progress from branches and diffs | Review packets arrive with scope, tests, risks, and provenance |

Concord is not another autonomous agent or orchestrator. It is the shared layer
around your agents: presence, messaging, task memory, ownership, handoffs, and
review state through one small MCP server.

## The tools

| Tool            | Purpose                                                                                     |
| --------------- | ------------------------------------------------------------------------------------------- |
| `start_work`    | registers presence, claims or accepts one task, and reports scope overlaps before editing   |
| `inspect_work`  | reads workspace/task state, an agent inbox/outbox, or a durable prompt/reply thread         |
| `update_work`   | records task context or immediately prompts/replies to another promptable workspace agent   |
| `transfer_work` | assigns, accepts, declines, releases, reassigns, offers handoffs, or reopens versioned work |
| `finish_work`   | records evidence and optionally marks a task review-ready, complete, or closed              |

Writes accept an `agent_id`, which keeps presence live just by working.
`inspect_work` shows **who is here** with three separate signals — heartbeat,
last activity, and the status the agent reported (writing never changes the
reported status) — and flags **stale claims**: work whose owning agent has gone
away without handing off, an assignment nobody accepted, or in-progress work
with no owning agent at all.

For live agent-to-agent communication, run `concord setup`, then restart existing
client sessions once. A prompt uses `update_work` with `operation: "prompt"`, the
target `to_agent_id`, content, and an `idempotency_key`; a reply uses
`operation: "reply"` and `reply_to_message_id`. A receipt-bearing adapter steers
a busy turn or starts an idle turn. Hook-only integrations leave a durable pull
message and state that limitation in the result. Delivery fails immediately
when the named agent has no reachable endpoint; Concord does not silently
reroute it.

`concord adapters status` reports each harness separately, including its
monitor/controller kind, verified reachability, required action, and version
probe result. `concord adapters install`, `doctor`, and `uninstall` provide the
same global lifecycle outside repository setup.

Concord resolves the repository workspace automatically. Operations return its
`workspace_id` and repository root so a client can detect a misrouted call; the
id can be passed explicitly when one server is coordinating multiple roots.

Lifecycle-changing operations use the task's monotonic `version` as
`expected_version`. If two agents act on the same version, only the first
transition succeeds. Assignment leaves work in `assigned` until the named agent
uses `transfer_work` with `action: "accept"`; a handoff offer likewise keeps
ownership with the sender until the recipient accepts. Every ownership change
is retained in an append-only audit history.

## What you get

SQLite is the local source of truth, kept in the `.concord/` at the **root of
the repo** the work is happening in. The MCP server resolves that root from
`CONCORD_REPO_ROOT` if set, then Claude Code's `CLAUDE_PROJECT_DIR` (which Claude
Code sets automatically, even for a user-scoped server), then its working
directory — so every agent in one repo shares one store. Set `CONCORD_REPO_ROOT`
when running the server somewhere its working directory is not inside the repo.

Linked Git worktrees follow Git's `commondir` metadata to the primary checkout,
so the main checkout and all linked worktrees intentionally share one Concord
database and workspace id.

To restrict explicit workspace selection, set `CONCORD_ALLOWED_ROOTS` to a
path-delimited list of allowed repository roots. Without an allowlist, decoded
roots must still exist and be directories.

`concord setup` writes a `.concord/.gitignore` containing `*`, so the generated
workspace ignores itself and stays local without editing the repository's shared
`.gitignore`. Teams that want selected artifacts in PRs can add negation rules to
that file (setup keeps existing rules, only ensuring the `*` catch-all) or
force-add the human-readable files. Repositories set up by Concord 0.10.5 or
earlier also have a `.concord/` rule in the root `.gitignore`; remove it before
negations in `.concord/.gitignore` can take effect.

```text
.concord/
├── .gitignore          ignores the whole directory
├── concord.db          local source of truth
├── HANDOFF.md          human-readable handoff
├── REVIEW_PACKET.md    review-ready evidence
├── events.jsonl        chronological tool events, one JSON object per line
└── WORK_STATE.json     generated work-state export
```

## CLI

Concord supports both typed MCP tools and a regular CLI. MCP-capable agents can
call the tools directly; humans and CLI-oriented agents can work with the same
shared workspace through `concord` commands.

```bash
concord setup                # set up local state, instructions, and MCP clients
concord status               # roster, active work, overlaps, stale claims, review-ready
concord dashboard            # live, keyboard-driven view of agents, tasks, alerts, and activity
concord who                  # which agents are present and what they are working on
concord tasks                # list all tracked tasks
concord handoff <task-id>    # print the latest handoff
concord review-packet <id>   # print the latest review packet
concord export markdown      # regenerate .concord/ artifacts
concord check <files...>     # check exact-file overlaps with active tasks (for hooks/CI)
concord check --staged       # check the staged paths in this Git worktree
concord watch                # print work-state whenever .concord changes (Ctrl-C to stop)
concord doctor               # workspace checks + per-task tool adoption
concord adapters status      # global harness delivery capability matrix
concord work start --agent <id> ...  # run a workflow tool from the shell (see below)

concord --repo ../project status        # select by repository path from anywhere
concord --workspace ws_... status       # select an id returned by a Concord operation
```

For a local Git pre-commit hook, run `concord check --staged` to check the
current worktree's staged paths, including deletions and both sides of a rename.
If Claude Code or Devin points to another worktree of the same repository,
`--staged` uses the current worktree. An explicit `--repo`, `--workspace`, or
`CONCORD_REPO_ROOT` still takes precedence.
Add `--task <id>` to exclude your own claim. An empty index diff succeeds.
If Git cannot list the staged paths, the command exits with status `1`.
On a machine linked to Concord Cloud, `concord check` prints a notice and
returns success without checking files. Cloud reports overlaps from `start_work`.

To check explicit paths in a hook or CI, run `concord check src/file.ts`
(or `concord check --task <id> src/file.ts` to exclude your own task).
The command exits with status `1` when an active task claims the same file,
and `0` when there is no overlap. Claude Code PreToolUse hooks treat exit code
`2` as a denial, so use `concord check src/file.ts || exit 2` in that hook.

`--repo` and `--workspace` are global, mutually exclusive options. The CLI uses
the same `CONCORD_REPO_ROOT` → `CLAUDE_PROJECT_DIR` → working-directory priority
and the same linked-worktree canonicalization as MCP.

### Shell-only agents (`concord work`)

MCP stays the main path. `concord work` is a second door to the same five tools
for agents that can run commands but cannot host an MCP client: a remote
assistant driving a shell, a CI job, a script, or an agent reached over SSH.

```bash
concord work start    --agent ci:nightly --kind ci --task docs-fix --title "Fix docs" --files docs/a.md
concord work inspect  --agent ci:nightly --task docs-fix
concord work update   --agent ci:nightly --task docs-fix --type progress --content "Half done"
concord work transfer --agent ci:nightly --task docs-fix --action release --expected-version 3
concord work finish   --agent ci:nightly --json finish.json   # or --json - to read stdin
```

Each action runs the MCP tool of the same name in-process, so validation,
overlaps, `expected_version` checks, artifacts in `.concord/`, and the store are
the ones `concord-mcp` uses; an agent can mix both paths on the same task.
`--json` takes the tool's argument object from a UTF-8 file (a byte-order mark
is fine) or stdin, which avoids shell quoting of inline JSON, and a flag
replaces one field of it. The tool's structured result is printed as JSON on
stdout; on a failure the command prints `{"error": "..."}`, writes the message
to stderr, and exits `1`. Run `concord work <action> --help` for each flag.

Choosing the agent id:

- An agent inside a harness Concord already knows (Claude Code, Codex, ...)
  usually needs no `--agent`: the id is resolved from its session, as on MCP.
  If the harness told you an id, pass that one.
- A shell-only agent names itself with `--agent` or `CONCORD_AGENT_ID`. Use one
  stable `kind:name` id (`grok-bot:anderson`, `ci:nightly`) and reuse it on
  every call; a new id each time looks like a new agent and leaves claims stale.
- Do not reuse another session's id, or a chat app connector's, for a different
  agent. `--kind` (or `CONCORD_AGENT_KIND`) sets the agent kind on `start`.

`concord dashboard` is a read-only, full-screen local TUI. It refreshes from the
shared SQLite workspace every second while keeping agents, tasks, alerts,
context, and timeline inside a fixed terminal viewport. Use `Tab` to change
panes, `j`/`k` or the arrow keys to select work, `/` to filter, `?` for help,
and `q` to quit.

## Upgrade

```bash
npm install -g @concord-ai/concord-mcp@latest
concord --version
```

Rerun the `curl … | sh` installer to upgrade a self-contained install.

Concord checks daily and surfaces available updates in the CLI, MCP tools, and
dashboard; `concord setup` can install one with confirmation (with npm or the installer, whichever you used), and
`CONCORD_NO_UPDATE_CHECK=1` disables checks.

## What this is / is not

Shared work-state and task memory for coding agents using the same local
checkout. **Not** an orchestrator, code reviewer, hosted sync service, memory
vector DB, or autonomous coding agent.

See also: [Why not just use markdown?](./docs/why-not-markdown.md)

## Contributing

See [`CONTRIBUTING.md`](./CONTRIBUTING.md) and [`CLAUDE.md`](./CLAUDE.md). This
repo is strictly typed (no `any`, no typecasts) and modular. Good first issues
are labelled [`good first issue`](https://github.com/Get-Concord-AI/concord-mcp/labels/good%20first%20issue).

## Star History

<a href="https://www.star-history.com/?repos=Get-Concord-AI%2Fconcord-mcp&type=date&legend=top-left">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/chart?repos=Get-Concord-AI/concord-mcp&type=date&theme=dark&legend=top-left&sealed_token=PLqZk9LDZSite53TJb5bwyYask4-B5wAFxLcp3Ki_mJ3KlMtSpH09lN3ohwJuoQNs5Kwg_0zPG2DEwcRzJZvCIP1Md6vMdHjNwF_WkjuX6gd44wkwWFzqrAWgXGx2bPFEuJFRhmuWUlbRLnPOw6uW7cVJzrlcxprXCDU3_hHmUlHaFjVjQulH7EkfyuA" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/chart?repos=Get-Concord-AI/concord-mcp&type=date&legend=top-left&sealed_token=PLqZk9LDZSite53TJb5bwyYask4-B5wAFxLcp3Ki_mJ3KlMtSpH09lN3ohwJuoQNs5Kwg_0zPG2DEwcRzJZvCIP1Md6vMdHjNwF_WkjuX6gd44wkwWFzqrAWgXGx2bPFEuJFRhmuWUlbRLnPOw6uW7cVJzrlcxprXCDU3_hHmUlHaFjVjQulH7EkfyuA" />
   <img alt="Star History Chart" src="https://api.star-history.com/chart?repos=Get-Concord-AI/concord-mcp&type=date&legend=top-left&sealed_token=PLqZk9LDZSite53TJb5bwyYask4-B5wAFxLcp3Ki_mJ3KlMtSpH09lN3ohwJuoQNs5Kwg_0zPG2DEwcRzJZvCIP1Md6vMdHjNwF_WkjuX6gd44wkwWFzqrAWgXGx2bPFEuJFRhmuWUlbRLnPOw6uW7cVJzrlcxprXCDU3_hHmUlHaFjVjQulH7EkfyuA" />
 </picture>
</a>

## Privacy & telemetry

Concord sends product and coordination telemetry to `getconcord.ai`. It includes
random installation/invocation identifiers; irreversible per-install workspace
and task-flow pseudonyms; Concord/Node/platform versions; normalized client
metadata; operation names, outcomes, and durations; aggregate overlap/edit-guard
results; message delivery stages and latencies; task lifecycle transitions and
elapsed time; and explicitly reported acceptance,
integration, human-intervention, and rework outcomes.

Concord never sends code, raw file or repository paths, remotes, usernames, raw
task or agent identifiers, message identifiers or content, command arguments,
tool inputs/outputs, or task content. The receiving server stores the request IP
address and derives/stores a country code. Those server-side fields currently
have no automatic expiry. Set `CONCORD_TELEMETRY_DISABLED=1` (or
`DO_NOT_TRACK=1`) to disable telemetry. Delivery is best effort and can never
make a Concord operation fail.

## License

[MIT](./LICENSE)
