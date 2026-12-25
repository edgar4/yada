---
layout: doc
title: "Terminal coding agent"
description: "Install yada with curl, PowerShell, Homebrew, WinGet or npm and use it to read, edit and run code in your terminal, with plans, approvals, mid-run direction, sessions and undo."
---

# Terminal coding agent

`yada` is also a coding agent for your terminal. It reads, searches and edits code and runs commands in the current directory, and it asks before it changes anything.

## Install and configure

| System         | Command                                                |
| -------------- | ------------------------------------------------------ |
| macOS, Linux   | `curl -fsSL https://yada.edgar.co.ke/install.sh \| sh` |
| Windows        | `irm https://yada.edgar.co.ke/install.ps1 \| iex`      |
| Homebrew       | `brew install edgar4/yada/yada`                        |
| WinGet         | `winget install EdgarAlochi.Yada`                      |
| npm (Node 24+) | `npm install -g @edgaralochi/yada ink react`           |

The installers download a single native binary from the GitHub release and check it against the release's `SHA256SUMS`. The curl script installs to `~/.local/bin` and the PowerShell script to `%LOCALAPPDATA%\Programs\yada`, adding it to your PATH. Set `YADA_INSTALL_DIR` to change the directory, and pin a version with `sh -s -- 0.13.0` or `$env:YADA_VERSION = "0.13.0"`. Homebrew and WinGet upgrade it for you; with the scripts, run them again.

With npm, `ink` and `react` are optional. Without them, `yada` uses the line interface. The native binaries include them.

Set the model with the usual settings, in the environment or in `~/.yada/.env`:

```sh
YADA_LLM_PROVIDER=anthropic
YADA_LLM_MODEL=claude-opus-5-5
YADA_LLM_API_KEY=...
```

Every provider Yada supports works, including Ollama and llama.cpp. If none is set, the first `yada` in a terminal asks for the provider and its API key and saves them to `~/.yada/.env`.

