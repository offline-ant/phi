---
name: agents
description: Other Pi agents and conversations - read, wait for or message live agents in hc terminals; find and reopen saved sessions. Start your own workers with do, not this skill.
---

# Other agents and conversations

Every live agent is an hc terminal: here (`t7`) or on an added machine
(`pc/t7`). Use the `hc` CLI through bash; add `--json` for machine-readable
output. Your own terminal is `$HC_TERMINAL_ID`. Your own workers are not peers:
they report through their `do` results.

As a worker (`labels.phi == "worker"`), your parent is the terminal in your
`labels["phi.parent"]`; sibling workers are the other workers with that
`phi.parent`. A parent that waits in `do` reads messages only after that call
returns: return blockers and questions for it in your result.

## Live agents

### List

```bash
hc ls --json
```

Each terminal has `address`, `cwd`, `title`, `parent`, `labels` and, for agents,
`status` (`{app, state, msg}`, `state` one of `idle`, `working`, `done`,
`blocked`, `error`). Peers are agent terminals other than yours whose `labels.phi`
is not `worker` or `panel` (forks, `labels.phi == "fork"`, are peers). Terminals
of added machines are listed after this machine's; `machines` shows which are
connected.

Choose the target:
- One peer: use it.
- Several: "the adjacent agent" is the working one, preferring the same `cwd`. If
  none or several qualify, show their titles and ask the user. Never guess.
- None: say so.

### Wait

```bash
hc wait <address> --timeout 600 --json
```

Returns when the agent stops working (`reason: status` with its `status`), exits
(`reason: exit`) or the timeout passes (`ended: false`: it still works; run it
again if the user wants you to keep waiting). Keep the timeout below your bash
tool's limit. Never use sleep loops.

`blocked` means the peer waits for its user (a dialog: `status.kind` and
`status.msg` say which). Report it; do not answer it.

### Read

```bash
hc read <address> --lines 200
```

Its screen plus that much history, as text. While it works, only the screen
comes back (`why: working`). Quote what it concluded; do not paraphrase a
screen you did not read.

### Prompt, switch model

```bash
hc send <address> "message text" --if idle --wait --timeout 600 --json
hc send <address> "/model provider/model-id" --if idle
```

`send` pastes the text and presses Enter. `--if idle` refuses a working peer;
without it the text steers the running turn. A blocked peer is refused unless
`--force` (which may answer its dialog: never use it unless the user says so).
If a person is typing in that terminal, hc waits until their draft is sent or
left alone. `--wait` returns when the turn this message started ends. A send
whose answer is uncertain may still have been delivered: read the peer before
any retry. From an agent's terminal, `hc send` wraps the text in an
`<hc from="…">` tag; a shell (not a Pi) rejects that, so send shell commands with
`env -u HC_TERMINAL_ID -u HC_TERMINAL_SOCKET hc send …`.

Switch a model only when the user asks, while the peer is idle, with the exact
`provider/model` the user named, then confirm it with `hc read`.

## Saved conversations

### Find

Run `search.ts`, in this skill's directory, with the project directory as cwd:

```sh
node /absolute/path/to/agents/search.ts 'migration plan'
node /absolute/path/to/agents/search.ts 'migration plan' --all
```

`--all` searches every folder; without a query it lists sessions. A custom Pi
archive needs `--session-dir /absolute/path`. The JSON lists `path`, `id`,
`name`, `cwd` and `modified`, newest first. If several results fit, ask which
one the user wants from those fields. Do not guess.

### Reopen on request

Before reopening, check `hc ls` for a live Pi in that folder: if the
conversation is already open there, point the user to that terminal instead of
opening a second Pi on the same file. To continue a stopped worker as a worker,
use `do({resume: "<name>", task: "..."})` instead. Otherwise open the file in a
new hc terminal, in its saved folder:

```sh
hc run --bg --cwd '/saved/cwd' pi --session '/absolute/path/to/session.jsonl'
```

It prints the terminal's address; tell the user, who attaches with
`hc attach <address>` or the Herdr app. Add `--on <machine>` with that machine's
own path for a session saved on another hc machine (`hc machine ls`).

## Never

- Kill, interrupt, restart or remove another agent's terminal, or answer its
  dialogs, unless the user explicitly asks.
- Prompt an agent without the user's or your task's request, switch its model
  without the user's request, or target your own terminal.
- Treat a wait timeout as the peer having finished.
