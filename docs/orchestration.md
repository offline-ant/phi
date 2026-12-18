# Orchestration

Workers (`do`), shell panels (`panel_start`, `panel_read`, `panel_send`,
`panel_close`), `wait` and `/fork-here`, all as [hc](https://herdr.dev/core/)
terminals, and [remote execution](#remote-execution-over-ssh-pi_remote) of the file
and shell tools over SSH. Source: `extensions/orchestration/`; hc client:
`lib/hc.ts`.

## Requirements

- Pi runs in an hc terminal (`hc run pi`, or the Herdr app). Outside hc these tools
  fail and say so.
- A worker on another machine (`on`) runs Pi there: that machine needs `pi` on the
  core's PATH, phi installed as a Pi package, and the model's login. Panels there
  need `sh`, `script` (util-linux or BSD) and, for prompt detection, the
  [shell integration](#panels-and-wait).

## hc terminals phi starts

Each carries labels: `phi` (`worker`, `panel` or `fork`), `phi.name` and
`phi.parent` (the starting terminal); a worker also carries `phi.title`, its short
display title and session name. hc is the only registry: `/orchestration` lists
this Pi's workers and forks and every panel. No terminal is `keep`, so hc never
resumes one after a core restart.

| Kind | Started with | Ends |
|---|---|---|
| worker | `parent`, `no_notify`, `rm` | when its result is written (it shuts itself down), when the call is cancelled, or with its parent's program |
| panel | `parent`, `no_notify` | with its parent's program, or `panel_close` (which also removes the record) |
| fork | the starting terminal's own `parent` (none: `no_parent`), its `herdr.space` label, `no_notify`, `rm`, `outlive_parent` | when its user quits it |

hc parents live on one core: a terminal on another machine has none. This Pi ends
the workers and panels it started there when it quits; a crashed Pi leaves them
running (`hc ls`, `hc kill`).

## Workers

`do({task, fresh?, folder?, resume?, on?, rank?})` continues from the conversation
as it stood before the calling assistant message, in the current directory; with
`fresh` it starts blank with the project instructions of `folder`. Calls of one
batch run concurrently. A worker gets this Pi's active tools in the same order plus
`do`, its model and thinking level (or a ranked model), and its
[interface](extensions.md#interface), so an inheriting worker's first request
extends the parent's and can reuse its prompt cache.

- **Launch.** The parent writes the worker's session file (a branch copy unless
  `fresh`) and `request.json` in a new artifact directory, both on the worker's
  machine, and starts `pi --session <file> … <first prompt>`: the first prompt is
  Pi's initial message, so delivery does not depend on typing or readiness.
  `PHI_WORKER` names the artifact directory and `PI_NESTED` the depth (a fourth
  level is refused). `PI_CODING_AGENT_DIR` is passed on when set, because hc builds
  a terminal's environment from the core's, not the caller's.
- **Worker side** (`frame.ts`). Its final reply is the result; the worker then
  answers a retrospective prompt, writes `result.json`, `result.md` and
  `retrospective.md`, and shuts down. `status.json` says `running`,
  `retrospective`, `waiting` or `closed`. A run that ends in an error or abort,
  including provider quota or a human interrupt, makes the worker **wait for you**:
  type a message in it to continue, or `/worker-return [text]` to hand back now.
  Everything a human types reaches the parent as user guidance before the result.
- **Parent side** (`runner.ts`). It follows `result.json`, `status.json` and the
  terminal's state, and publishes progress: waiting for you, a dialog (hc status
  `blocked`), a quota retry time, and a preview of the worker's new output. A
  terminal that ends without a result fails the call with the worker's last reply.
  Failed state reads fail the call only after two minutes. Cancellation ends the
  terminal. Messages sent to the parent's terminal (`hc send`) wait until the `do`
  call returns.
- **Background.** While `do` or `wait` calls run for more than 2 s, one line
  above the editor offers **Continue**, clickable in fullscreen Pi, or
  Ctrl+Alt+B (`release.ts`). It releases every running call at once, also calls
  made from scripts: each running `do` returns (`state: "background"`) and leaves
  its worker running, each running `wait` returns `released`. Calls that already
  returned keep their results; `do` and `wait` calls a released script starts later
  fail until the script ends, so a loop over them ends instead of spinning.
  The same release happens by itself 45 minutes after the last model response.
  Claude's prompt cache lives one hour after a request; a request after that writes the
  whole context again, at about 20 times the price of reading it. In our session logs,
  misses rose above their base rate from 46 minutes. Pi's own cache warming cannot
  cover this: the Claude Agent provider refuses replayed requests. `wait({worker})` returns do's result
  (`state: "finished"`), again on later calls. The footer counts background workers,
  and you get a notification when one finishes or waits for you. Pi replaces
  extensions on reload and session switches, so leaving the session ends the
  background workers; `do({resume})` continues one.
- **Recovery.** Every start appends a `phi:worker` entry to the parent's branch;
  `do({resume: "<name>", task})` reopens that session with its model and machine
  and a new request (refused while that worker still runs). Failures name the
  worker, the resume call, and an `hc run` command that reopens it by hand.
- **Ranks.** `/delegate-models` saves a model list; with it, `do` takes `rank`.
  Scripts (`code`, `codemode`) may call the worker tools unless
  `/codemode-delegate off`; nested calls fork before the outer model-issued call.
- **Context warning.** Above 90% context the first `do` without `fresh` on a branch
  is not started and suggests `fresh`; retrying proceeds.

## Panels and wait

`panel_start({name, command, folder?, on?})` runs `command` in a bash login shell
(sh without bash) under `script`, which appends every byte to a capture log on the
panel's machine, removed on close. A name stays reserved until `panel_close`, also
after the command exits. hc labels hold the log path and the shared wait cursor, so
every session continues where the last `panel_send` or `wait` result ended.

Prompt detection uses OSC 133 marks in the log, also through ssh. fish 4 emits
them; bash and fish 3 source `extensions/orchestration/shell/osc133.bash` /
`osc133.fish`; gdb loads `osc133.gdb`. Copy these files to other machines.
`panel_send` text pastes and presses Enter (hc waits out a person's draft); at a
marked prompt it returns the command's output and exit status, else what came so
far (`running`). Keys use hc's names (`enter`, `esc`, `ctrl+c`, …). A panel running
an agent hc reports status for (such as Pi) needs no marks: `wait` returns when a
later turn ends or the agent blocks. Input to another unmarked program returns a
warning, once per panel and program.

`panel_start({heavy: true})` runs the command in one of the execution host's heavy slots
(bash's [`heavy`](extensions.md#safety)), on the SSH host for a remote session and on
the machine `on` names. The slot lives exactly as long as the panel's shell, so the
command's exit, `panel_close` or this Pi quitting releases it; no prompt detection is
involved. The panel prints `phi-heavy: waiting for a heavy slot`, then `phi-heavy: running`;
this Pi watches its log for the second line to update the terminal's `phi.heavy` label
for the [Herdr agents list](../herdr-app/README.md#heavy-commands). Time spent queued
counts toward `wait`'s timeout.

`wait({panel|file|pid|worker, match?, timeout})` returns at a matching line, a
panel's prompt, the end of a panel agent's turn, an exit (with hc's exit code), a
background worker's result, **Continue** or the prompt cache limit (`released`:
nothing is stopped; see [Workers](#workers)), or the timeout (a result, not an error). `timeout` is in seconds. `file` and `pid` are on
this machine. A file wait reads text appended after the call, and reads a file
truncated or renamed over the path (an atomic write) again from its start. A `match`
on a panel already idle at its prompt with no new output fails: an earlier
`panel_send` or `wait` result returned that output.

## Forks

`/fork-here [name] [folder] [-- <prompt>]` and Ctrl+Alt+F copy this conversation to
a new session (the active branch, or while running the latest finished entry) with
the parent's model, thinking and active tools, and open it in a new hc terminal as
this terminal's sibling: it gets this terminal's hc parent and `herdr.space` label,
so the Herdr app shows it as an agent of its own in a new tab of the same space.
`ask`'s fork option uses the same path through `phi:fork`. A fork's system prompt
says it is an independent fork. It copies saved
[browser evidence](browser.md#saved-evidence), not live tabs.

## Remote execution over SSH (PI_REMOTE)

A Pi whose environment sets `PI_REMOTE=destination[:/abs/path]` (any OpenSSH
destination; without a path, the remote home) keeps Pi itself local: providers and
authentication, the session, browser and web tools, codemode, and the hc terminals
of workers, panels and forks. Only execution moves: `read`, `write`, `edit`,
`bash`, `ls`, `find` and the user's `!`/`!!` commands run on the target, and
relative paths and `~` resolve there. The remote host needs bash, coreutils,
`base64 -d` and, for `find`, `rg`; nothing of Pi is installed there. `PI_REMOTE` is
read at startup: changing the target needs a new Pi.

- **Connection** (`ssh.ts`): one multiplexed OpenSSH connection per destination,
  shared by this user's Pi processes. The devices repository's connect-pi launcher
  relies on its control path and on the `PI_REMOTE` format. Remote non-interactive
  shell startup files must not print to stdout.
- **bash:** output streams as it arrives; Escape, timeouts and a dying Pi stop the
  remote command. Background descendants that keep stdout open do not hold the
  result. A truncated output's full-output file is copied to the same path on the
  remote host.
- **grep** is replaced with a tool that says to use `rg` through bash.
- **Other areas stand down** (`lib/remote.ts`): safety's local `bash` and linted
  `edit`/`write`, and context's local `AGENTS.d/`.
- **System prompt:** the `cwd` section shows the remote directory and the `remote`
  section explains the split. Each run loads the remote project context files
  (Pi's rules) and the remote `AGENTS.d/` (`remote-context.ts`). Local project
  context and local skills are removed; the global `~/.pi/agent/AGENTS.md` stays.
- **Failures:** an unreachable target never falls back to local execution: tools
  fail with the SSH error, the prompt says the host is unavailable, and the footer
  shows `SSH <target> unavailable`. A later call reconnects.
- **Children** (`remote-session.ts`): workers without `on`, forks and their
  recovery commands inherit the target; a fresh `do` or fork `folder` is a path on
  the remote host. `do({resume})` restores a worker's target. Workers with `on` run
  Pi on that hc machine with local tools, without the target.
- **Panels:** without `on`, `panel_start` runs the command through `ssh -t` under
  the local capture, so `panel_send` and `wait` follow the remote shell's marks;
  `folder` is remote. Panels with `on` are unchanged.
- **Resume:** resuming a session that recorded a target without `PI_REMOTE` warns
  that tools now run locally.

Limits: `wait({file|pid})`, the TUI's `@` file completion, `/cwd`, `/worktree`,
the edit preview diff and any other extension that touches the filesystem directly
still act locally.

## Contracts with other areas

- The events and session entries shared with the general extensions:
  [extensions.md](extensions.md#contracts-with-other-areas).
- Provider events (public): the worker emits `pi-provider:recovery-policy`
  `{allowed}` (false during the retrospective) and reads
  `pi-provider:recovery-status` `{sessionId, retryAt?}` for quota waits.
- Extension status `orchestration-waiting` is `waiting` while every running tool
  only waits on workers or `wait`; `worker` shows a worker's state;
  `background-workers` counts running background workers.
- Session entries: `phi:worker-session` and `phi:fork-session` mark child session
  files; `phi:worker` records workers on the parent's branch; `phi:remote` records
  the SSH target.

## Tests

```sh
node scripts/test.mjs test/orchestration/*.test.ts
REAL_HC=1 node scripts/test.mjs test/orchestration/real-hc.test.ts   # disposable core; REAL_HC_BIN selects hc
PI_REMOTE_NATIVE=1 [PI_REMOTE_NATIVE_TARGET=user@host] node scripts/test.mjs test/orchestration/remote-native.test.ts   # real sshd, default localhost; needs key login
```