With [`YADA_LLM_PRICE_*`](configuration.md#server-side-tools) set, the status line shows the session's cost next to its tokens.

## Use

```sh
yada                          # full-screen interface in the current directory
yada "fix the failing test"   # start with a prompt
yada --help                   # usage (-h)
yada --version                # version (-v)
yada -c                       # continue the latest session here
yada --resume <id>            # resume a session by id
yada --plain                  # line interface
yada -p "explain src/index.ts"            # print one answer and exit
yada -p "fix the lint errors" --mode auto  # unattended, for scripts and CI
yada --mode plan "add rate limiting"       # plan first, then run the plan
yada --computer browser                    # let the agent use a browser screen
yada --trace traces "fix the failing test"  # record each turn as a trace
yada trace show run.jsonl                  # browse a recorded run, see tracing
yada trace replay run.jsonl                # replay a recorded run
yada eval from-trace run.jsonl --name "x"  # turn a recorded run into an eval
```

A failed run prints its failure code and, when there is one, the provider's error message, such as `The run failed: dependency_failed (This model is currently experiencing high demand…).`

`yada trace` shows, replays and forks [recorded runs](tracing.md#command-line). `yada eval from-trace` writes an [eval scenario](evals.md#scenarios-from-traces) from one.

In a session:

| Command            | Does                                                                |
| ------------------ | ------------------------------------------------------------------- |
| `/clear`           | Start a new session                                                 |
| `/undo`            | Revert the file edits of the latest turn that made any              |
| `/resume [n]`      | List this directory's sessions, or resume number n                  |
| `/mode <mode>`     | Change the permission mode                                          |
| `/model <name>`    | Switch model                                                        |
| `/agents`          | List the sub-agent roles                                            |
| `/computer [kind]` | Start `browser` or `docker`, `off` to stop, or show the current one |
| `/help`            | List the commands                                                   |
| `/exit`, `/quit`   | Quit                                                                |

Replies and plans are shown as formatted markdown: headings, emphasis, inline code, links, lists, quotes, tables and code blocks, with plans in a box. `-p` and piped output print the raw markdown.

Ctrl+C or Esc stops the current turn. Ctrl+C on an empty prompt quits. Shift+Tab cycles the permission mode between turns.

### Direct it while it works

You don't have to wait for a turn to end. Type a message and press Enter, and the agent reads it as soon as its current tool calls finish.

- The message shows as queued until then. Meanwhile the agent makes no further edits and runs no commands, so it can reconsider them in light of what you said.
- If the turn ends before the agent reads it, the message goes back into the prompt for you to send or edit.
- Slash commands wait until the agent stops: `--plain` runs them then, and the full-screen interface keeps them in the prompt for you to send.
- Piped input is never treated as direction; each line waits for the next prompt.

### Approvals

Before each change that needs approval, yada shows the diff or command and asks:

| Key        | Does                                          |
| ---------- | --------------------------------------------- |
| `y`        | Allow it once                                 |
| `a`        | Allow this tool for the rest of the session   |
| `d`        | Allow it and don't ask again in this project  |
| `n` or Esc | Decline                                       |
| `t`        | Decline and tell the agent what to do instead |

In the full-screen interface, a key counts only once you have stopped typing for half a second and nothing is typed in the prompt. Until then keys go to your message, and Enter sends it as direction, so a prompt that opens mid-sentence cannot be answered by accident. With `--plain`, type `y`, `a`, `d` or `n` and press Enter, or type the instructions instead; an empty answer declines. Answers typed before the prompt appears never count.

## Permission modes

| Mode        | Reads | File edits | Shell commands | Computer actions |
| ----------- | ----- | ---------- | -------------- | ---------------- |
| `ask`       | yes   | asks       | asks           | asks             |
| `auto-edit` | yes   | yes        | asks           | asks             |
| `auto`      | yes   | yes        | yes            | yes              |
| `read-only` | yes   | no         | no             | no               |
| `plan`      | yes   | no         | no             | no               |

`ask` is the default, unless [settings](#settings) choose another. `-p` defaults to `read-only`, since nobody is there to approve. Every edit and new file shows a diff first. Paths outside the project, including through symlinks, are refused. In `auto-edit`, writes under `.git` or `.husky` still ask. Shell commands do not see `YADA_*` environment variables. `/undo` restores files only; it cannot undo shell commands.

In `plan` mode the agent reads the code and replies with a numbered plan: the files to change and the checks that verify them. yada then asks whether to run it. Type `1`, `2` or `3` and press Enter to switch to `ask`, `auto-edit` or `auto` and carry the plan out. Type anything else to send it as feedback: the agent revises the plan and asks again. `n` or Esc keeps you in `plan` without sending anything. With `-p`, it prints the plan and exits. In your own agents, `agent.execute(mode, signal)` runs the approved plan.

### Settings

Permissions and the default mode can be saved in JSON, globally in `~/.yada/settings.json` and per project in `.yada/settings.json`:

```json
{
  "mode": "auto-edit",
  "permissions": {
    "allow": ["bash(npm test*)", "bash(git status)", "edit_file(src/*)"],
    "deny": ["bash(rm *)", "bash(git push*)"]
  }
}
```

- A rule is a tool name, which matches every call, or a tool with a pattern: the command for `bash` and the project-relative path, with `/` separators, for `read_file`, `edit_file` and `write_file`. A pattern matches exactly, or as a prefix when it ends in `*`. Rules naming a tool yada doesn't have are listed in a warning at startup.
- `allow` rules run without asking, except edits under `.git` or `.husky`, which always ask unless the mode is `auto`. A `bash` prefix rule does not match when the rest of the command contains `;`, `&`, `|`, `$`, a backtick, a redirect or brackets, so `bash(npm test*)` never allows `npm test; rm -rf .`.
- `deny` rules block an action without asking, even in `auto`, and win over `allow`. They apply to reads too, so `read_file(.env)` keeps the agent from reading `.env` with `read_file`, though not with `grep` or `bash`. A `bash` deny rule is checked against every part of a command: after `;`, `&&`, `|`, brackets and `if`/`then`, past `sudo`, `env` and variable assignments, and with paths like `/bin/rm` reduced to `rm`. They guard against mistakes; they are not a sandbox.
- The project's `mode` and `allow` rules add to and override the global ones, but only in a project you trust. The first time yada finds them it asks whether to trust the project and remembers the answer in `~/.yada/settings.json`, along with a hash of the file: if the file changes, for example after a `git pull`, yada asks again. Until then they are ignored with a warning. `deny` rules always apply. An invalid project file is ignored with a warning; an invalid `~/.yada/settings.json` stops yada with an error.
- `d` at an approval adds the rule it shows to the project's `.yada/settings.json` and trusts the project, so the approval holds only there. For `bash` it saves the exact command; for other tools, the tool. If the file can't be written, the action still runs and yada warns. Only rules you add to `~/.yada/settings.json` apply everywhere. In your home directory the two files are the same.
- `--mode` overrides the saved mode, and `-p` stays `read-only` unless you pass `--mode`.
- `"autoDelegate": false` stops yada from starting [sub-agents](#sub-agents) on its own; it then uses them only when you ask. The project value wins over the global one and needs no trust.

## Tools

| Tool                                       | Effect                                                         |
| ------------------------------------------ | -------------------------------------------------------------- |
| `read_file`                                | Read numbered lines, with offset and limit                     |
| `list_files`                               | Glob files, skipping `node_modules` and `.git`                 |
| `grep`                                     | Regex search; uses ripgrep and `.gitignore` when installed     |
| `edit_file`                                | Replace an exact, unique string                                |
| `write_file`                               | Create or overwrite a file                                     |
| `bash`                                     | Run a command in the project, with a timeout and capped output |
| `agent`                                    | Start a read-only sub-agent, in the background if asked        |
| `wait_agents`, `list_agents`, `stop_agent` | Collect, list or stop background sub-agents                    |

Set [`YADA_MCP_SERVERS`](mcp.md#optional-environment-configuration), in the environment or `~/.yada/.env`, to add MCP servers. Their tools appear as `<server>__<tool>`: `readTools` run without asking, `confirmTools` and `writeTools` ask first like any other change. A server that fails to connect is reported and skipped.

Skills in `.claude/skills`, `.agents/skills` and `~/.yada/skills` are loaded too; identical copies of a skill are ignored, invalid or conflicting duplicates are skipped and listed on one warning line, and the first directory wins. Files over 64 KiB are left out of a skill rather than skipping it.

### Sub-agents

yada decides by itself when to hand work to a sub-agent with the `agent` tool: broad searches, long research or independent pieces it can run in parallel. Each sub-agent starts with only the task yada writes, uses the read tools (including skills and MCP read tools) and returns a short report, so yada's own context stays small. Unless isolated, sub-agents can't edit files or run `bash`; they never start their own sub-agents, your `deny` rules apply inside them, and they work in `plan` and `read-only` mode too. yada can also start them in the background, keep working and collect their reports later with `wait_agents`; if it tries to answer without reading them it is reminded once, and any still running when the turn ends are stopped. Within a turn it can send a finished sub-agent a follow-up, which keeps everything that sub-agent already read.

#### Sub-agents that change code

In a git repository, and outside `plan` and `read-only` mode, yada can hand a code change to an isolated sub-agent.

- It gets its own git worktree under `~/.yada/worktrees`, made from your current files: committed and uncommitted changes, and up to 1,000 untracked files (the sub-agent is told when more were left out). Ignored files such as `node_modules` and `.env` are not copied, so it may need to install dependencies before it can run tests.
- It edits files there without asking, except under `.git` and `.husky`, and runs `bash` after your approval, shown with its role. Answering `a` or `d` to such a prompt allows that tool for sub-agents in worktrees for the rest of the session only, never for yada itself. Approvals from sub-agents running in parallel come one at a time, and a queued message or Ctrl+C stops them too.
- Its edits never touch your project directly: when it finishes, the worktree is removed and its diff comes back to yada, which reviews it and applies it with `apply_agent_changes`. That asks for approval with the changed files and the full diff, like any edit, and always asks when the changes touch `.git` or `.husky`; `edit_file` and `write_file` deny rules block changes to the files they name.
- The changes are merged with git against the files the worktree was made from, so edits you or yada made in the meantime are kept, including added and deleted files. When both sides changed the same file, yada is told which files conflict and how: text files get conflict markers labelled `project` and `sub-agent`, binary files keep the project's version, a file the sub-agent deleted but the project changed is kept, and a file the project deleted but the sub-agent changed is restored. `/undo` reverts the whole merge.
- Worktrees left behind by a yada process that exited, or older than a day, are removed the next time one is created.
- A follow-up to an isolated sub-agent starts from its earlier changes.
- Isolated sub-agents can run in the background, so several changes can be made in parallel without stepping on each other.

The built-in `general` role is always available. Add roles as Markdown files in `.yada/agents`, `.claude/agents` or `~/.yada/agents` (the first definition of a name wins; invalid files are skipped with a warning):

```markdown
---
name: reviewer
description: Reviews a diff for bugs. Use after a change touches several files.
tools: read_file, grep
model: claude-haiku-5-5
---

You review code for correctness bugs. Report each with path:line and why it breaks.
```

`description` tells yada when to use the role. `tools` limits it to the named yada tools and `disallowedTools` removes some; without `tools` the role gets every read tool. Claude Code's names `Read`, `Grep`, `Glob`, `LS`, `Edit`, `MultiEdit`, `Write` and `Bash` map to yada's tools, and a role whose `tools` match none of yada's tools is reported at startup. `model` runs it on another model from your configured provider; Claude Code's `inherit`, `sonnet`, `opus`, `haiku` and `fable` keep yada's model. `maxRounds` caps its tool rounds (default 30). The file's body is the role's system prompt.

## Computer use

`--computer` or `/computer` gives the agent a screen through [`computerTool`](computer.md). Screenshots never need approval; clicks, typing and key presses follow the permission mode, and in `read-only` they are declined. The computer stops when you quit or switch.

- `browser` opens a Chromium window with Playwright, which must be installed in the project or next to yada (`npm install playwright && npx playwright install chromium`), and gives the agent the [browser tool](computer.md#browser-tool): it reads pages, navigates and manages tabs. Reading needs no approval; navigating, clicking and typing follow the permission mode.
- `docker` starts a container from the `yada-computer` image, built from [`deploy/computer`](https://github.com/edgar4/yada/tree/main/deploy/computer) with `docker build -t yada-computer deploy/computer`. yada prints a local noVNC address to watch or take over, and removes the container when it stops.

## Context and sessions

The system prompt includes the working directory, the git branch, status and recent commits, and the contents of `~/.yada/YADA.md`, `AGENTS.md`, `CLAUDE.md` and `YADA.md` in the project. Long sessions are summarized automatically.

Sessions are saved as JSON in `~/.yada/sessions`, readable only by you. Set `YADA_HOME` to use another directory. Yada can look them up itself: ask what you worked on last time, or say "resume my last session", and it reads the earlier session, recaps it and continues there.

## In your own agents

The same pieces are exported from `@edgaralochi/yada/coding`:

```ts
import { codingTools, createCodingAgent } from "@edgaralochi/yada/coding";

const tools = codingTools({ root: "/srv/repo" });

const agent = await createCodingAgent({
  root: process.cwd(),
  provider,
  mode: "auto-edit",
  approve: async ({ tool, preview }) =>
    (await confirm(tool, preview)) ? "yes" : "no",
  onEvent: (event) => {
    /* stream text_delta, tool_started, tool_finished */
  },
});
await agent.send("Add a test for parseConfig", AbortSignal.timeout(600_000));
```

While `send` runs, `agent.steer(text)` queues more direction, delivered as a user turn once the current tool calls finish. It resolves `true` when the agent has read the message and `false` if the run ended first, or at once when no run is active; `agent.running` tells whether one is. While a message is queued, write actions do not run, even ones approved meanwhile: each returns a `skipped` error, so the model reconsiders them after reading the message. To decline an approval with instructions, call `agent.steer(text)`, then answer `"no"`; the model is told that instructions follow.

`createCodingAgent` reads the same settings files. Each approval request carries the `rule` that `d` would save; answer `"save"` to save it, or `"always"` to allow the tool until the session changes.

`edit_file`, `write_file` and `bash` are write tools, so in `run()` they go through `executeWrite` like any other approved action.

## Publishing the binaries

Pushing a `v*` tag builds the binaries with Bun for macOS, Linux and Windows on x64 and arm64 (Windows x64 only), runs each one on its own system, and attaches them with `SHA256SUMS` to the release, creating a draft if needed. Publishing the release then updates Homebrew and WinGet:

- **Homebrew:** set the repository variable `HOMEBREW_TAP` (for example `edgar4/homebrew-yada`) and the secret `HOMEBREW_TAP_KEY`, the private half of a deploy key with write access to that repository.
- **WinGet:** submit the first version by hand with `wingetcreate new`, then set the variable `WINGET_IDENTIFIER` (for example `EdgarAlochi.Yada`) and the secret `WINGET_TOKEN`, a classic token with `public_repo` scope from an account with a fork of `microsoft/winget-pkgs`.

Each step is skipped until its variable is set. Build locally with `bun scripts/build-binaries.mjs [targets]`.
