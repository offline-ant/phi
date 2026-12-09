# Orchestration

Workers (`do`), shell panels (`panel_start`,
`panel_read`, `panel_send`, `panel_close`), `wait` and `/fork-here`, all as
[hc](https://herdr.dev/core/) terminals, and [remote execution](#remote-execution-over-ssh-pi_remote)
of the file and shell tools over SSH. Source: `extensions/orchestration/`, entry
`index.ts`; hc client: `lib/hc.ts`.

## Requirements

- Pi runs in an hc terminal (`hc run pi`, or the Herdr app): `HC_TERMINAL_ID` and
  `HC_TERMINAL_SOCKET` are set. Every request is JSON-RPC to that socket, never the
  `hc` CLI (it starts a stopped core by itself). Outside hc these tools fail with
  that explanation.
- A worker on another machine (`on`) runs Pi there: that machine needs `pi` on the
  core's PATH, phi installed as a Pi package, and the model's login. Panels there
  need `sh`, `script` (util-linux or BSD) and, for prompt detection, shell
  integration (below).

## hc terminals phi starts

Each carries labels: `phi` (`worker`, `panel` or `fork`), `phi.name` and
`phi.parent` (the starting terminal); a worker also carries `phi.title`, the short display
title phi makes from its task (also its session name). hc is the only registry: `/orchestration`
lists this Pi's workers and forks and every panel. No terminal is `keep`, so hc's
OSC 7577 resume after a core restart never brings one back.

| Kind | Started with | Ends |
|---|---|---|
| worker | `parent`, `no_notify`, `rm` | when its result is written (it shuts itself down), when the call is cancelled, or with its parent's program |
| panel | `parent`, `no_notify` | with its parent's program, or `panel_close` (which also removes the record) |
| fork | the starting terminal's own `parent` (none: `no_parent`), its `herdr.space` label, `no_notify`, `rm`, `outlive_parent` | when its user quits it |

hc parents live on one core: a terminal on another machine has none. This Pi ends
the workers and panels it started there when it quits (`session_shutdown` with
reason `quit`); a crashed Pi leaves them running (`hc ls`, `hc kill`).

## Workers

`do({task, fresh?, folder?, resume?, on?, rank?})` continues from the conversation as it stood
before the calling assistant message, in the current directory; with `fresh` it
starts blank with the project instructions of `folder` (default: the current one).
Calls of one batch run concurrently. Workers get this Pi's active tools in the same
order plus `do`, its model and thinking level (or a ranked model), so an inheriting
worker's first request extends the parent's and can reuse its prompt cache.

- **Launch.** The parent writes the worker's session file (a branch copy unless
  `fresh`, with Pi's own header and file naming, in this session's custom
  session directory or the worker cwd's default one) and `request.json` in a new
  artifact directory, both on the worker's machine. It starts
  `pi --session <file> --provider … --model … --thinking … <first prompt>`; the
  first prompt is Pi's initial message, so delivery does not depend on typing or
  readiness. Every worker session records its parent's
  [interface](extensions.md#interface). `PHI_WORKER` names the artifact directory, `PI_NESTED` the depth
  (a fourth level is refused), and `PI_CODING_AGENT_DIR` is passed on when set:
  hc builds a terminal's environment from the core's, not the caller's.
- **Worker side** (`frame.ts`, active only with `PHI_WORKER`). When the first
  prompt arrives it applies the request's model, thinking and tools. Its final
  reply is the result; the worker then answers a retrospective prompt.
  `result.json` (written once), `result.md` and `retrospective.md` follow, and the
  worker shuts down. `status.json` says `running`, `retrospective`, `waiting` or
  `closed`. A run that ends in an error or abort, including provider quota or a
  human interrupt, makes the worker **wait for you**: type a message in it to
  continue, or `/worker-return [text]` to hand back now. Everything a human types
  reaches the parent as positioned user guidance before the result. A first
  action that calls `do` gets a one-time forwarding warning.
- **Parent side** (`runner.ts`). It polls `result.json` and `status.json` each
  second (one `machine.exec` there), the terminal's state every two seconds, and
  publishes progress every five seconds: waiting for you, a dialog (hc status
  `blocked`), a quota retry time, and a preview of what the worker added to its
  session. A terminal that ends without a result fails the call with the
  worker's last reply from its session file. A failed state read does not stop
  the worker: hc answers `terminal.get` only after its registry write reaches the
  disk, which a busy disk delays past hc's 10-second limit. The call fails only
  after two minutes of failed reads. Cancellation ends the terminal.
  Messages sent to the parent's terminal (`hc send`) wait until the `do` call
  returns, so the description tells callers that workers return blockers and
  questions in their result.
- **Recovery.** Every start appends a `phi:worker` entry to the parent's branch;
  `do({resume: "<name>", task})` reopens that session with its model and machine
  and a new request (refused while that worker still runs). Failures name the
  worker, the resume call, and a command to reopen it by hand
  (`hc run --bg [--on m] -- [env 'PI_REMOTE=<target>'] pi --session '<file>'`).
- **Ranks.** `/delegate-models [first-rank] provider/model ...` saves
  `delegate-models.json` in Pi's agent directory; with it, `do`
  takes `rank` (the first available model at that rank or above).
  Scripts (`code`, `codemode`) may call the worker tools; nested calls fork before the outer
  model-issued call. `/codemode-delegate off` makes them model-only by saving
  `{"enabled": false}` in `codemode-delegate.json`; `on` removes the file.
- **Context warning.** Above 90% context the first `do` without `fresh` on a branch is
  not started and suggests `do` with `fresh`; retrying proceeds.

## Panels and wait

`panel_start({name, command, folder?, on?})` runs `command` in a bash login shell
(sh without bash) under `script`, which appends every byte to a capture log on
the panel's machine (`$TMPDIR/phi-panel-*/output.log`, removed on close). Names
match `^[a-z][a-z0-9_-]{0,31}$` and stay reserved until `panel_close`, also after
the command exits. hc labels hold the log path and the shared wait cursor, so
every session continues where the last `panel_send` or `wait` result ended.

Prompt detection uses OSC 133 marks in the log (also through ssh): `A` prompt
start, `B` input end, `C` command start (fish adds its command line), `D;<status>`
command end. fish 4 emits them; bash and fish 3 source
`extensions/orchestration/shell/osc133.bash` / `osc133.fish`; gdb loads
`osc133.gdb`. Copy these files to other machines. `panel_send` text pastes and
presses Enter (hc waits out a person's draft); at a marked prompt it returns the
command's output and exit status within five seconds, else what came so far
(`running`). Keys use hc's names (`enter`, `esc`, `ctrl+c`, …). A panel running an
agent hc reports status for (such as Pi) needs no marks: `panel_send` records its
finished-turn count (label `phi.turn`), and `wait` returns when a later turn ends
or the agent blocks. Input reaching another unmarked program returns a warning,
also as a notification, once per panel and program.

`wait({panel|file|pid, match?, timeout})` returns at a matching line, a
panel's prompt, the end of a panel agent's turn, an exit (with hc's exit code), or the timeout (a result, not an
error). `timeout` is in seconds. `file` and `pid` are on this machine.

## Forks

`/fork-here [name] [folder] [-- <prompt>]` and Ctrl+Alt+F copy this conversation
to a new session (the active branch, or while running the latest finished entry)
with the parent's model, thinking and active tools (`phi:tool-selection`), and
open it in a new hc terminal as this terminal's sibling: it gets this terminal's
hc parent, not this terminal, and its `herdr.space` label, so the Herdr app shows
it as an agent of its own in a new tab of the same space. `ask`'s "Discuss in a fork" emits
`phi:fork` (`lib/events.ts`); orchestration answers it the same way. A fork gets a
system prompt section saying it is an independent fork. It copies saved
[browser evidence](browser.md#saved-evidence), not live tabs.

## Remote execution over SSH (PI_REMOTE)

A Pi whose environment sets `PI_REMOTE=destination[:/abs/path]` (any OpenSSH
destination, including `~/.ssh/config` aliases; without a path, the remote home;
a trailing slash is allowed and keeps a final space in the path) keeps Pi itself
local: providers and authentication, the session, browser and web tools,
codemode, and the hc terminals of workers, panels and forks. Only execution
moves. `remote.ts` replaces `read`, `write`, `edit`, `bash`, `ls` and `find` with
Pi's own tool definitions over remote operations (`remote-tools.ts`; `bash` keeps
the 900-second default of `lib/bash-tool.ts`) and routes the user's `!`/`!!`
commands through the `user_bash` hook. Relative paths resolve against the remote
directory and `~` is the remote home. The remote host needs
bash, coreutils, `base64 -d` and, for `find`, `rg`; nothing of Pi is installed
there. `PI_REMOTE` is read at startup: changing the target needs a new Pi.

- **Connection** (`ssh.ts`): every call uses one multiplexed OpenSSH connection
  per destination (`ControlMaster=auto`, `ControlPersist=600`, `BatchMode=yes`,
  sockets in the private `${TMPDIR:-/tmp}/pi-ssh-<uid>/%C`, shared by this
  user's Pi processes). The devices repository's connect-pi launcher relies on
  this control path and on the `PI_REMOTE` format. Remote login shells differ
  (fish, zsh, bash), so the remote command is a fixed bootstrap carrying a
  base64-encoded bash script (limit about 90 KB per command). File contents
  travel on stdin, byte-exact.
- **bash:** output streams as it arrives. The command runs in its own remote
  process group under a watchdog that kills the group when ssh's stdin closes,
  so Escape, timeouts and a dying Pi stop it remotely. The exit status is
  reported separately, so background descendants that keep stdout open do not
  hold the result, and a missing status is a connection failure. Truncated
  output's full-output file is copied to the same path on the remote host.
- **grep:** Pi's grep spawns ripgrep locally even with custom operations, so it
  is deactivated and replaced with a tool that fails with "use rg through bash".
- **Other areas stand down** (`lib/remote.ts`): safety's local `bash` and its
  linted `edit`/`write`, and context's local `AGENTS.d/`.
- **System prompt:** the `cwd` section shows the remote directory and the
  `remote` section explains the split. Each run loads the remote
  `AGENTS.override.md`/`AGENTS.md`/`CLAUDE.md` of the remote directory and its
  ancestors (Pi's rules) into project context and the remote `AGENTS.d/` into
  the `agents_d` section, in one round trip (`remote-context.ts`). Local
  project context files and local skills are removed; the global
  `~/.pi/agent/AGENTS.md` stays.
- **Failures:** an invalid or unreachable target never falls back to local
  execution: tools fail with the SSH error, the prompt says the host is
  unavailable, and the footer status shows `SSH <target> unavailable` instead of
  `SSH <destination>:<dir>/`. A later call reconnects.
- **Children** (`remote-session.ts`): workers without `on` (`do`),
  `/fork-here` forks and their recovery commands inherit the
  target. hc builds a terminal's environment from the core's, so the parent
  passes `PI_REMOTE=<destination>:<absolute dir>/` explicitly; a fresh `do` or
  fork `folder` is a path on the remote host, relative to its directory, and the
  child's Pi starts in this Pi's local directory. Workers record the target
  (`phi:worker` `remote`) and `do({resume})` restores it. Workers with `on` run
  Pi on that hc machine with local tools there, without the target.
- **Panels:** without `on`, `panel_start` runs
  `ssh -t <destination> 'cd <dir> && exec bash -l -c <command>'` under the local
  capture, so `panel_send` and `wait` follow the remote shell's OSC 133 marks;
  `folder` is remote. Panels with `on` are unchanged.
- **Resume:** the branch records `phi:remote` `{target}` entries; resuming one
  without `PI_REMOTE` warns that tools now run locally.

Limits: `wait({file|pid})`, the TUI's `@` file completion, `/cwd`, `/worktree`,
the edit preview diff before execution and any other extension that touches the
filesystem directly still act locally. Remote non-interactive shell startup
files must not print to stdout.

## Contracts with other areas

- `lib/events.ts`: `phi:error-claim` (the worker claims failed runs outside its
  main task), `phi:error-continue` (a dialog's text counts as guidance),
  `phi:self-compact-handoff` (no completion during a self-compaction),
  `phi:tool-control` (`owner: "worker"` in worker sessions, `null` in forks),
  `phi:tool-selection`, `phi:fork`.
- Provider events (public): the worker emits `pi-provider:recovery-policy`
  `{allowed}` (false during the retrospective) and reads
  `pi-provider:recovery-status` `{sessionId, retryAt?}` for quota waits.
- Extension status `orchestration-waiting` is `waiting` while every running tool
  only waits on workers or `wait`; `worker` shows a worker's state.
- Session entries: `phi:worker-session` and `phi:fork-session` mark child session
  files; `phi:worker` records workers on the parent's branch; `phi:remote` records
  the SSH target.
- `lib/remote.ts` (`PI_REMOTE`) and `lib/bash-tool.ts` (the 900-second `bash`)
  are shared with safety and context.

## Tests

```sh
node scripts/test.mjs test/orchestration/*.test.ts
REAL_HC=1 node scripts/test.mjs test/orchestration/real-hc.test.ts   # disposable core; REAL_HC_BIN selects hc
PI_REMOTE_NATIVE=1 [PI_REMOTE_NATIVE_TARGET=user@host] node scripts/test.mjs test/orchestration/remote-native.test.ts   # real sshd, default localhost
```

Unit tests use a fake hc socket (`test/orchestration/fakes.ts`); the panel tests
run real shells under `script`. The real lane starts its own core under a
temporary HOME, runs a Pi worker with the in-process faux model
(`test/orchestration/faux.ts`) and a marked bash panel, and stops the core.
Remote tests put a fake `ssh` first on PATH (`test/orchestration/ssh-stub.ts`)
that runs the remote script in a private "remote home" on this machine;
`remote-extension.test.ts` drives a real Pi SDK session with a faux model. The
native lane needs key login to the target.
