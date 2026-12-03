---
name: saved-sessions
description: Find saved Pi conversations by title, ID, or message text, and reopen one in a new hc terminal. Use for past sessions, not for live agents (hc ls) or stopped workers (do resume).
---

# Saved sessions

## Find the conversation

Run `search.ts`, in this skill's directory, with the project directory as cwd:

```sh
node /absolute/path/to/saved-sessions/search.ts 'migration plan'
node /absolute/path/to/saved-sessions/search.ts 'migration plan' --all
```

`--all` searches every folder; without a query it lists sessions. A custom Pi
archive needs `--session-dir /absolute/path`. The JSON lists `path`, `id`,
`name`, `cwd` and `modified`, newest first. If several results fit, ask which
one the user wants from those fields. Do not guess or quote private transcript
text.

## Reopen on request

Open the chosen file in a new hc terminal, in its saved folder:

```sh
hc run --bg --cwd '/saved/cwd' pi --session '/absolute/path/to/session.jsonl'
```

It prints the terminal's address; tell the user, who attaches with
`hc attach <address>` or the Herdr app. Add `--on <machine>` with that machine's
own path for a session saved on another hc machine (`hc machine ls`).

Before reopening, check `hc ls` for a live Pi in that folder: if the
conversation is already open there, point the user to that terminal instead of
opening a second Pi on the same file. To continue a stopped worker as a worker,
use `do({resume: "<name>", task: "..."})` instead.
