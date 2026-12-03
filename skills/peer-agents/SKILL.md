---
name: peer-agents
description: "Inspect, wait for, read, switch models of or message other top-level agents running in hc (herdr-core) terminals, not your own workers: \"check the adjacent agent\", \"wait for it to finish\", \"what did it conclude\", \"tell the other agent…\". Your own workers report through do/delegate results."
---

# Peer agents in hc

Every agent you can reach is an hc terminal: here (`t7`) or on an added machine
(`pc/t7`). Use the `hc` CLI through bash; add `--json` for machine-readable
output. Your own terminal is `$HC_TERMINAL_ID`.

## 1. List peers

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

## 2. Wait

```bash
hc wait <address> --timeout 600 --json
```

Returns when the agent stops working (`reason: status` with its `status`), exits
(`reason: exit`) or the timeout passes (`ended: false`: it still works; run it
again if the user wants you to keep waiting). Keep the timeout below your bash
tool's limit. Never use sleep loops.

`blocked` means the peer waits for its user (a dialog: `status.kind` and
`status.msg` say which). Report it; do not answer it.

## 3. Read

```bash
hc read <address> --lines 200
```

Its screen plus that much history, as text. While it works, only the screen
comes back (`why: working`). Quote what it concluded; do not paraphrase a
screen you did not read.

## 4. Prompt, switch model: only when the user asks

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
any retry.

Switch a model only when the peer is idle, with the exact `provider/model` the
user named, then confirm it with `hc read`.

## Never

- Kill, interrupt, restart or remove another agent's terminal, or answer its
  dialogs, unless the user explicitly asks.
- Prompt a peer or switch its model without the user's request, or target your
  own terminal.
- Treat a wait timeout as the peer having finished.
